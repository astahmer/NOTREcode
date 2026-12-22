import { applyHotUpdate, type HotUpdate, type HotUpdatePatch } from '@notrecode/runtime-contracts/serve-restart'
import { Effect, SubscriptionRef } from 'effect'

/** How a `notre serve --hot` server starts: idle, with no change handled yet. */
export const hotIdle: HotUpdate = { phase: 'idle', problem: null, last: null }

/**
 * The hot server's one shared state: the web rebuild's phase and problem, and the last change any hot watcher handled.
 * Patches merge atomically from one SubscriptionRef, so a phase update and a change report sent at the same time never
 * overwrite each other.
 */
export const makeHotUpdates = Effect.fn('hot updates make')(function* (initial: HotUpdate | null) {
  const updates = yield* SubscriptionRef.make(initial)
  /** Applies one patch and answers the merged state; callers mirror it, and `SubscriptionRef.changes` publishes it. */
  const apply = (patch: HotUpdatePatch) => SubscriptionRef.updateAndGet(updates, current => applyHotUpdate(current ?? hotIdle, patch))

  return { updates, apply }
})
