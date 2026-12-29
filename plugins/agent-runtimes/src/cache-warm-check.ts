import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { externalTurnKindOf } from '@notrecode/agent-runtime-contracts/ids'
import { runsList } from '@notrecode/runs/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { Cause, Clock, Effect, Option, Schema } from 'effect'
import { activeStates } from './active-states.ts'

/**
 * Before a keep-warm ping starts, the stored runs answer whether the turn that armed it is still the thread's newest
 * Claude turn: nearly half of the calls went to a thread that already had a newer turn. A wait that survives in a copy of
 * the plugin nothing disarmed, or a wake turn the session started itself, never reaches the CLI.
 */

/** A Claude turn of the thread is running: it keeps the cache warm itself. */
class CacheWarmTurnRunning extends Schema.TaggedError<CacheWarmTurnRunning>()('CacheWarmTurnRunning', {
  threadId: Schema.String,
  runId: Schema.String,
  hint: Schema.String,
}) {}

/** A turn of the thread was created after the one that armed the call. */
class CacheWarmNewerTurn extends Schema.TaggedError<CacheWarmNewerTurn>()('CacheWarmNewerTurn', {
  threadId: Schema.String,
  runId: Schema.String,
  hint: Schema.String,
}) {}

/** The thread was archived after the call was armed: an archived thread refuses every turn, so it gets no keep-warm call either. */
class CacheWarmThreadArchived extends Schema.TaggedError<CacheWarmThreadArchived>()('CacheWarmThreadArchived', {
  threadId: Schema.String,
  runId: Schema.String,
  hint: Schema.String,
}) {}

/** The stored runs could not say: the lookup failed, or the turn that armed the call is not in its answer. Never a go-ahead. */
class CacheWarmLookupFailed extends Schema.TaggedError<CacheWarmLookupFailed>()('CacheWarmLookupFailed', {
  threadId: Schema.String,
  runId: Schema.String,
  hint: Schema.String,
}) {}

/** This call was already claimed: another copy of the plugin, or an earlier pass, sent it. */
class CacheWarmAlreadyClaimed extends Schema.TaggedError<CacheWarmAlreadyClaimed>()('CacheWarmAlreadyClaimed', {
  threadId: Schema.String,
  runId: Schema.String,
  hint: Schema.String,
}) {}

const cacheWarmErrors = [CacheWarmTurnRunning, CacheWarmNewerTurn, CacheWarmThreadArchived, CacheWarmLookupFailed, CacheWarmAlreadyClaimed] as const

/** How long a claim is remembered: a call is never due twice within two hours of its turn. */
const cacheWarmClaimTtlMs = 2 * 3_600_000

export const agentExternalCacheWarmClaim = defineOperation({
  id: 'agent.external.cacheWarm.claim',
  kind: 'mutation',
  description:
    "Claims one keep-warm call of a Claude Code turn, if that turn is still the thread's newest Claude turn and nothing runs on the thread. Fails with the reason it may not be sent. Runs only when a keep-warm call is due; changes nothing stored.",
  input: Schema.Struct({
    agent: Schema.String,
    threadId: Schema.String,
    runId: Schema.String,
    /** The number of the call among the ones this turn may send: one claim covers one due call. Absent counts as the first. */
    call: Schema.optionalKey(Schema.Int),
  }),
  output: Schema.Struct({}),
  error: Schema.Union(cacheWarmErrors),
})

export type CacheWarmClaimInput = typeof agentExternalCacheWarmClaim.input.Type

/** One run as the stored list gives it: only what the verdict reads. */
export interface ListedRun {
  readonly runId: string
  readonly kind: string
  readonly state: string
  readonly createdAt: number
}

/**
 * The verdict over the listed runs, tested in this order: a run in an active state (the own one too) first, then the own
 * run's absence or the lookup, then a newer turn. Runs of a `…background` kind are not turns and are left out.
 */
const judgeCacheWarm = (input: { readonly threadId: string; readonly runId: string; readonly runs: ReadonlyArray<ListedRun> }) => {
  const turns = input.runs.filter(run => !run.kind.endsWith('.background'))
  const { threadId, runId } = input
  if (turns.some(run => activeStates.some(state => state === run.state)))
    return new CacheWarmTurnRunning({ threadId, runId, hint: 'A newer turn of this thread is running and keeps the cache warm itself. Nothing to do.' })
  const own = turns.find(run => run.runId === runId)
  if (own === undefined)
    return new CacheWarmLookupFailed({
      threadId,
      runId,
      hint: 'The stored runs did not list the turn that armed this call. Check `notre runs list`; the call is skipped until they do.',
    })
  if (turns.some(run => run.runId !== runId && run.createdAt >= own.createdAt))
    return new CacheWarmNewerTurn({ threadId, runId, hint: 'A newer turn of this thread ran and keeps the cache warm itself. Nothing to do.' })
  return undefined
}

