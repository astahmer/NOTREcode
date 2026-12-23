import { Host } from '@notrecode/host'
import { Effect } from 'effect'

/**
 * Whether a file's mode lets another account read it. Windows has no POSIX mode: Node reports 0o666 for every file it
 * can write, so the bits say nothing there and the answer is false; the profile directory's ACL is what keeps a worker
 * home owner-only on that platform.
 */
export const readableByOtherAccounts = Effect.fn('fleet owner-only mode')(function* (mode: number) {
  const host = yield* Host

  return host.platform !== 'win32' && (mode & 0o077) !== 0
})
