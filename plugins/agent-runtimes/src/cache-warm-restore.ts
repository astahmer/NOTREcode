import { Kernel } from '@notrecode/kernel/kernel-service'
import { externalTurnKindOf } from '@notrecode/agent-runtime-contracts/ids'
import { runsGet, runsList, runsRecord } from '@notrecode/runs/contracts'
import { usageRequests } from '@notrecode/usage/contracts'
import { sha256Hex } from '@notrecode/transport/sha256'
import { Cause, Clock, Effect, Option } from 'effect'
import { activeStates } from './active-states.ts'
import { CacheWarmLaunch } from './cache-warm-launch.ts'
import { type CacheWarmFacts, readCacheWarm } from './cache-warm-facts.ts'
import type { CliCacheWarmer, PingUsage } from './cli-cache-warm.ts'
import { cacheWarmStep } from './external-receipt.ts'
import { ExternalThreadHistory } from './history.ts'

/** Overdue restored calls go out one after another, this far apart, never all at once after a start. */
const restoreStaggerMs = 10_000

/** Expiry margin: a restored call is not sent in the last minute of the cache's lifetime. */
const restoreExpiryMarginMs = 60_000

/** The error's tag for a log line: never its message, which can carry a path or a prompt. */
export const errorTag = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return typeof error === 'object' && error !== null && '_tag' in error && typeof error._tag === 'string' ? error._tag : 'defect'
}

/**
 * The text the turn appended to the system prompt, derived again: its instructions from the stored input of `runId` (the
 * turn that launched the CLI session, `facts.launchedBy` for a wake turn), the system text from the thread's latest stored
 * session (as a wake turn takes it, not a fresh read). It must hash to the journaled `appendedHash`; a text that differs, or
 * cannot be read, means no call, and the turn is skipped with a log line.
 */
export const appendedAgain = (agent: string, runId: string, threadId: string, facts: CacheWarmFacts) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const { input } = yield* kernel.invoke(runsGet, { runId })
    const instructions =
      typeof input === 'object' && input !== null && 'instructions' in input && typeof input.instructions === 'string' ? input.instructions : undefined
    const known = yield* ExternalThreadHistory.latestSession({ threadId, read: [], agent })
    const text = CacheWarmLaunch.appendedText(instructions, known?.instructions?.system)
    const hash = text === '' ? null : yield* sha256Hex(text, globalThis.crypto?.subtle)
    if (hash !== facts.appendedHash) {
      yield* Effect.logWarning('a keep-warm call was skipped: the appended text of its turn changed', { runId })
      return Option.none<string>()
    }

    return Option.some(text)
  }).pipe(
    Effect.catchCause(cause =>
      Effect.as(
        Effect.logWarning('a keep-warm call was skipped: the appended text of its turn cannot be read', { runId, error: errorTag(cause) }),
        Option.none<string>(),
      ),
    ),
  )

/** A stored wait that is still alive: `made` calls went out since its turn, the last one (or the turn's write) at `lastAt`. */
interface RestoredWait {
  readonly threadId: string
  readonly runId: string
  readonly facts: CacheWarmFacts
  readonly appended: string
  readonly lastAt: number
  readonly made: number
  readonly expiry: number
}

export interface RestoreOptions {
  /** The agent whose turns are restored: its turn kind is the stored runs' kind. */
  readonly agent: string
  readonly warmer: CliCacheWarmer
  readonly lifetimeMs: number
  readonly durationMs: number
  /**
   * One due call of a restored turn, guarded the way a live call is: the plan check, the claim, then the call itself.
   * The call number counts the calls this thread's wait has made, as the warmer's `ping` does.
   */
  readonly call: (turn: {
    readonly threadId: string
    readonly runId: string
    readonly facts: CacheWarmFacts
    /** The text the turn appended to the system prompt, derived again and checked against the journaled hash. */
    readonly appended: string
    readonly call: number
  }) => Effect.Effect<PingUsage | undefined>
}

/**
 * Re-arms the keep-warm waits of the turns the last server run left, from the facts each turn journaled and the calls each
 * thread's wait made since (its `cache-warm` usage rows). Reads only: nothing is leased or called here. The next call is due
 * 90% of the lifetime after the last cache read or write, the duration counts from the turn's cache write; an overdue one
 * goes out at once (staggered), and only while its cache can still be alive; the expiry is tested again just before the
 * call, because the wait for a permit can be long.
 */
