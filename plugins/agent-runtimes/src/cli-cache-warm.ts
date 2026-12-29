import { Clock, Duration, Effect, FiberMap, Semaphore } from 'effect'
import { Spend } from '@notrecode/agent-runtime-contracts/spend'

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
    /**
     * The size the next request finds: the prompt of the turn's last request and the answer to it, 0 when it was not measured.
     * A small one rewrites for less than the pings would cost.
     */
    readonly promptTokens: number
    /** The prompt size at which the CLI compacts the session; absent when the runtime does not know it, and nothing is sent. */
    readonly compactAt?: number | undefined
    /** When the turn's cache was last written: the origin of the duration. Absent: now. */
    readonly cachedAt?: number | undefined
    /** When the thread's last call started (a restored wait after earlier calls): the first due call counts from it. Absent: the origin. */
    readonly sentAt?: number | undefined
    /** The first call not before this time (a restored call that is overdue waits for its place in the stagger). */
    readonly notBefore?: number | undefined
    /** Arms only when the thread has no wait: a restored wait never replaces the live one a turn armed meanwhile. */
    readonly onlyIfMissing?: boolean | undefined
  }) => Effect.Effect<void>
  /** A turn is starting on the thread: it refreshes the cache itself. */
  readonly disarm: (threadId: string) => Effect.Effect<void>
  /** When a ping last read the thread's cache, which renews it; null when none did since its last turn. */
  readonly refreshedAt: (threadId: string) => number | null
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

/**
 * How far under its compaction limit a session must be for a ping. Over the limit the CLI compacts first, for a summary
 * nobody keeps, because a ping saves nothing. The notes a resume adds are in no reading, hence the distance.
 */
const compactionMargin = 10_000

/** Whether a session is known to have room for one more request: an unknown size or limit is a no. */
const hasRoom = (input: { readonly promptTokens: number; readonly compactAt?: number | undefined }) =>
  input.promptTokens > 0 && input.compactAt !== undefined && input.promptTokens + compactionMargin < input.compactAt

/** What a CLI reported spending, the running totals included when it reports them. */
interface Spent {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cachedTokens: number
  readonly cacheWriteTokens: number
  readonly costMicros: number
}

/**
 * What the ping alone spent. A CLI that reports running totals (`ledger`) restores the session's on a `--resume` (Claude
 * Code 2.1.346), so the ping reports the session's last totals plus its own; a report under them restored nothing. A CLI
 * that reports each call alone names the ping's whole spend, and nothing comes off it.
 */
export const pingSpend = ({
  reported: { ledger, ...reported },
  session,
}: {
  readonly reported: Spent & { readonly ledger?: 'process' | 'session' | undefined }
  readonly session: Spent
}): Spent => (ledger === undefined || reported.inputTokens < session.inputTokens ? reported : Spend.since(reported, session))

/** Pings run in the plugin's scope, at most `concurrency` in flight across all threads. */
export const makeCliCacheWarmer = Effect.fn('make cli cache warmer')(function* (options: { readonly concurrency: number; readonly minPromptTokens: number }) {
  const loops = yield* FiberMap.make<string>()
  const refreshed = new Map<string, number>()
  const gates = Semaphore.makeUnsafe(Math.max(1, options.concurrency))

  const warm = (input: Parameters<CliCacheWarmer['arm']>[0]) =>
    Effect.gen(function* () {
      // The duration counts from the turn's cache write, not from when this wait was armed (a restored wait arms later).
      const origin = input.cachedAt ?? (yield* Clock.currentTimeMillis)
      let sent = input.sentAt ?? origin
      let first = true
      while (true) {
        const due = Math.max(sent + input.lifetimeMs * 0.9, first ? (input.notBefore ?? 0) : 0)
        first = false
        if (due >= origin + input.durationMs) return
        yield* Effect.sleep(Duration.millis(Math.max(0, due - (yield* Clock.currentTimeMillis))))
        sent = yield* Clock.currentTimeMillis
        const usage = yield* gates
          .withPermits(1)(input.ping)
          .pipe(
            Effect.catchCause(cause => Effect.as(Effect.logWarning('cli cache warm ping failed', { threadId: input.threadId, cause }), undefined)),
            Effect.withSpan('cli cache warm ping', { attributes: { threadId: input.threadId } }),
          )
        if (usage === undefined || usage.cacheWriteTokens > usage.cachedTokens) return
        refreshed.set(input.threadId, sent)
      }
    })
  const warmer: CliCacheWarmer = {
    arm: input => {
      const skipped = input.promptTokens < options.minPromptTokens || !hasRoom(input)
      // `onlyIfMissing` is checked and forked in one step by FiberMap, so a live wait armed meanwhile is kept, never replaced.
      if (input.onlyIfMissing === true)
        return skipped ? Effect.void : FiberMap.run(loops, input.threadId, warm(input), { onlyIfMissing: true }).pipe(Effect.asVoid)
      return skipped ? FiberMap.remove(loops, input.threadId) : FiberMap.run(loops, input.threadId, warm(input)).pipe(Effect.asVoid)
    },
    disarm: threadId => Effect.andThen(FiberMap.remove(loops, threadId), () => Effect.sync(() => refreshed.delete(threadId))),
    refreshedAt: threadId => refreshed.get(threadId) ?? null,
  }
  return warmer
})
