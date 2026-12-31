import type { Invocation } from '@notrecode/kernel/invocation'
import { Duration, Effect, FiberMap } from 'effect'
import type { TurnReader } from './turn-messages.ts'

/**
 * Pre-expiry compaction (`promptCache.preExpiryCompaction`), the second idle-cache strategy beside keep-warm. A root
 * thread left idle past its provider's cache lifetime re-sends its whole prompt uncached on the next message; compacting
 * it shortly before the lifetime ends makes that message send a smaller prompt, and the summary itself reads the cache
 * the thread's last step wrote (`context.compact` now sends the thread's prefix). Measured in
 * plugins/agent-loop/README.md: worth it only for root threads past 300k tokens on ~30-minute routes, never
 * for subagent threads (they rarely come back, so the call costs more than the miss), which is why it ships off.
 */
export interface PreExpiryCompaction {
  readonly threadId: string
  readonly agent: string
  readonly model: string
  readonly as: Invocation
  /** Whose turn armed it: the summary leaves out what that turn may not read. */
  readonly reader: TurnReader | undefined
}

export interface PreExpiryCompactor<R = never> {
  /** After a model step answered on a root thread: compact `threadId` before its cache lifetime ends. */
  readonly arm: (input: PreExpiryCompaction & { readonly lifetime: number }) => Effect.Effect<void, never, R>
  /** A new step is starting: that step refreshes the cache, so the idle compaction stops. */
  readonly disarm: (threadId: string) => Effect.Effect<void>
}

/** The strategy's pure decisions: whether a thread is worth it, when, and off which lifetime. */
export class PreExpiryCache {
  /** A thread whose last step sent fewer prompt tokens than this is not worth compacting: its uncached resend costs little. */
  static readonly minTokens = 300_000

  /** The lead before the lifetime ends: a tenth of it, at most three minutes, so the summary still reads the cached prefix. */
  static readonly lead = (lifetime: number) => Math.min(180_000, Math.floor(lifetime / 10))

  /** Idle time after which a thread compacts: `lifetime` minus the lead. */
  static readonly due = (lifetime: number) => lifetime - PreExpiryCache.lead(lifetime)

  /**
   * The lifetime to compact an answered step's thread at, or undefined when it is not one pre-expiry compaction serves:
   * disabled, a subagent thread, under the token floor, or a model no `promptCache.warm.lifetimes` pattern names.
   */
  static readonly lifetime = (input: {
    readonly enabled: boolean
    readonly ancestors: number
    readonly promptTokens: number
    readonly minTokens: number
    readonly lifetime: number | undefined
  }): number | undefined => (input.enabled && input.ancestors === 0 && input.promptTokens >= input.minTokens ? input.lifetime : undefined)
}

type CompactBeforeExpiry<R> = (input: PreExpiryCompaction) => Effect.Effect<void, unknown, R>

/** Compacts once per idle stretch, each thread in its own fiber; closing the plugin interrupts them all. */
export const makePreExpiryCompactor = Effect.fn('context pre-expiry compactor make')(function* <R>(compact: CompactBeforeExpiry<R>) {
  const loops = yield* FiberMap.make<string>()

  const run = (input: PreExpiryCompaction & { readonly lifetime: number }) =>
    Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(PreExpiryCache.due(input.lifetime)))
      yield* compact(input).pipe(
        Effect.catchCause(cause => Effect.as(Effect.logWarning('pre-expiry compaction failed', { threadId: input.threadId, cause }), undefined)),
        Effect.withSpan('context compaction pre-expiry', { attributes: { threadId: input.threadId, model: input.model } }),
      )
    })
  const compactor: PreExpiryCompactor<R> = {
    arm: input => FiberMap.run(loops, input.threadId, run(input)).pipe(Effect.asVoid),
    disarm: threadId => FiberMap.remove(loops, threadId),
  }
  return compactor
})