/**
 * The claim implementation of one loaded copy of the plugin. The claimed calls live here, in this copy; the kernel
 * resolves the operation to the current copy, so an old copy still draining and the new one meet in the same list.
 */
export const cacheWarmClaimOf = () => {
  const claimed = new Map<string, number>()
  return (input: CacheWarmClaimInput): Effect.Effect<{}, CacheWarmClaimError, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const now = yield* Clock.currentTimeMillis
      const { threadId, runId } = input
      // Read first: an archived thread gets no call, whatever its turns say. A thread that cannot be read is no go-ahead either.
      const thread = yield* kernel.invoke(threadsGet, { thread: threadId }).pipe(
        Effect.mapError(
          () =>
            new CacheWarmLookupFailed({
              threadId,
              runId,
              hint: 'The thread could not be read. Check `notre threads get <thread>`; the call is skipped until it can.',
            }),
        ),
      )
      if (thread.archivedAt !== null)
        return yield* Effect.fail(
          new CacheWarmThreadArchived({
            threadId,
            runId,
            hint: 'This thread is archived, so it gets no keep-warm call. Unarchive it to keep its cache warm.',
          }),
        )
      const listed = yield* kernel.invoke(runsList, { kind: externalTurnKindOf(input.agent), threadId, limit: 50 }).pipe(
        Effect.mapError(
          () =>
            new CacheWarmLookupFailed({
              threadId,
              runId,
              hint: 'The stored runs could not be listed. Check `notre runs list`; the call is skipped until they can.',
            }),
        ),
      )
      const verdict = judgeCacheWarm({ threadId, runId, runs: listed })
      if (verdict !== undefined) return yield* Effect.fail(verdict)
      // Test and add in one step: no yield between the look-up and the claim, so two callers cannot both pass.
      for (const [key, at] of claimed) if (now - at > cacheWarmClaimTtlMs) claimed.delete(key)
      const key = input.call === undefined ? runId : `${runId}#${input.call}`
      if (claimed.has(key))
        return yield* Effect.fail(
          new CacheWarmAlreadyClaimed({ threadId, runId, hint: 'This keep-warm call was already sent by another copy of the plugin. Nothing to do.' }),
        )
      claimed.set(key, now)

      return {}
    })
}

export type CacheWarmClaimError = CacheWarmTurnRunning | CacheWarmNewerTurn | CacheWarmThreadArchived | CacheWarmLookupFailed | CacheWarmAlreadyClaimed

/** Why a call was not sent, as a short tag for the log line: the tag of the failure, or `defect`. */
const reasonOf = (cause: Cause.Cause<unknown>): string =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => 'defect',
    onSome: error => (typeof error === 'object' && error !== null && '_tag' in error ? String(error._tag) : 'failed'),
  })

/**
 * The log line of a skipped call. A failed lookup or a defect is a fault the operator should see at info; the expected
 * refusals (a newer turn, a call already claimed, a turn running) stay at debug.
 */
const skipLog = (threadId: string, cause: Cause.Cause<unknown>) => {
  const reason = reasonOf(cause)
  const log = reason === 'CacheWarmLookupFailed' || reason === 'defect' ? Effect.logInfo : Effect.logDebug
  return log('a cache-warm call was not sent', { threadId, reason })
}

/**
 * One due keep-warm call, in the order the warmer relies on: the plan check first, then the claim, then the call itself.
 * The claim is the last step before the process starts. Any failure, defect included, sends nothing and gives `undefined`,
 * which ends the warm loop.
 */
export const guardedCacheWarmCall = Effect.fn('keep-warm call')(function* <A>(steps: {
  readonly threadId: string
  /** False when the account's plan is spent: no call. */
  readonly plan: Effect.Effect<boolean>
  /** Succeeds when the call may be sent; any failure names why it may not. */
  readonly claim: Effect.Effect<unknown, unknown>
  readonly call: Effect.Effect<A | undefined>
}) {
  if (!(yield* steps.plan)) return undefined
  const claimed = yield* steps.claim.pipe(
    Effect.as(true),
    Effect.catchCause(cause => Effect.as(skipLog(steps.threadId, cause), false)),
  )
  if (!claimed) return undefined

  return yield* steps.call
})
