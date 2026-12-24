import { Config, Effect, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import type { Jj } from './jj.ts'

// JJ checks out the tree first, then each file it wrote is swapped for an APFS clone of the project's copy when the clone's
// immutable bytes match JJ's Git blob. The swap keeps JJ's recorded size and mtime, so JJ never walks the tree again.
// Serial clones wait on filesystem metadata, not CPU: threads overlap them. Any file that fails a check keeps JJ's copy.
const cloneFiles = String.raw`import ctypes, hashlib, os, stat, sys, tempfile, threading
from concurrent.futures import ThreadPoolExecutor
source, target = map(os.path.realpath, sys.argv[1:])
libc = ctypes.CDLL(None)
records = iter(sys.stdin.buffer.read().split(b'\0'))
def swap(path, oid, staging):
    if any(part.lower() in (b'', b'.', b'..', b'.jj', b'.git') for part in path.split(b'/')):
        return
    destination = os.path.join(target, os.fsdecode(path))
    candidate = os.path.join(staging, str(threading.get_ident()))
    try:
        written = os.lstat(destination)
        if not stat.S_ISREG(written.st_mode) or written.st_nlink != 1:
            return
        fd = os.open(os.path.join(source, os.fsdecode(path)), os.O_RDONLY | os.O_NONBLOCK | getattr(os, 'O_NOFOLLOW_ANY', 0x20000000))
        with os.fdopen(fd, 'rb') as original:
            if not stat.S_ISREG(os.fstat(original.fileno()).st_mode):
                return
            # AT_FDCWD with CLONE_NOOWNERCOPY. The open descriptor pins a regular file even during a rename.
            if libc.fclonefileat(original.fileno(), -2, os.fsencode(candidate), 2) != 0:
                return
        attrs = ctypes.create_string_buffer(256)
        length = libc.listxattr(os.fsencode(candidate), attrs, len(attrs), 0)
        if length < 0 or attrs.raw[:length] not in (b'', b'com.apple.provenance\0'):
            return
        with open(candidate, 'rb') as copied:
            size = os.fstat(copied.fileno()).st_size
            if size != written.st_size:
                return
            digest = hashlib.new('sha256' if len(oid) == 64 else 'sha1', b'blob %d\0' % size)
            while chunk := copied.read(1048576):
                digest.update(chunk)
        if digest.hexdigest().encode() != oid:
            return
        os.chmod(candidate, stat.S_IMODE(written.st_mode))
        os.utime(candidate, ns=(written.st_atime_ns, written.st_mtime_ns))
        os.rename(candidate, destination)
    except OSError:
        pass
    finally:
        if os.path.lexists(candidate):
            os.unlink(candidate)
with tempfile.TemporaryDirectory(dir=os.path.join(target, '.jj')) as staging:
    with ThreadPoolExecutor(8) as pool:
        for path, oid in zip(records, records):
            pool.submit(swap, path, oid, staging)`

const manifest = String.raw`if(file_type == "file", path ++ "\0" ++ normal_value.object_id() ++ "\0")`
const cloneEnabled = Config.Boolean('NOTRECODE_WORKSPACE_CLONES').pipe(
  Config.withDefault(true),
  Effect.orElseSucceed(() => false),
)

/** Whether the project checks out every file. An unreadable answer counts as no: jj then copies the project's own patterns. */
export const checksOutWholeTree = (jj: Jj, project: string) =>
  jj.text(['sparse', 'list'], { cwd: project, ignoreWorkingCopy: true }).pipe(
    Effect.map(patterns => patterns === '.'),
    Effect.orElseSucceed(() => false),
  )

/**
 * Registers a workspace, then writes its files. In a repository shared with git, `jj workspace add` holds one lock for the
 * whole repository until the last file is written, and every other `jj` that records a working copy waits: 38 s in this
 * repository (2026-12-24). `jj sparse reset` writes the same files under the new workspace's own lock.
 * A project with a sparse checkout (`full` false) passes its patterns on, so jj writes its few files itself.
 */
export const addWorkspace = Effect.fn('workspace add')(function* (
  jj: Jj,
  input: { readonly project: string; readonly directory: string; readonly name: string; readonly revision: string; readonly full: boolean },
) {
  const add = ['workspace', 'add', input.directory, '--name', input.name, '-r', input.revision]
  if (!input.full) return yield* jj.text(add, { cwd: input.project })
  const added = yield* jj.text([...add, '--sparse-patterns', 'empty'], { cwd: input.project })
  yield* jj.text(['sparse', 'reset'], { cwd: input.directory })

  return added
})

export const checkout = Effect.fn('workspace checkout')(function* (input: {
  readonly jj: Jj
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly project: string
  readonly directory: string
  readonly name: string
  readonly revision: string
}) {
  const { jj, spawner, project, directory, name, revision } = input
  const read = { cwd: project, ignoreWorkingCopy: true }
  const full = yield* checksOutWholeTree(jj, project)
  const added = yield* addWorkspace(jj, { project, directory, name, revision, full })
  const cloned =
    full &&
    (yield* cloneEnabled) &&
    (yield* spawner.string(ChildProcess.make('/usr/bin/uname', ['-s'], { stdin: 'ignore' })).pipe(Effect.orElseSucceed(() => ''))).trim() === 'Darwin'
  if (!cloned) return added

  const files = yield* jj
    .raw(['file', 'list', '-r', revision, '-T', manifest], { ...read, maxOutputBytes: 16 * 1024 * 1024 })
    .pipe(Effect.orElseSucceed(() => ''))
  if (files === '' || files.startsWith('… (') || !files.endsWith('\0')) return added

  yield* spawner
    .exitCode(
      ChildProcess.make('python3', ['-I', '-c', cloneFiles, project, directory], {
        stdin: Stream.make(new TextEncoder().encode(files)),
        stdout: 'ignore',
        stderr: 'ignore',
      }),
    )
    .pipe(Effect.ignore)

  return added
})
