import { Config, Effect, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import type { Jj } from './jj.ts'

// One process for the tree. A clone is published only after checking its immutable bytes against JJ's Git blob.
// The source checkout can change while we work. JJ fills every gap, including links, conflicts and changed files.
const cloneFiles = String.raw`import ctypes, hashlib, os, stat, sys, tempfile
source, target = map(os.path.realpath, sys.argv[1:])
libc = ctypes.CDLL(None)
attrs = ctypes.create_string_buffer(256)
mask = os.umask(0o077)
os.umask(mask)
records = iter(sys.stdin.buffer.read().split(b'\0'))
with tempfile.TemporaryDirectory(dir=os.path.join(target, '.jj')) as staging:
    directory = os.open(staging, os.O_RDONLY)
    candidate = os.path.join(staging, 'file')
    for path, oid, executable in zip(records, records, records):
        if any(part.lower() in (b'', b'.', b'..', b'.jj', b'.git') for part in path.split(b'/')):
            continue
        try:
            original = os.path.join(source, os.fsdecode(path))
            fd = os.open(original, os.O_RDONLY | os.O_NONBLOCK | getattr(os, 'O_NOFOLLOW_ANY', 0x20000000))
            with os.fdopen(fd, 'rb') as current:
                if not stat.S_ISREG(os.fstat(current.fileno()).st_mode):
                    continue
                # CLONE_NOOWNERCOPY. The open descriptor pins a regular file even during a rename.
                if libc.fclonefileat(current.fileno(), directory, b'file', 2) != 0:
                    continue
            length = libc.listxattr(os.fsencode(candidate), attrs, len(attrs), 0)
            if length < 0 or attrs.raw[:length] not in (b'', b'com.apple.provenance\0'):
                continue
            with open(candidate, 'rb') as copied:
                size = os.fstat(copied.fileno()).st_size
                digest = hashlib.new('sha256' if len(oid) == 64 else 'sha1', b'blob %d\0' % size)
                while chunk := copied.read(262144):
                    digest.update(chunk)
            if digest.hexdigest().encode() != oid:
                continue
            destination = os.path.join(target, os.fsdecode(path))
            os.makedirs(os.path.dirname(destination), exist_ok=True)
            os.chmod(candidate, (0o755 if executable == b'1' else 0o644) & ~mask)
            os.link(candidate, destination)
        except OSError:
            continue
        finally:
            if os.path.exists(candidate):
                os.unlink(candidate)
    os.close(directory)`

const manifest = String.raw`if(file_type == "file", path ++ "\0" ++ normal_value.object_id() ++ "\0" ++ if(executable, "1", "0") ++ "\0")`
const cloneEnabled = Config.Boolean('NOTRECODE_WORKSPACE_CLONES').pipe(
  Config.withDefault(true),
  Effect.orElseSucceed(() => false),
)

export const checkout = Effect.fn('workspace checkout')(function* (input: {
  readonly jj: Jj
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly project: string
  readonly directory: string
  readonly name: string
  readonly revision: string
}) {
  const { jj, spawner, project, directory, name, revision } = input
  const add = ['workspace', 'add', directory, '--name', name, '-r', revision]
  const read = { cwd: project, ignoreWorkingCopy: true }
  const full =
    (yield* cloneEnabled) &&
    (yield* spawner.string(ChildProcess.make('/usr/bin/uname', ['-s'], { stdin: 'ignore' })).pipe(Effect.orElseSucceed(() => ''))).trim() === 'Darwin' &&
    (yield* jj.text(['sparse', 'list'], read).pipe(Effect.orElseSucceed(() => ''))) === '.'
  if (!full) return yield* jj.text(add, { cwd: project })

  const files = yield* jj
    .raw(['file', 'list', '-r', revision, '-T', manifest], { ...read, maxOutputBytes: 16 * 1024 * 1024 })
    .pipe(Effect.orElseSucceed(() => ''))
  if (files === '' || files.startsWith('… (') || !files.endsWith('\0')) return yield* jj.text(add, { cwd: project })

  // JJ refuses an already populated directory. Register first so cancellation can always forget the right workspace.
  yield* jj.text([...add, '--sparse-patterns', 'empty'], { cwd: project })
  yield* spawner
    .exitCode(
      ChildProcess.make('python3', ['-I', '-c', cloneFiles, project, directory], {
        stdin: Stream.make(new TextEncoder().encode(files)),
        stdout: 'ignore',
        stderr: 'ignore',
      }),
    )
    .pipe(Effect.ignore)
  return yield* jj.text(['sparse', 'reset'], { cwd: directory })
})
