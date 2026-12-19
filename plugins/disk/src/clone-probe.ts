/**
 * The bytes only a folder holds, on a volume where copies share blocks. pnpm clones every `node_modules` file from its
 * store on APFS (and reflinks on btrfs or XFS), so a clone has one link yet shares all its blocks: the walk counts it in
 * full, and removing it frees almost nothing. The filesystem knows which blocks are shared: APFS answers a file's
 * private size (`ATTR_CMNEXT_PRIVATESIZE`, read for a whole folder at once through `getattrlistbulk`), Linux marks a
 * shared extent (`FIEMAP_EXTENT_SHARED`). Node reaches neither, so a short Python helper reads them; without Python the
 * walk's own numbers stay, labelled as an upper bound.
 *
 * Measured 2026-12-19 on one thread copy of this repository (APFS): 2.50 GB allocated, 0.46 GB private; its
 * `node_modules` alone 2.05 GB allocated, 8 MB private.
 */

import { Effect, Option, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { DiskRootUsage } from './walk.ts'

const helper = String.raw`
import ctypes, json, os, struct, sys

def darwin():
    libc = ctypes.CDLL('/usr/lib/libc.dylib', use_errno=True)
    class attrlist(ctypes.Structure):
        _fields_ = [('bitmapcount', ctypes.c_ushort), ('reserved', ctypes.c_uint16), ('commonattr', ctypes.c_uint32),
                    ('volattr', ctypes.c_uint32), ('dirattr', ctypes.c_uint32), ('fileattr', ctypes.c_uint32), ('forkattr', ctypes.c_uint32)]
    libc.getattrlistbulk.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint64]
    wanted = attrlist(5, 0, 0x80000000 | 0x1 | 0x8, 0, 0, 0x1 | 0x4, 0x8)
    size = 256 * 1024
    buf = ctypes.create_string_buffer(size)
    def walk(root):
        allocated = private = unknown = 0
        stack = [root]
        while stack:
            folder = stack.pop()
            try: fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
            except OSError: continue
            try:
                while True:
                    count = libc.getattrlistbulk(fd, ctypes.byref(wanted), buf, size, 0x20 | 0x8)
                    if count <= 0: break
                    raw = buf.raw
                    at = 0
                    for _ in range(count):
                        length = struct.unpack_from('<I', raw, at)[0]
                        p = at + 4
                        _, _, _, file_set, fork_set = struct.unpack_from('<5I', raw, p)
                        p += 20
                        name_at = p
                        name_off, name_len = struct.unpack_from('<iI', raw, p)
                        p += 8
                        kind = struct.unpack_from('<I', raw, p)[0]
                        p += 4
                        if kind == 2:
                            stack.append(os.path.join(folder, raw[name_at + name_off:name_at + name_off + name_len - 1].decode('utf-8', 'surrogateescape')))
                        elif kind == 1:
                            links = 1
                            if file_set & 0x1:
                                links = struct.unpack_from('<I', raw, p)[0]
                                p += 4
                            bytes_ = 0
                            if file_set & 0x4:
                                bytes_ = struct.unpack_from('<q', raw, p)[0]
                                p += 8
                            if links == 1:
                                allocated += bytes_
                                if fork_set & 0x8: private += min(bytes_, struct.unpack_from('<q', raw, p)[0])
                                else: unknown += bytes_
                        at += length
            finally: os.close(fd)
        return allocated, private, unknown
    return walk

def linux():
    import fcntl
    head, extent, batch = 32, 56, 128
    def private_of(path):
        total = 0
        start = 0
        with open(path, 'rb') as handle:
            while True:
                request = bytearray(head + extent * batch)
                struct.pack_into('<QQIIII', request, 0, start, 0xFFFFFFFFFFFFFFFF, 0, 0, batch, 0)
                fcntl.ioctl(handle.fileno(), 0xC020660B, request, True)
                mapped = struct.unpack_from('<I', request, 20)[0]
                if mapped == 0: return total
                for index in range(mapped):
                    logical, _, length = struct.unpack_from('<QQQ', request, head + index * extent)
                    flags = struct.unpack_from('<I', request, head + index * extent + 40)[0]
                    if not flags & 0x2000: total += length
                    start = logical + length
                    if flags & 0x1: return total
    def walk(root):
        allocated = private = unknown = 0
        stack = [root]
        while stack:
            folder = stack.pop()
            try: entries = list(os.scandir(folder))
            except OSError: continue
            for entry in entries:
                try:
                    if entry.is_dir(follow_symlinks=False): stack.append(entry.path); continue
                    if not entry.is_file(follow_symlinks=False): continue
                    info = entry.stat(follow_symlinks=False)
                except OSError: continue
                if info.st_nlink != 1: continue
                bytes_ = info.st_blocks * 512
                allocated += bytes_
                try: private += min(bytes_, private_of(entry.path))
                except OSError: unknown += bytes_
        return allocated, private, unknown
    return walk

walk = darwin() if sys.platform == 'darwin' else linux()
for root in sys.argv[1:]:
    allocated, private, unknown = walk(root)
    print(json.dumps({'path': root, 'allocatedBytes': allocated, 'privateBytes': private, 'unknownBytes': unknown}), flush=True)
`

/**
 * One folder as the filesystem sees its single-link files: `allocatedBytes` on disk, `privateBytes` held by no other
 * file, `unknownBytes` the filesystem would not say (counted as private by the caller, the walk's upper bound).
 */
export const ClonedRoot = Schema.Struct({
  path: Schema.String,
  allocatedBytes: Schema.Number,
  privateBytes: Schema.Number,
  unknownBytes: Schema.Number,
})
export type ClonedRoot = typeof ClonedRoot.Type

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(ClonedRoot))

