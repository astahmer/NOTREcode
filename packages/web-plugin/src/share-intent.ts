import { Effect, Predicate } from 'effect'

/**
 * The first Share's hand-off (multiplayer M34): a solo home's Share (the plugin manager's) turns sharing on, which loads
 * the invitations plugin and its own Share in that thread's header. The person pressed Share once, so that Share opens
 * by itself instead of asking for a second press. Kept for this tab only (`sessionStorage`), for one thread, and read
 * once.
 */
const key = 'notre:share-open'

/** The thread a `notre:share-thread` event's detail names, read at the page event's boundary; `undefined` when it names none. */
const readThreadId = (detail: unknown): string | undefined =>
  Predicate.hasProperty(detail, 'threadId') && typeof detail.threadId === 'string' && detail.threadId !== '' ? detail.threadId : undefined

export const ShareIntent = {
  /**
   * The page event the palette's "Share this thread" sends (`page.pluginmanager.share`, M36), its detail `{ threadId }`:
   * whichever Share that thread's header draws opens, the invitations plugin's on a shared home, the plugin manager's
   * first Share on a solo one. One command, one flow, whatever the home.
   */
  event: 'notre:share-thread',
  /** The thread a `notre:share-thread` event names, or `undefined` for a detail that names none. */
  threadOf: readThreadId,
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
