import { Effect } from 'effect'

/**
 * The first Share's hand-off (multiplayer M34): a solo home's Share (the plugin manager's) turns sharing on, which loads
 * the invitations plugin and its own Share in that thread's header. The person pressed Share once, so that Share opens
 * by itself instead of asking for a second press. Kept for this tab only (`sessionStorage`), for one thread, and read
 * once.
 */
const key = 'notre:share-open'

export const ShareIntent = {
  /** The person asked to share `threadId`: its Share opens as soon as it draws. */
  ask: (threadId: string) =>
    Effect.sync(() => {
      try {
        globalThis.sessionStorage.setItem(key, threadId)
      } catch {
        // No storage: Share draws closed and the person presses it once more.
      }
    }),
  /** Whether Share for `threadId` was asked for; answering true forgets it, so it opens once. */
  take: (threadId: string) =>
    Effect.sync(() => {
      try {
        if (threadId === '' || globalThis.sessionStorage.getItem(key) !== threadId) return false
        globalThis.sessionStorage.removeItem(key)
        return true
      } catch {
        return false
      }
    }),
}
