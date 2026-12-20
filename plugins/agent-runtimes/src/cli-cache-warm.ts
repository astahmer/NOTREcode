import { Clock, Duration, Effect, FiberMap, Semaphore } from 'effect'

/** What one ping read and wrote; undefined when the CLI reported no usage. */
export interface PingUsage {
  readonly cachedTokens: number
  readonly cacheWriteTokens: number
}

/**
 * Keep-warm pings for a CLI session left idle (prompt-cache study 2026-12-18: a 4.4 h gap rewrote the whole prompt at 2×
 * input). After a turn, `ping` resumes the session without saving to it at 90% of the cache lifetime, until `duration`
 * after that turn: a cache read refreshes the entry, so the next message reads the prefix instead of writing it again. A
 * ping that wrote more than it read found the cache gone, so warming stops there. The same rule as agent-loop's
 * `cache-warm.ts`, for a prompt only the CLI can send.
 */
export interface CliCacheWarmer {
  readonly arm: (input: {
    readonly threadId: string
    readonly ping: Effect.Effect<PingUsage | undefined>
    readonly lifetimeMs: number
    readonly durationMs: number
    /** The prompt the turn's last request sent: a small one rewrites for less than the pings would cost. */
    readonly promptTokens: number
  }) => Effect.Effect<void>
  /** A turn is starting on the thread: it refreshes the cache itself. */
  readonly disarm: (threadId: string) => Effect.Effect<void>
}

/** Claude Code writes its prompt cache with a one-hour lifetime (2× input per written token). */
export const claudeCacheLifetimeMs = 3_600_000

/**
 * One ping after a turn, a cache read of about a twentieth of what one rewrite costs: it pays for itself when one idle
 * session in twenty comes back within the next hour. Measured 2026-12-19: 4 of 29 pings were followed by a turn within
 * the hour (megacook 2026-12-19 chose one ping over two, `.tmp/megacook/2026-12-19/`).
 */
export const claudeCacheWarmDefaultMs = 3_600_000

/** Below this many prompt tokens a rewrite costs too little to be worth a ping (megacook 2026-12-19, both seats 50–60k). */
export const claudeCacheWarmMinPromptTokens = 50_000

/** What a CLI reported spending, the running totals included when it reports them. */
interface Spent {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cachedTokens: number
  readonly cacheWriteTokens: number
  readonly costMicros: number
}

/**
 * What the ping alone spent. A `--resume` restores the session's running totals (Claude Code 2.1.346), so the ping
 * reports the session's last totals plus its own; a report under them restored nothing and is the ping's whole spend.
 */
export const pingSpend = (input: { readonly reported: Spent; readonly session: Spent }): Spent =>
  input.reported.inputTokens < input.session.inputTokens
    ? input.reported
    : {
        inputTokens: Math.max(0, input.reported.inputTokens - input.session.inputTokens),
        outputTokens: Math.max(0, input.reported.outputTokens - input.session.outputTokens),
        cachedTokens: Math.max(0, input.reported.cachedTokens - input.session.cachedTokens),
        cacheWriteTokens: Math.max(0, input.reported.cacheWriteTokens - input.session.cacheWriteTokens),
        costMicros: Math.max(0, input.reported.costMicros - input.session.costMicros),
      }

/** Pings run in the plugin's scope, at most `concurrency` in flight across all threads. */
export const makeCliCacheWarmer = Effect.fn('make cli cache warmer')(function* (options: { readonly concurrency: number; readonly minPromptTokens: number }) {
  const loops = yield* FiberMap.make<string>()
  const gates = Semaphore.makeUnsafe(Math.max(1, options.concurrency))

  const warm = (input: Parameters<CliCacheWarmer['arm']>[0]) =>
    Effect.gen(function* () {
      const armed = yield* Clock.currentTimeMillis
      let sent = armed
      while (true) {
        const due = sent + input.lifetimeMs * 0.9
        if (due >= armed + input.durationMs) return
        yield* Effect.sleep(Duration.millis(Math.max(0, due - (yield* Clock.currentTimeMillis))))
        sent = yield* Clock.currentTimeMillis
        const usage = yield* gates
          .withPermits(1)(input.ping)
          .pipe(
            Effect.catchCause(cause => Effect.as(Effect.logWarning('cli cache warm ping failed', { threadId: input.threadId, cause }), undefined)),
            Effect.withSpan('cli cache warm ping', { attributes: { threadId: input.threadId } }),
          )
        if (usage === undefined || usage.cacheWriteTokens > usage.cachedTokens) return
      }
    })
  const warmer: CliCacheWarmer = {
    arm: input =>
      input.promptTokens < options.minPromptTokens
        ? FiberMap.remove(loops, input.threadId)
        : FiberMap.run(loops, input.threadId, warm(input)).pipe(Effect.asVoid),
    disarm: threadId => FiberMap.remove(loops, threadId),
  }
  return warmer
})