/**
 * The private bytes of each folder, in one helper run. A folder the helper did not answer for is absent from the map;
 * no Python, or a platform with neither API, answers an empty map, and the caller keeps the walk's upper bound.
 */
export const probeClones = (input: { readonly paths: ReadonlyArray<string>; readonly helpers?: number | undefined }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const helpers = Math.max(1, input.helpers ?? 4)
    const groups = Array.from({ length: helpers }, (_, group) => input.paths.filter((_, index) => index % helpers === group)).filter(group => group.length > 0)
    const answered = yield* Effect.forEach(
      groups,
      group =>
        spawner.streamLines(ChildProcess.make('python3', ['-I', '-c', helper, ...group], { stdin: 'ignore', stderr: 'ignore' })).pipe(
          Stream.runCollect,
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        ),
      { concurrency: 'unbounded' },
    )

    return new Map(
      answered
        .flat()
        .flatMap(line => Option.toArray(decodeLine(line)))
        .map(root => [root.path, root] as const),
    )
  }).pipe(Effect.withSpan('disk clones probe', { attributes: { roots: input.paths.length } }))

/**
 * A root's walk corrected by the probe. Bytes the walk left to it (`node_modules` on a volume that clones) are added
 * back: the probe's single-link bytes over the whole root minus the ones the walk saw. Then the clone-shared bytes move
 * from unique to shared. A root the probe did not answer keeps the walk's numbers, incomplete if it deferred any.
 */
export const withClones = (usage: DiskRootUsage, probed: ReadonlyMap<string, ClonedRoot>): DiskRootUsage => {
  const clones = probed.get(usage.root.path)
  if (clones === undefined) return usage.dependenciesDeferred ? { ...usage, complete: false } : usage
  const dependencies = usage.dependenciesDeferred ? Math.max(0, clones.allocatedBytes - usage.singleLinkBytes) : 0
  const uniqueBytes = usage.uniqueBytes + dependencies
  const shared = Math.min(uniqueBytes, Math.max(0, clones.allocatedBytes - clones.privateBytes - clones.unknownBytes))
  return {
    ...usage,
    sizeBytes: usage.sizeBytes + dependencies,
    uniqueBytes: uniqueBytes - shared,
    sharedBytes: usage.sharedBytes + shared,
    singleLinkBytes: usage.singleLinkBytes + dependencies,
    roles: { ...usage.roles, dependencies: usage.roles.dependencies + dependencies },
    dependenciesDeferred: false,
  }
}
