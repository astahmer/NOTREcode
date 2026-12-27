import { Effect, type FileSystem, Option } from 'effect'

/** Linux lists blocked requests under the lock they wait on. Match the actual child and its open jj lock file.
 * A lock file alone, an unrelated waiter or a host without procfs proves nothing. */
export const repositoryHolder = Effect.fnUntraced(
  function* (fs: FileSystem.FileSystem, pid: number) {
    const children = yield* fs.readFileString(`/proc/${pid}/task/${pid}/children`)
    const ours = new Set([String(pid), ...children.trim().split(/\s+/u)])
    const locks = yield* fs.readFileString('/proc/locks')
    const holders = new Map<string, string>()
    for (const line of locks.split('\n')) {
      const match = /^(\d+):\s+(->\s+)?(?:FLOCK|POSIX)\s+ADVISORY\s+WRITE\s+(\d+)\s+(\S+):(\d+)\s/u.exec(line)
      if (!match) continue
      const [, id, waiting, processId, device, inode] = match
      if (!id || !processId || !inode) continue
      const key = `${id}:${device}:${inode}`
      if (!waiting) {
        holders.set(key, processId)
        continue
      }
      const holder = holders.get(key)
      if (!holder || !ours.has(processId)) continue
      const folder = `/proc/${processId}/fd`
      for (const fd of yield* fs.readDirectory(folder)) {
        const file = `${folder}/${fd}`
        const name = yield* fs.readLink(file).pipe(Effect.option)
        if (Option.isNone(name) || !name.value.endsWith('/working_copy/working_copy.lock')) continue
        const info = yield* fs.stat(file)
        if (Option.isSome(info.ino) && String(info.ino.value) === inode) return holder
      }
    }

    return undefined
  },
  Effect.orElseSucceed(() => undefined),
)