export const restoreCacheWarm = Effect.fn('restore keep-warm calls')(function* (options: RestoreOptions) {
  const kernel = yield* Kernel
  const now = yield* Clock.currentTimeMillis
  // `perThread: 1` reads only each thread's newest run: a wake turn journals its own facts (cache-warm-wake.ts), so the newest
  // run of a thread is the one whose facts hold its wait.
  const listed = yield* kernel.invoke(runsList, { kind: externalTurnKindOf(options.agent), perThread: 1, limit: 1000 })
  // A run updated before the duration's start has a cache write before it too, so its wait has ended.
  const settled = listed.filter(run => run.threadId !== null && run.updatedAt >= now - options.durationMs && !activeStates.some(state => state === run.state))

  const restorable: Array<RestoredWait> = []
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the restorable waits keep the order the runs were listed in
  for (const run of settled) {
    const record = yield* kernel.invoke(runsRecord, { runId: run.runId }).pipe(
      Effect.map(Option.some),
      Effect.catchCause(cause =>
        Effect.as(Effect.logWarning('restore skipped a run whose record cannot be read', { runId: run.runId, error: errorTag(cause) }), Option.none()),
      ),
    )
    if (Option.isNone(record)) continue
    const entry = record.value.entries.findLast(each => each.name === cacheWarmStep)
    const facts = entry === undefined ? Option.none() : readCacheWarm(entry.data)
    if (Option.isNone(facts) || run.threadId === null) continue
    // A turn that ran on the CLI's own login leased no account: a restored call could not be certified for one, so none is made.
    if (facts.value.account === null) continue
    // The thread's calls since its turn's cache write, oldest first: each one is a row the live loop wrote after it called.
    // A failed lookup is never a go-ahead: the claims live in memory and a restart empties them, so nothing else would
    // refuse a call numbered again. The thread is skipped; its wait is lost, and only the other threads are restored.
    const calls = yield* kernel.invoke(usageRequests, { purpose: 'cache-warm', thread: run.threadId, from: facts.value.cachedAt, limit: 200 }).pipe(
      Effect.map(page => Option.some(page.requests.filter(row => row.at >= facts.value.cachedAt).toSorted((a, b) => a.at - b.at))),
      Effect.catchCause(cause =>
        Effect.as(Effect.logWarning('restore skipped a thread whose calls cannot be read', { runId: run.runId, error: errorTag(cause) }), Option.none()),
      ),
    )
    if (Option.isNone(calls)) continue
    const callsMade = calls.value
    // A call that wrote more than it read ended the warming there, as the live loop stops; nothing is restored after it.
    const last = callsMade.at(-1)
    if (last !== undefined && last.cacheWriteTokens > last.cachedTokens) continue
    // A call's read or write renews the cache: the lifetime counts from the last one, and the duration from the turn. A row's
    // `at` is the end of its call (the plugin stamps it after the call returned). A failed call without a row leaves the last
    // known read where it was, so the expiry still ends the wait: at most one more try per restart, between 90% of the
    // lifetime and one minute before its end.
    const lastAt = last?.at ?? facts.value.cachedAt
    const expiry = lastAt + options.lifetimeMs - restoreExpiryMarginMs
    if (now >= expiry) continue
    const appended = yield* appendedAgain(options.agent, facts.value.launchedBy ?? run.runId, run.threadId, facts.value)
    if (Option.isNone(appended)) continue
    restorable.push({ threadId: run.threadId, runId: run.runId, facts: facts.value, appended: appended.value, lastAt, made: callsMade.length, expiry })
  }

  // Overdue ones first, by expiry (the one closest to its end goes first), each next one a stagger later.
  const overdue = restorable.filter(turn => turn.lastAt + options.lifetimeMs * 0.9 <= now).sort((a, b) => a.expiry - b.expiry)
  const notBefore = new Map(overdue.map((turn, index) => [turn.threadId, now + index * restoreStaggerMs] as const))

  for (const turn of restorable) {
    // The numbering goes on from the calls the thread already made, so the next call is claimed under its own number.
    let calls = turn.made
    let checked = false
    const ping = Effect.suspend(() => {
      calls += 1
      // The first call after a start tests the expiry; later calls of this wait are live ones, which the cache refresh keeps alive.
      const firstCall = !checked
      checked = true
      return Effect.flatMap(Clock.currentTimeMillis, at =>
        firstCall && at >= turn.expiry
          ? Effect.succeed(undefined)
          : options.call({ threadId: turn.threadId, runId: turn.runId, facts: turn.facts, appended: turn.appended, call: calls }),
      )
    })
    yield* options.warmer.arm({
      threadId: turn.threadId,
      ping,
      lifetimeMs: options.lifetimeMs,
      durationMs: options.durationMs,
      promptTokens: turn.facts.promptTokens,
      compactAt: turn.facts.compactAt,
      cachedAt: turn.facts.cachedAt,
      sentAt: turn.lastAt,
      notBefore: notBefore.get(turn.threadId),
      onlyIfMissing: true,
    })
  }
})
