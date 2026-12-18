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
  }) => Effect.Effect<void>
  /** A turn is starting on the thread: it refreshes the cache itself. */
  readonly disarm: (threadId: string) => Effect.Effect<void>
}

/** Claude Code writes its prompt cache with a one-hour lifetime (2× input per written token). */
export const claudeCacheLifetimeMs = 3_600_000

/**
 * Two pings after a turn, each a cache read of about a twentieth of what one rewrite costs: they pay for themselves when
 * one idle session in twenty comes back within two hours (megacook 2026-12-18, `.tmp/megacook/2026-12-18/`).
 */
export const claudeCacheWarmDefaultMs = 7_200_000

/** Pings run in the plugin's scope, at most `concurrency` in flight across all threads. */
export const makeCliCacheWarmer = Effect.fn('make cli cache warmer')(function* (concurrency: number) {
  const loops = yield* FiberMap.make<string>()
  const gates = Semaphore.makeUnsafe(Math.max(1, concurrency))

  const warm = (input: Parameters<CliCacheWarmer['arm']>[0]) =>
    Effect.gen(function* () {
      const armed = yield* Clock.currentTimeMillis
      let sent = armed
      while (true) {
        const due = sent + input.lifetimeMs * 0.9
        if (due >= armed + input.durationMs) return
        yield* Effect.sleep(Duration.millis(Math.max(0, due - (yield* Clock.currentTimeMillis))))
        sent = yield* Clock.currentTimeMillis
        const usage = yield* gates.withPermits(1)(input.ping).pipe(
          Effect.catchCause(cause => Effect.as(Effect.logWarning('cli cache warm ping failed', { threadId: input.threadId, cause }), undefined)),
          Effect.withSpan('cli cache warm ping', { attributes: { threadId: input.threadId } }),
        )
        if (usage === undefined || usage.cacheWriteTokens > usage.cachedTokens) return
      }
    })
  const warmer: CliCacheWarmer = {
    arm: input => FiberMap.run(loops, input.threadId, warm(input)).pipe(Effect.asVoid),
    disarm: threadId => FiberMap.remove(loops, threadId),
  }
  return warmer
})
