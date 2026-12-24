import { Effect } from 'effect'

/** Free bytes on the file system that holds `path`, a file or a directory. Effect's `FileSystem` has no such call. */
export const freeDiskBytes = (path: string) =>
  Effect.tryPromise(async () => {
    const { statfs } = await import('node:fs/promises')
    const info = await statfs(path)

    return info.bavail * info.bsize
  })
