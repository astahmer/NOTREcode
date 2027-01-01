import { BudgetsStorageFailure, budgetsThreadOf } from '@notrecode/budgets/contracts'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { contribute } from '@notrecode/kernel/contribution'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { CurrentInvocation, type Participant, Participants } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { ConditionProbes } from '@notrecode/plans/condition-probes'
import { plansCancel, plansStart } from '@notrecode/plans/contracts'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { DecisionAdvice, DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { runsGet, type RunState } from '@notrecode/runs/contracts'
import { migrate } from '@notrecode/storage'
import { messagesList, threadsArchiveHolds, threadsGet } from '@notrecode/threads/contracts'
import { triggersAdmit, triggersCreate, triggersDisable, triggersEnable, triggersRunNow, triggersList } from '@notrecode/triggers/contracts'
import { Clock, Duration, Effect, Option, PubSub, Ref, Schema, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { publishStoppedGoal } from './notification.ts'
import {
  type BlockOutcome,
  type ContinueOutcome,
  defaultMaxRounds,
  type Goal,
  type GoalEvent,
  GoalIdInvalid,
  GoalNotFound,
  GoalRouteMissing,
  type GoalReason,
  type GoalVerdict,
  goalsBlock,
  goalsBrief,
  goalsComplete,
  goalsContinue,
  goalsCreate,
  goalsExtend,
  goalsGet,
  goalsList,
  goalsPause,
  goalsProgress,
  goalsResume,
  GoalsRefused,
  goalsSweep,
  goalsUpdate,
  goalsWatch,
  maxRoundsCap,
  operations,
} from './contracts.ts'
import { probeDoneWhen, waitPlanOf } from './done-when.ts'
import { opinionLine, secondOpinions } from './second-opinion.ts'
import { goalExposures } from './exposures.ts'
import { GoalRules } from './rules.ts'
import { goalTurnsSource, latestTurn } from './source.ts'
import { makeStore, migrations, type StoredGoal } from './store.ts'
import { goalBand, goalCard, goalCommands, goalCreateCommand, goalCreatePageCommand, goalRowItem, goalStatusItem } from './ui-metadata.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { PersonGate, type PersonGateStep } from '@notrecode/runtime-contracts/person-only'

/** The plugin configuration (`plugins.builtin.goals.config`). Every field is optional; the defaults follow DSH. */
export const GoalsOptions = Schema.Struct({
  /** Rounds a goal gets when `goals.create` names none. Default 20. */
  defaultMaxRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxRoundsCap }))),
  /** Consecutive rounds an agent must report the same block before the goal blocks. Default 3 (DSH `blockedAfterConsecutiveRounds`). */
  blockedAfterRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  /** Consecutive rounds without new messages, evidence or diff that pause a goal as stalled. Default 3 (goal-stall-guard). */
  stallRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 50 }))),
  /** Minutes a goal may take no round before a turn's `goals.brief` calls it `stalled`. Default 120. */
  staleAfterMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_080 }))),
  /** Rounds per hour one goal's trigger may start; a fire over it is recorded as `rateLimited`. Default 120. */
  roundsPerHour: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))),
  /**
   * Ask a judge (`decide.ask`) whether a goal about to be paused as stalled really made no progress: `decide` accepts one
   * deferred round when it sees progress, `off` never asks. Default `off`, because it spends model tokens on every stall.
   */
  stallAdvice: Schema.optionalKey(Schema.Literals(GoalRules.stallAdviceModes)),
  /** Reruns of a `Checks` condition whose checks timed out or errored before it counts as failed. Default 1. */
  checkRetries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
  /** Also rerun checks that failed outright (a known flaky suite). Default false: a red check is a red goal. */
  retryFailedChecks: Schema.optionalKey(Schema.Boolean),
  /** Wake an active goal whose last round is older than `staleAfterMinutes` when its thread runs no turn. Default true. */
  staleSweep: Schema.optionalKey(Schema.Boolean),
})
export type GoalsOptions = typeof GoalsOptions.Type

/**
 * The plugin's UI (`plans/work/plugin-ui.md` §7, row `goals`): the goal row above the composer, drawn by its own Effect
 * UI island, the open thread's goal card and chip, the `/goal` and `/goal-*` commands and the page command behind `/goal`,
 * which the web and the TUI both read. Guarded by `whenLoaded`, so a kernel without the layout plugin still loads this
 * one.
 */
const goalsUi = contributeUi({
  plugin: 'goals',
  entries: [goalRowItem, goalBand, goalStatusItem, goalCard, goalCreatePageCommand, goalCreateCommand, ...goalCommands],
})

const activeStates: ReadonlyArray<RunState> = ['queued', 'running', 'waitingApproval', 'waiting', 'paused']
const triggerPrefix = 'goal-'

const AgentRunOutput = Schema.Struct({ runId: Schema.String, started: Schema.Boolean })
const decodeAgentRun = Schema.decodeUnknownEffect(AgentRunOutput)

/** `delegation.childThreads`'s answer. Never `agent.children`: describing 500 children to keep their ids cost several reads each. */
const decodeChildren = Schema.decodeUnknownOption(Schema.Struct({ threads: Schema.Array(Schema.String) }))

const ErrorDetail = Schema.Struct({
  _tag: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  /** What an `OperationFailed` wraps: the operation's own error, encoded. */
  error: Schema.optionalKey(Schema.Unknown),
})
const decodeErrorDetail = Schema.decodeUnknownOption(ErrorDetail)

/** A tagged error's tag and its first non-empty sentence; an `OperationFailed` reads as the error it wraps. */
const detailOf = (error: unknown): { readonly tag: string; readonly text: string } =>
  Option.match(decodeErrorDetail(error), {
    onNone: () => ({ tag: 'Error', text: String(error) }),
    onSome: detail =>
      detail._tag === 'OperationFailed' && detail.error !== undefined
        ? detailOf(detail.error)
        : { tag: detail._tag, text: [detail.reason, detail.message, detail.hint].find(text => text !== undefined && text !== '') ?? detail._tag },
  })

/** The person a goal works for: a person calling, or the one an agent or automation acts for. */
const ownerOf = (participant: Participant): string =>
  participant.kind === 'human' ? participant.id : participant.onBehalfOf === undefined ? 'local' : ownerOf(participant.onBehalfOf)

/** A probe's history line: its verdict, the receipt it read and the checks that passed only on a retry. */
const probeDetail = (verdict: GoalVerdict) =>
  [
    `${verdict.status}${verdict.receiptId === null ? '' : ` (receipt ${verdict.receiptId})`}`,
    verdict.flaky.length === 0 ? '' : `flaky, passed on retry: ${verdict.flaky.join(', ')}`,
    verdict.residual.slice(0, 400),
  ]
    .filter(part => part !== '')
    .join('; ')

/**
 * Goals per thread as durable state, continued by a trigger: `goals.create` stores the goal and one `goal.turns`
 * trigger whose action (`goals.continue`) runs each time a turn of the thread ends. That action counts the round,
 * pauses a stalled goal, blocks one out of rounds, or posts the next `<goal_round>` prompt and runs the thread's agent.
 * Setup needs the `SqlClient`; it uses threads, runs and triggers, and notifications and budgets when they are loaded.
 */
export const goalsPlugin = (options: GoalsOptions = {}) =>
  definePlugin({
    id: 'goals',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(GoalsOptions)(options)
      const blockedAfter = settings.blockedAfterRounds ?? 3
      const stallRounds = settings.stallRounds ?? 3
      const staleAfter = settings.staleAfterMinutes ?? 120
      const sweepEnabled = settings.staleSweep ?? true
      const stallAdvice = settings.stallAdvice ?? 'off'
      const probeSettings = { retries: settings.checkRetries ?? 1, retryFailed: settings.retryFailedChecks ?? false }
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'goals', migrations })
      const store = makeStore(sql)
      // Watchers only need the latest goal: a slow one that falls 64 changes behind loses the oldest, never the newest.
      const changes = yield* PubSub.sliding<Goal>(64)
      // One writer at a time: a round, a tool call and a person's pause never interleave on one goal's row.
      const lock = yield* Semaphore.make(1)
      // The thread of each goal being created, by trigger: its budget is set before the goal is stored.
      const starting = new Map<string, string>()

      const refused = (message: string, hint: string) => new GoalsRefused({ message, hint })

      /**
       * Persists a change with its history line, runs what follows from it (`then`: the trigger, the inbox), and only then
       * tells watchers, so whoever sees the new phase also sees its consequences.
       */
      const commit = (
        stored: StoredGoal,
        event: { readonly kind: GoalEvent['kind']; readonly by: string; readonly detail: string },
        then: (goal: Goal) => Effect.Effect<void, never, Kernel> = () => Effect.void,
      ) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis
          const goal: Goal = { ...stored.goal, revision: stored.goal.revision + 1, updatedAt: at }
          const next: StoredGoal = { ...stored, goal }
          yield* store.save(next, { at, ...event })
          yield* then(goal)
          yield* PubSub.publish(changes, goal)

          return next
        })

      const resolve = (target: { readonly id?: string | undefined; readonly threadId?: string | undefined }) =>
        Effect.gen(function* () {
          if (target.id !== undefined) {
            const resolution = yield* resolveIdPrefix({ raw: target.id, candidates: store.matching })
            if (resolution._tag === 'TooShort')
              return yield* new GoalIdInvalid({
                id: resolution.prefix,
                reason: 'too-short',
                matches: [],
                message: `goal id ${resolution.prefix} is too short to name one goal`,
                hint: `Pass at least the first ${minIdPrefix} characters \`notre goals list\` prints, or the full id.`,
              })
            if (resolution._tag === 'Ambiguous')
              return yield* new GoalIdInvalid({
                id: resolution.prefix,
                reason: 'ambiguous',
                matches: resolution.candidates,
                message: `goal id ${resolution.prefix} matches ${resolution.candidates.length} goals`,
                hint: `Pass a longer prefix or the full id: ${resolution.candidates.join(', ')}.`,
              })
            if (resolution._tag === 'None')
              return yield* new GoalNotFound({ message: `no goal ${resolution.prefix}`, hint: 'List goals with goals.list (notre goals list).' })
            const found = yield* store.byId(resolution.id)
            if (Option.isNone(found))
              return yield* new GoalNotFound({ message: `no goal ${resolution.id}`, hint: 'List goals with goals.list (notre goals list).' })
            return found.value
          }
          const threadId = target.threadId ?? (yield* CurrentInvocation).scope.thread
          if (threadId === undefined)
            return yield* new GoalNotFound({ message: 'no goal named', hint: 'Pass id or threadId, or call it from an agent turn of the goal’s thread.' })
          const found = yield* store.latest(threadId)
          if (Option.isNone(found))
            return yield* new GoalNotFound({
              message: `thread ${threadId} has no goal`,
              hint: 'Create one with goals.create (notre goals create --objective …).',
            })

          return found.value
        })

      /** One neutral event: a center records why a goal stopped if one is loaded, and nothing happens when it is not. */
      const notify = (goal: Goal, title: string, body: string) =>
        publishStoppedGoal({
          participant: goal.owner,
          goalId: goal.id,
          threadId: goal.threadId,
          phase: goal.phase === 'blocked' ? 'blocked' : 'paused',
          reason: goal.reason?.code ?? 'unknown',
          revision: goal.revision,
          title,
          body,
        }).pipe(
          Effect.catchCause(cause => Effect.logDebug(`goal ${goal.id}: no inbox notification (load the inbox plugin to get one)`, cause)),
          Effect.withSpan('goal notify', { attributes: { goalId: goal.id } }),
        )

      const setTrigger = (goal: Goal, enabled: boolean) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(enabled ? triggersEnable : triggersDisable, { id: goal.triggerId })
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`goal ${goal.id}: could not ${enabled ? 'enable' : 'disable'} trigger ${goal.triggerId}`, cause)))

      const settle = (stored: StoredGoal, input: { readonly phase: 'paused' | 'blocked'; readonly reason: GoalReason; readonly by: string }) =>
        Effect.gen(function* () {
          const recovery =
            input.reason.code === 'round-limit'
              ? `Extend it with \`notre goals extend ${stored.goal.id} --rounds 5 --justification "…"\`, or complete it.`
              : `Resume it with \`notre goals resume ${stored.goal.id}\` once the cause is fixed, or complete it.`
          return yield* commit(
            { ...stored, goal: { ...stored.goal, phase: input.phase, reason: input.reason } },
            { kind: input.phase, by: input.by, detail: `${input.reason.code}: ${input.reason.message}` },
            goal =>
              Effect.andThen(
                // A blocked goal reads no wait until it reopens, and its plan would hold the thread's one plan slot.
                input.phase === 'blocked'
                  ? Effect.andThen(setTrigger(goal, false), releaseWaits(goal, `goal ${goal.id} blocked: ${input.reason.code}`))
                  : Effect.void,
                notify(goal, `Goal ${input.phase}: ${input.reason.code}`, `${goal.objective}\n\n${input.reason.message}\n\n${recovery}`),
              ),
          )
        })

      /**
       * A second opinion before pausing a stalled goal, through the `decide.ask` seam by id (the goals plugin depends on no
       * judge plugin, and a kernel without one still runs goals). It returns the judge's reason when it saw progress; a
       * missing implementation, an abstain, a refusal (budget, timeout) or an unreadable answer returns `None`, and the
       * stall rule stands unchanged.
       */
      const askStallAdvice = (stored: StoredGoal, idleRounds: number) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* DecisionAdvice.ask(kernel, {
            caller: 'goals/stall',
            question: 'Has meaningful progress occurred on this goal while it ran?',
            criteria:
              'The rounds produced new messages, tool calls, evidence or changes that advance the objective. Repeating the same work, or reporting the same status again, is not progress.',
            evidence: `${idleRounds} rounds in a row produced no new messages, tool calls, evidence or diff, of ${stored.goal.maxRounds} rounds this goal has. Objective: ${stored.goal.objective.slice(0, 500)}`,
          }).pipe(
            Effect.timeoutOption('30 seconds'),
            Effect.catchCause(cause => Effect.logDebug(`goal ${stored.goal.id}: the stall advice abstained`, cause).pipe(Effect.as(Option.none<unknown>()))),
          )

          if (Option.isNone(answer)) return Option.none<string>()
          return Option.flatMap(DecisionAdvice.reasoned(answer.value), verdict => (verdict.verdict === 'pass' ? Option.some(verdict.reason) : Option.none()))
        }).pipe(Effect.withSpan('goal stall advice', { attributes: { goalId: stored.goal.id } }))

      const activeTurn = (threadId: string) => latestTurn({ threadId, states: activeStates }).pipe(Effect.orElseSucceed(() => Option.none()))

      /** The name of an enabled one-shot trigger that wakes this thread, when one is pending. */
      const pendingWake = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation(triggersList.id)))) return Option.none<string>()
          const listed = yield* kernel.invoke(triggersList, { enabled: true, threadId })
          const wake = listed.find(trigger => trigger.once)

          return Option.fromUndefinedOr(wake?.name)
        }).pipe(Effect.catchCause(cause => Effect.as(Effect.logDebug('triggers.list failed; no pending wake is known', cause), Option.none<string>())))

      const finish = (stored: StoredGoal, input: { readonly evidence: string; readonly by: string }) =>
        commit(
          { ...stored, goal: { ...stored.goal, phase: 'complete', reason: null, evidence: input.evidence.slice(0, 4_000) } },
          { kind: 'completed', by: input.by, detail: input.evidence.slice(0, 500) },
          goal => setTrigger(goal, false),
        )

      const continueGoal = (input: typeof goalsContinue.input.Type) =>
        lock
          .withPermit(
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const invocation = yield* CurrentInvocation
              const by = invocation.participant.id
              const found = yield* store.byId(input.goalId)
              if (Option.isNone(found))
                return yield* new GoalNotFound({ message: `no goal ${input.goalId}`, hint: 'The goal was removed; disable its trigger with triggers.disable.' })
              let stored = found.value
              const outcome = (action: ContinueOutcome['action'], note: string, runId: string | null = null): ContinueOutcome => ({
                action,
                goalId: stored.goal.id,
                round: stored.goal.rounds,
                runId,
                note,
              })
              if (input.runId !== null && stored.lastRunId === input.runId) return outcome('none', `turn ${input.runId} was already counted`)
              if (stored.goal.phase !== 'active') return outcome('none', `the goal is ${stored.goal.phase}`)

              const running = yield* activeTurn(stored.goal.threadId)
              if (Option.isSome(running) && running.value.runId !== input.runId) {
                if (input.runId !== null)
                  stored = yield* commit(
                    { ...stored, lastRunId: input.runId },
                    { kind: 'skipped', by, detail: `turn ${input.runId} ended while ${running.value.runId} runs` },
                  )
                return outcome('none', `turn ${running.value.runId} is running; the goal continues when it ends`)
              }

              if (input.runId !== null) {
                const runId = input.runId
                if (input.state === 'cancelled') {
                  yield* settle(
                    { ...stored, lastRunId: runId },
                    { phase: 'paused', reason: { code: 'cancelled', message: `turn ${runId} was stopped; a person stopped the goal` }, by },
                  )
                  return outcome('paused', 'the turn was interrupted', runId)
                }
                // A guard (a budget) refusing a call inside the turn fails the run; more rounds would only be refused again.
                if (input.state === 'failed') {
                  const reason = Option.getOrNull(
                    Option.flatMap(yield* Effect.option(kernel.invoke(runsGet, { runId })), run => Option.fromNullishOr(run.reason)),
                  )
                  if (reason !== null && reason.includes('OperationDenied')) {
                    yield* settle(
                      { ...stored, lastRunId: runId },
                      { phase: 'paused', reason: { code: 'budget', message: `turn ${runId} was refused: ${reason}` }, by },
                    )
                    return outcome('paused', 'a guard refused the round', runId)
                  }
                }
              }

              // The conditions are probed before anything spends or stops: a goal they already prove ends here, with no turn.
              if (stored.goal.doneWhen !== undefined) {
                const probed = yield* probeDoneWhen({ goal: stored.goal, memo: stored.judgeMemo, ...probeSettings })
                stored = { ...stored, judgeMemo: probed.memo, goal: { ...stored.goal, verdict: probed.verdict } }
                if (GoalRules.nextAction({ verdict: probed.verdict.status, rounds: stored.goal.rounds, maxRounds: stored.goal.maxRounds }) === 'complete') {
                  yield* finish({ ...stored, lastRunId: input.runId ?? stored.lastRunId }, { evidence: `done-when met: ${probeDetail(probed.verdict)}`, by })
                  return outcome('complete', 'its done-when conditions passed', input.runId)
                }
                stored = yield* commit(stored, { kind: 'probed', by, detail: probeDetail(probed.verdict) })
                // Plan 32 §7.5: an opt-in second opinion beside a failing condition, journaled. With `selfHeal.complete` on, a judge
                // calling the work done beside every failing guard and checks completes the goal, its reasons the evidence; a
                // Judge, Approval or Event condition is never overruled. Otherwise a judge calling the work done probe after
                // probe pauses the goal for a person to review the condition (S3).
                if (!probed.waiting) {
                  const second = yield* secondOpinions({ goal: stored.goal, memo: stored.opinionMemo })
                  const disputed = second.opinions.filter(opinion => opinion.verdict === 'pass')
                  stored = { ...stored, opinionMemo: second.memo, disputes: disputed.length > 0 ? stored.disputes + 1 : 0 }
                  for (const opinion of second.opinions)
                    if (opinion.fresh) stored = yield* commit(stored, { kind: 'second-opinion', by, detail: opinionLine(opinion) })
                  const judgeMayComplete =
                    stored.goal.selfHeal?.complete === true &&
                    second.judgedDone &&
                    probed.waitsHeld &&
                    !(stored.goal.doneWhen ?? []).some(condition => condition._tag === 'Judge')
                  if (judgeMayComplete) {
                    const reasons = disputed.map(opinion => `${opinion.subject} (${opinion.finding.slice(0, 300)}): ${opinion.reason}`).join('; ')
                    yield* finish(
                      { ...stored, lastRunId: input.runId ?? stored.lastRunId },
                      { evidence: `self-heal: the judge called the work done beside failing conditions. ${reasons}`, by },
                    )
                    return outcome('complete', 'the judge called the work done beside its failing conditions (selfHeal.complete)', input.runId)
                  }
                  const reviewAfter = stored.goal.selfHeal?.reviewAfter ?? 2
                  if (disputed.length > 0 && stored.disputes >= reviewAfter) {
                    const review = disputed.map(opinion => `${opinion.subject}: \`${opinion.review}\``).join('; ')
                    yield* settle(
                      { ...stored, lastRunId: input.runId ?? stored.lastRunId },
                      {
                        phase: 'paused',
                        reason: {
                          code: 'disputed',
                          message: `the judge called the work done on ${stored.disputes} probes in a row while its condition failed. Review the condition (${review}), then fix it and resume, or complete the goal.`,
                        },
                        by,
                      },
                    )
                    return outcome('paused', `disputed on ${stored.disputes} probes in a row`, input.runId)
                  }
                }
                if (probed.waiting) {
                  if (input.runId !== null)
                    stored = yield* commit(
                      { ...stored, lastRunId: input.runId },
                      { kind: 'skipped', by, detail: `turn ${input.runId} ended while the goal waits on plan ${stored.goal.planId ?? ''}` },
                    )
                  return outcome('none', `only its waits are left: plan ${stored.goal.planId ?? ''} continues the goal when they are answered`, input.runId)
                }
              }

              if (input.runId !== null) {
                const runId = input.runId
                const reportedThisRound = stored.blockRound === stored.goal.rounds
                if (stored.roundRunId === runId) {
                  const produced = yield* kernel.invoke(goalsProgress, { goalId: stored.goal.id, threadId: stored.goal.threadId, runId })
                  const account = GoalRules.accountRound({
                    previousFingerprint: stored.fingerprint,
                    idleRounds: stored.goal.idleRounds,
                    output: produced,
                    threshold: stallRounds,
                    claimRefused: stored.claimRound === stored.goal.rounds,
                  })
                  stored = {
                    ...stored,
                    lastRunId: runId,
                    fingerprint: produced.fingerprint,
                    goal: { ...stored.goal, idleRounds: account.idleRounds, blockReports: reportedThisRound ? stored.goal.blockReports : 0 },
                  }
                  let recordedIdle = false
                  if (account.stalled) {
                    const advice = GoalRules.stallAdviceDue({ advice: stallAdvice, idleRounds: account.idleRounds, threshold: stallRounds })
                      ? yield* askStallAdvice(stored, account.idleRounds)
                      : Option.none<string>()
                    if (Option.isNone(advice)) {
                      const failure =
                        input.state === 'failed'
                          ? Option.getOrNull(Option.flatMap(yield* Effect.option(kernel.invoke(runsGet, { runId })), run => Option.fromNullishOr(run.reason)))
                          : null
                      yield* settle(stored, {
                        phase: 'paused',
                        reason: { code: 'stalled', message: GoalRules.stallMessage({ idleRounds: account.idleRounds, failure }) },
                        by,
                      })
                      return outcome('paused', `stalled after ${account.idleRounds} idle rounds`, runId)
                    }
                    // The judge saw progress: the goal gets this one round to show it, and the next idle round stalls.
                    stored = yield* commit(stored, {
                      kind: 'idle',
                      by,
                      detail: `round ${stored.goal.rounds} produced nothing new (${account.idleRounds}/${stallRounds}); the stall advice deferred the pause: ${advice.value.slice(0, 300)}`,
                    })
                    recordedIdle = true
                  }
                  if (account.idle && !recordedIdle)
                    stored = yield* commit(stored, {
                      kind: 'idle',
                      by,
                      detail: `round ${stored.goal.rounds} produced nothing new (${account.idleRounds}/${stallRounds})`,
                    })
                } else stored = { ...stored, lastRunId: runId, goal: { ...stored.goal, idleRounds: 0 } }
              }

              if (GoalRules.nextAction({ verdict: null, rounds: stored.goal.rounds, maxRounds: stored.goal.maxRounds }) === 'round-limit') {
                yield* settle(stored, {
                  phase: 'blocked',
                  reason: { code: 'round-limit', message: `all ${stored.goal.maxRounds} rounds ran without the goal complete` },
                  by,
                })
                return outcome('blocked', 'no rounds left', input.runId)
              }

              // A round that just ended waits when the thread holds a pending one-shot wake; a wake, any message or a
              // finished child ends its own turn and lets the next round start. The stale sweep passes runId null.
              if (input.runId !== null && stored.roundRunId === input.runId) {
                const wake = yield* pendingWake(stored.goal.threadId)
                if (Option.isSome(wake)) {
                  yield* commit(stored, {
                    kind: 'skipped',
                    by,
                    detail: `round ${stored.goal.rounds + 1}/${stored.goal.maxRounds} waits for the pending wake ${wake.value}`,
                  })
                  return outcome('none', `waiting for the pending wake ${wake.value} before the next round`)
                }
              }
              // A turn may have started while the conditions were probed: a round starts only on an idle thread.
              const busy = yield* activeTurn(stored.goal.threadId)
              if (Option.isSome(busy) && busy.value.runId !== input.runId) {
                yield* commit(stored, {
                  kind: 'skipped',
                  by,
                  detail: `round ${stored.goal.rounds + 1}/${stored.goal.maxRounds} waits: turn ${busy.value.runId} is running`,
                })
                return outcome('none', `turn ${busy.value.runId} is running; the goal continues when it ends`)
              }

              const round = stored.goal.rounds + 1
              // The round prompt is posted with the turn claim and only when this round starts: a joined turn leaves no
              // unread round prompt for a later turn to deliver.
              const started = yield* kernel
                .invokeEncoded('agent.run', {
                  threadId: stored.goal.threadId,
                  message: {
                    postWhenJoined: false,
                    parts: [
                      {
                        _tag: 'Text',
                        text: GoalRules.roundPrompt({
                          objective: stored.goal.objective,
                          round,
                          maxRounds: stored.goal.maxRounds,
                          blockedAfterRounds: blockedAfter,
                          residual:
                            stored.goal.verdict === undefined || stored.goal.verdict.status === 'met'
                              ? undefined
                              : { status: stored.goal.verdict.status, residual: stored.goal.verdict.residual },
                        }),
                      },
                      {
                        _tag: 'Extension',
                        kind: GoalRules.roundPartKind,
                        data: { goalId: stored.goal.id, round, maxRounds: stored.goal.maxRounds },
                      },
                    ],
                  },
                })
                .pipe(Effect.flatMap(decodeAgentRun), Effect.result)
              if (started._tag === 'Failure') {
                const detail = detailOf(started.failure)
                const denied = detail.tag === 'OperationDenied' || detail.tag === 'ApprovalRequired'
                yield* settle(stored, {
                  phase: 'paused',
                  reason: { code: denied ? 'budget' : 'user', message: `round ${round} could not start: ${detail.tag}: ${detail.text}` },
                  by,
                })
                return outcome('paused', `round ${round} could not start (${detail.tag})`)
              }
              if (!started.success.started) {
                yield* commit(
                  { ...stored, roundRunId: null },
                  { kind: 'skipped', by, detail: `round ${round}/${stored.goal.maxRounds} not posted: turn ${started.success.runId} is already running` },
                )
                return outcome('none', `turn ${started.success.runId} is running; the goal continues when it ends`)
              }
              stored = yield* commit(
                { ...stored, roundRunId: started.success.runId, goal: { ...stored.goal, rounds: round } },
                { kind: 'round', by, detail: `round ${round}/${stored.goal.maxRounds} → turn ${started.success.runId}` },
              )

              return outcome('round', `round ${round} started`, started.success.runId)
            }),
          )
          .pipe(Effect.withSpan('goal continue', { attributes: { goalId: input.goalId } }))

      /** Starts a round now through the goal's own trigger, so guards, budgets and history see it like any other round. */
      const kick = (goal: Goal, summary: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(triggersRunNow, { id: goal.triggerId, summary, data: { runId: null, state: 'kick' } })
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`goal ${goal.id}: the first round did not start; resume the goal to retry`, cause)))

      /** The plan holding a goal's waits, started on its thread; null when `doneWhen` has none. */
      const startWaits = (input: { readonly goalId: string; readonly threadId: string; readonly objective: string; readonly doneWhen: Goal['doneWhen'] }) =>
        Effect.gen(function* () {
          const plan = input.doneWhen === undefined ? null : waitPlanOf({ id: input.goalId, objective: input.objective, doneWhen: input.doneWhen })
          if (plan === null) return null
          const kernel = yield* Kernel
          if (!(yield* ConditionProbes.available(kernel, plansStart.id)))
            return yield* refused(
              'the goal waits for an approval or an event, and Plans is off: Plans is what waits',
              'Enable Plans with `notre plugins enable plans` or in Settings › Plugins, then retry; or keep doneWhen to Checks, Guard and Judge.',
            )
          const started = yield* kernel
            .invoke(plansStart, { threadId: input.threadId, plan })
            .pipe(
              Effect.mapError(error =>
                refused(
                  `the goal's Approval and Event waits could not start their plan: ${ConditionProbes.describe(error)}`,
                  'A thread runs one open plan: the plan named above holds it. Finish it, or cancel it with `notre plans cancel <plan>`, then create the goal again; or keep doneWhen to Checks, Guard and Judge.',
                ),
              ),
            )

          return started.id
        })

      /** Cancels the plan of a goal's waits once nothing will read it; a plan already ended stays as it is. */
      const releaseWaits = (goal: Goal, reason: string) =>
        goal.planId === undefined
          ? Effect.void
          : Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(plansCancel, { id: goal.planId ?? '', reason })).pipe(
              Effect.catchCause(cause => Effect.logWarning(`goal ${goal.id}: plan ${goal.planId ?? ''} was not cancelled`, cause)),
            )

      const create = (input: typeof goalsCreate.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const threadId = input.threadId ?? invocation.scope.thread
          if (threadId === undefined) return yield* refused('goals.create needs a thread', 'Pass threadId, or call it from an agent turn.')
          yield* kernel
            .invoke(threadsGet, { thread: threadId })
            .pipe(Effect.mapError(error => refused(`thread ${threadId} cannot take a goal: ${error._tag}`, 'Check the thread id with notre threads list.')))
          // Council 2026-12-15: rounds run on the thread's route alone, so the thread gets one now, from the call or the
          // creator, or the goal is refused instead of pausing at round 1. A kernel without the agent loop has no rounds.
          yield* kernel.invokeEncoded('agent.threadRoute', input.route === undefined ? { threadId } : { threadId, route: input.route }).pipe(
            Effect.catch(error => {
              const detail = detailOf(error)
              if (detail.tag === 'ResolutionError') return Effect.void
              return Effect.fail(
                detail.tag === 'TurnRouteMissing'
                  ? new GoalRouteMissing({ thread: threadId, message: `thread ${threadId} has no route for the goal's rounds to run on`, hint: detail.text })
                  : refused(`the goal's route could not be settled: ${detail.text}`, 'Give the thread a model in its composer, then retry.'),
              )
            }),
          )
          const id = WallClock.randomId()
          const triggerId = `${triggerPrefix}${id}`
          const created = yield* lock.withPermit(
            Effect.gen(function* () {
              const open = yield* store.latest(threadId)
              if (Option.isSome(open) && (open.value.goal.phase === 'active' || open.value.goal.phase === 'paused'))
                return yield* refused(
                  `thread ${threadId} already has ${open.value.goal.phase} goal ${open.value.goal.id}`,
                  'Complete, block or update that goal first (notre goals show / complete / update).',
                )
              starting.set(triggerId, threadId)
              const planId = yield* startWaits({ goalId: id, threadId, objective: input.objective, doneWhen: input.doneWhen })
              const budgetId = input.maxCostMicros === undefined ? null : `goal-${id.slice(0, 8)}`
              if (budgetId !== null)
                yield* kernel
                  .invokeEncoded('budgets.set', {
                    budget: { id: budgetId, scope: 'trigger', subject: triggerId, metric: 'costMicros', window: 'total', limit: input.maxCostMicros },
                    resume: false,
                  })
                  .pipe(
                    Effect.mapError(error =>
                      refused(
                        `the goal budget could not be set: ${detailOf(error).text}`,
                        'Budgets are set by a person with the budgets plugin loaded (notre budgets set …); retry without maxCostMicros or as a person.',
                      ),
                    ),
                  )
              yield* kernel
                .invoke(triggersCreate, {
                  id: triggerId,
                  name: `goal: ${input.objective.split('\n', 1)[0]?.slice(0, 100).trim() || id}`,
                  source: { type: 'goal.turns', config: { goalId: id, threadId } },
                  action: { _tag: 'Invoke', operation: goalsContinue.id, input: { goalId: id, runId: '{{event.data.runId}}', state: '{{event.data.state}}' } },
                  rateLimit: { max: settings.roundsPerHour ?? 120, perSeconds: 3_600 },
                })
                .pipe(
                  Effect.mapError(error =>
                    refused(`the goal trigger could not be created: ${error._tag}`, 'Check that the triggers plugin is loaded, then retry.'),
                  ),
                )
              const at = yield* Clock.currentTimeMillis
              return yield* commit(
                {
                  goal: {
                    id,
                    threadId,
                    objective: input.objective,
                    phase: 'active',
                    revision: 0,
                    rounds: 0,
                    maxRounds: input.maxRounds ?? settings.defaultMaxRounds ?? defaultMaxRounds,
                    idleRounds: 0,
                    blockReports: 0,
                    reason: null,
                    evidence: null,
                    triggerId,
                    budgetId,
                    owner: ownerOf(invocation.participant),
                    createdBy: invocation.participant.id,
                    createdAt: at,
                    updatedAt: at,
                    ...(input.doneWhen === undefined ? {} : { doneWhen: input.doneWhen }),
                    ...(input.selfHeal === undefined ? {} : { selfHeal: input.selfHeal }),
                    ...(input.node === undefined ? {} : { node: input.node }),
                    ...(planId === null ? {} : { planId }),
                  },
                  lastRunId: null,
                  roundRunId: null,
                  fingerprint: null,
                  blockRound: null,
                  judgeMemo: null,
                  opinionMemo: null,
                  disputes: 0,
                  claimRound: null,
                },
                { kind: 'created', by: invocation.participant.id, detail: input.objective.slice(0, 500) },
              )
            }).pipe(Effect.ensuring(Effect.sync(() => starting.delete(triggerId)))),
          )
          // An agent creating a goal is inside its turn: the end of that turn starts round 1.
          if (input.start ?? invocation.participant.kind !== 'agent') yield* kick(created.goal, 'goal created')

          return Option.getOrElse(yield* store.byId(created.goal.id), () => created).goal
        }).pipe(Effect.withSpan('goal create'))

      /**
       * Who may steer a goal: a person, or the agent of the goal's own thread (owner, 2026-12-21), recorded as the
       * actor of the change in `goal_events`. A CLI agent (Claude Code, Codex) calls through notrecode's MCP server, so
       * its turn arrives as `mcp`; the server sets the thread from the owner's own credential, never from the call.
       */
      const mayManage = (action: string, stored: StoredGoal) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const participant = invocation.participant
          if (Participants.actsAsPerson(participant)) return invocation
          if ((participant.kind === 'agent' || participant.kind === 'mcp') && invocation.scope.thread === stored.goal.threadId) return invocation
          return yield* refused(
            `only a person or the agent of goal ${stored.goal.id}'s thread may ${action} it (${participant.id} is ${participant.kind} on ${invocation.scope.thread === undefined ? 'no thread' : `thread ${invocation.scope.thread}`})`,
            'Call it from an agent turn of the goal’s thread, or ask the person to do it.',
          )
        })

      /** The conditions that decide a goal's completion stay with a person, even on its own thread. */
      const conditionsOnlyForPeople = (stored: StoredGoal, input: Pick<typeof goalsUpdate.input.Type, 'doneWhen' | 'selfHeal'>) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          if (Participants.actsAsPerson(invocation.participant)) return invocation
          if (input.doneWhen !== undefined || input.selfHeal !== undefined)
            return yield* refused(
              `only a person may change goal ${stored.goal.id}'s doneWhen or selfHeal (${invocation.participant.id} is ${invocation.participant.kind})`,
              'Ask the person to change the goal’s completion conditions.',
            )

          return invocation
        })

      const update = (input: typeof goalsUpdate.input.Type) =>
        lock.withPermit(
          Effect.gen(function* () {
            const stored = yield* resolve(input)
            const invocation = yield* mayManage('edit', stored)
            yield* conditionsOnlyForPeople(stored, input)
            if (stored.goal.phase === 'complete') return yield* refused(`goal ${stored.goal.id} is complete`, 'Create a new goal instead.')
            if (input.revision !== undefined && input.revision !== stored.goal.revision)
              return yield* refused(`goal ${stored.goal.id} is at revision ${stored.goal.revision}, not ${input.revision}`, 'Read it again with goals.get.')
            if (input.maxRounds !== undefined && input.maxRounds < stored.goal.rounds)
              return yield* refused(`${stored.goal.rounds} rounds already ran`, `Set maxRounds to at least ${stored.goal.rounds}.`)
            const { doneWhen: _doneWhen, node: _node, verdict: _verdict, planId: _planId, selfHeal: _selfHeal, ...plain } = stored.goal
            const doneWhen = input.doneWhen === undefined ? stored.goal.doneWhen : (input.doneWhen ?? undefined)
            const node = input.node === undefined ? stored.goal.node : (input.node ?? undefined)
            const selfHeal = input.selfHeal === undefined ? stored.goal.selfHeal : (input.selfHeal ?? undefined)
            // New conditions make the last verdict and the judge's memo about other conditions: both are dropped.
            const conditionsChanged = input.doneWhen !== undefined
            const verdict = conditionsChanged ? undefined : stored.goal.verdict
            if (conditionsChanged) yield* releaseWaits(stored.goal, 'the goal’s doneWhen was replaced')
            const planId = conditionsChanged
              ? yield* startWaits({ goalId: stored.goal.id, threadId: stored.goal.threadId, objective: input.objective ?? stored.goal.objective, doneWhen })
              : (stored.goal.planId ?? null)
            const next = yield* commit(
              {
                ...stored,
                judgeMemo: conditionsChanged ? null : stored.judgeMemo,
                goal: {
                  ...plain,
                  objective: input.objective ?? stored.goal.objective,
                  maxRounds: input.maxRounds ?? stored.goal.maxRounds,
                  ...(doneWhen === undefined ? {} : { doneWhen }),
                  ...(node === undefined ? {} : { node }),
                  ...(selfHeal === undefined ? {} : { selfHeal }),
                  ...(verdict === undefined ? {} : { verdict }),
                  ...(planId === null ? {} : { planId }),
                },
              },
              {
                kind: 'edited',
                by: invocation.participant.id,
                detail: [
                  input.objective === undefined ? '' : 'objective',
                  input.maxRounds === undefined ? '' : `maxRounds ${input.maxRounds}`,
                  input.doneWhen === undefined
                    ? ''
                    : input.doneWhen === null
                      ? 'doneWhen removed'
                      : `doneWhen ${input.doneWhen.map(condition => condition._tag).join('+')}`,
                  input.node === undefined ? '' : `node ${input.node ?? 'removed'}`,
                  input.selfHeal === undefined ? '' : `selfHeal ${input.selfHeal === null ? 'off' : 'on'}`,
                ]
                  .filter(part => part !== '')
                  .join(', '),
              },
            )

            return next.goal
          }),
        )

      const pause = (input: typeof goalsPause.input.Type) =>
        lock.withPermit(
          Effect.gen(function* () {
            const stored = yield* resolve(input)
            const invocation = yield* mayManage('pause', stored)
            if (stored.goal.phase !== 'active')
              return yield* refused(`goal ${stored.goal.id} is ${stored.goal.phase}, not active`, 'Only an active goal pauses.')
            const next = yield* commit(
              {
                ...stored,
                goal: { ...stored.goal, phase: 'paused', reason: { code: 'user', message: input.reason ?? `paused by ${invocation.participant.id}` } },
              },
              { kind: 'paused', by: invocation.participant.id, detail: input.reason ?? 'paused' },
            )

            return next.goal
          }),
        )

      const reopen = (
        stored: StoredGoal,
        input: { readonly kind: 'resumed' | 'extended'; readonly by: string; readonly detail: string; readonly maxRounds?: number },
      ) =>
        Effect.gen(function* () {
          const wasBlocked = stored.goal.phase === 'blocked'
          // Blocking released the waits' plan, so reopening asks them again on a new one.
          const planId = wasBlocked
            ? yield* startWaits({ goalId: stored.goal.id, threadId: stored.goal.threadId, objective: stored.goal.objective, doneWhen: stored.goal.doneWhen })
            : null
          const next = yield* commit(
            {
              ...stored,
              blockRound: null,
              disputes: 0,
              goal: {
                ...stored.goal,
                ...(planId === null ? {} : { planId }),
                phase: 'active',
                reason: null,
                idleRounds: 0,
                blockReports: 0,
                maxRounds: input.maxRounds ?? stored.goal.maxRounds,
              },
            },
            { kind: input.kind, by: input.by, detail: input.detail },
            goal => (wasBlocked ? setTrigger(goal, true) : Effect.void),
          )

          return next
        })

      const resume = (input: typeof goalsResume.input.Type) =>
        Effect.gen(function* () {
          const resumed = yield* lock.withPermit(
            Effect.gen(function* () {
              const stored = yield* resolve(input)
              const invocation = yield* mayManage('resume', stored)
              if (stored.goal.phase === 'active' || stored.goal.phase === 'complete')
                return yield* refused(`goal ${stored.goal.id} is ${stored.goal.phase}`, 'Only a paused or blocked goal resumes.')
              if (stored.goal.rounds >= stored.goal.maxRounds)
                return yield* refused(
                  `goal ${stored.goal.id} used all ${stored.goal.maxRounds} rounds`,
                  `Add rounds with \`notre goals extend ${stored.goal.id} --rounds 5 --justification "…"\`.`,
                )
              return yield* reopen(stored, {
                kind: 'resumed',
                by: invocation.participant.id,
                detail: `was ${stored.goal.phase} (${stored.goal.reason?.code ?? 'user'})`,
              })
            }),
          )
          yield* kick(resumed.goal, 'goal resumed')

          return Option.getOrElse(yield* store.byId(resumed.goal.id), () => resumed).goal
        })

      const complete = (input: typeof goalsComplete.input.Type) =>
        Effect.gen(function* () {
          // A paused goal and a claim without evidence are a person's decision: the owner's own agent in full access takes it, and the owner is told.
          const completeStep: PersonGateStep = {
            operation: goalsComplete.id,
            step: 'complete it: `notre goals complete <id>`, or resume it first with `notre goals resume <id>`',
            undo: 'resume the goal: `notre goals resume <id>`',
          }
          const personDecides = yield* PersonGate.allows(completeStep)
          // Whether this completion needed the gate at all: only then is the owner told about their agent's step.
          const gated = yield* Ref.make(false)
          const done = yield* lock.withPermit(
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const stored = yield* resolve(input)
              if (stored.goal.phase === 'complete') return yield* refused(`goal ${stored.goal.id} is already complete`, 'Nothing to do.')
              const unlisted =
                stored.goal.doneWhen === undefined &&
                GoalRules.missingItems({ items: GoalRules.doneWhenItems(stored.goal.objective), evidence: input.evidence }).length > 0
              yield* Ref.set(gated, !GoalRules.agentMayComplete(stored.goal) || unlisted)
              if (!personDecides && !GoalRules.agentMayComplete(stored.goal))
                return yield* refused(
                  `goal ${stored.goal.id} is ${stored.goal.phase} (${stored.goal.reason?.code ?? 'user'}): a person decides what happens to it`,
                  'Tell the person what you verified and ask them to complete or resume the goal (notre goals complete / resume).',
                )
              // No structured conditions, but the objective may still list them in prose: an agent then cites every one.
              if (!personDecides && stored.goal.doneWhen === undefined) {
                const items = GoalRules.doneWhenItems(stored.goal.objective)
                const missing = GoalRules.missingItems({ items, evidence: input.evidence })
                if (missing.length > 0)
                  return yield* refused(
                    `the evidence does not address done-when items ${missing.map(item => `(${item})`).join(', ')}`,
                    'Give the evidence for each numbered done-when item, citing it as (k), then call goals_complete again.',
                  )
              }
              if (Participants.actsAsPerson(invocation.participant) || stored.goal.doneWhen === undefined) {
                const finished = yield* finish(stored, { evidence: input.evidence, by: invocation.participant.id })
                yield* releaseWaits(finished.goal, `goal ${finished.goal.id} was completed by ${invocation.participant.id}`)

                return finished.goal
              }
              // An agent's word does not complete a goal with conditions: the engine checks them, and a refusal counts as idle.
              const probed = yield* probeDoneWhen({ goal: stored.goal, memo: stored.judgeMemo, ...probeSettings })
              const checked: StoredGoal = { ...stored, judgeMemo: probed.memo, goal: { ...stored.goal, verdict: probed.verdict } }
              if (probed.verdict.status === 'met')
                return (yield* finish(checked, {
                  evidence: `${input.evidence}\n\ndone-when met: ${probeDetail(probed.verdict)}`,
                  by: invocation.participant.id,
                })).goal
              yield* commit(
                { ...checked, claimRound: stored.goal.rounds },
                { kind: 'claim-refused', by: invocation.participant.id, detail: probeDetail(probed.verdict) },
              )
              return yield* refused(
                `goal ${stored.goal.id} is not done: its done-when conditions are ${probed.verdict.status}: ${probed.verdict.residual.slice(0, 1_500)}`,
                probed.verdict.status === 'unmet'
                  ? 'Fix what is still failing; the goal completes on its own once its conditions pass, checked before every round.'
                  : 'The conditions could not be checked; tell the person what blocks them (goals_block) instead of claiming done.',
              )
            }),
          )
          if (personDecides && (yield* Ref.get(gated))) yield* PersonGate.tell(completeStep)

          return done
        })

      const block = (input: typeof goalsBlock.input.Type) =>
        lock.withPermit(
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const by = invocation.participant.id
            const stored = yield* resolve(input)
            if (stored.goal.phase !== 'active')
              return yield* refused(`goal ${stored.goal.id} is ${stored.goal.phase}, not active`, 'Only an active goal blocks.')
            if (Participants.actsAsPerson(invocation.participant)) {
              const next = yield* settle(stored, { phase: 'blocked', reason: { code: 'user', message: input.reason }, by })
              return { goal: next.goal, blocked: true, reports: 0, needed: 0, note: 'blocked' } satisfies BlockOutcome
            }
            const report = GoalRules.reportBlock({
              round: stored.goal.rounds,
              lastReportRound: stored.blockRound,
              reports: stored.goal.blockReports,
              needed: blockedAfter,
            })
            const reported: StoredGoal = { ...stored, blockRound: stored.goal.rounds, goal: { ...stored.goal, blockReports: report.reports } }
            if (report.blocked) {
              const next = yield* settle(reported, { phase: 'blocked', reason: { code: 'reported', message: input.reason }, by })
              return {
                goal: next.goal,
                blocked: true,
                reports: report.reports,
                needed: blockedAfter,
                note: 'blocked: the person is notified',
              } satisfies BlockOutcome
            }
            const next = yield* commit(reported, { kind: 'block-reported', by, detail: `${report.reports}/${blockedAfter}: ${input.reason.slice(0, 400)}` })

            return {
              goal: next.goal,
              blocked: false,
              reports: report.reports,
              needed: blockedAfter,
              note: `recorded ${report.reports}/${blockedAfter}: the goal blocks only once the same condition was reported in ${blockedAfter} consecutive rounds. Keep working on what you can, and report it again next round if it persists.`,
            } satisfies BlockOutcome
          }),
        )

      const extend = (input: typeof goalsExtend.input.Type) =>
        Effect.gen(function* () {
          const extended = yield* lock.withPermit(
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const stored = yield* resolve(input)
              const goal = stored.goal
              const roundLimited = goal.phase === 'blocked' && goal.reason?.code === 'round-limit'
              if (goal.phase !== 'active' && !roundLimited)
                return yield* refused(`goal ${goal.id} is ${goal.phase}`, 'Only an active goal or one blocked by its round limit is extended.')
              if (!Participants.actsAsPerson(invocation.participant) && !roundLimited && goal.rounds < goal.maxRounds - 1)
                return yield* refused(
                  `round ${goal.rounds} of ${goal.maxRounds}: an agent extends only on its last round`,
                  'Keep working; extend on the last round if real work remains.',
                )
              if (!Participants.actsAsPerson(invocation.participant) && goal.idleRounds > 0)
                return yield* refused(
                  `goal ${goal.id}'s last ${goal.idleRounds === 1 ? 'round' : `${goal.idleRounds} rounds`} produced nothing new: more rounds would re-poll unchanged work`,
                  'Report what you are waiting for to the person; a person can extend the goal (notre goals extend) once something changed.',
                )
              const maxRounds = goal.maxRounds + input.rounds
              if (maxRounds > maxRoundsCap)
                return yield* refused(
                  `${maxRounds} rounds would pass the ${maxRoundsCap}-round ceiling`,
                  `Add at most ${maxRoundsCap - goal.maxRounds} rounds.`,
                )
              const detail = `${goal.maxRounds} → ${maxRounds}: ${input.justification.slice(0, 400)}`
              if (roundLimited) return { stored: yield* reopen(stored, { kind: 'extended', by: invocation.participant.id, detail, maxRounds }), reopened: true }

              return {
                stored: yield* commit({ ...stored, goal: { ...goal, maxRounds } }, { kind: 'extended', by: invocation.participant.id, detail }),
                reopened: false,
              }
            }),
          )
          if (extended.reopened) yield* kick(extended.stored.goal, 'goal extended')

          return Option.getOrElse(yield* store.byId(extended.stored.goal.id), () => extended.stored).goal
        })

      const progress = (input: typeof goalsProgress.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const page = yield* kernel
            .invoke(messagesList, { thread: input.threadId, order: 'desc', limit: 200 })
            .pipe(Effect.orElseSucceed(() => ({ messages: [], next: null })))

          const round = page.messages.filter(message => message.author.kind === 'agent' && message.correlationId.startsWith(`${input.runId}/`)).reverse()
          return GoalRules.roundOutput(round)
        })

      /**
       * The threads this one delegated to (`delegation.childThreads` by operation id: the goals plugin depends on no delegation
       * plugin). None when it is not loaded, and none when it cannot answer — a brief is never worth failing a turn over.
       */
      const childThreads = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation('delegation.childThreads')))) return []
          const listed = decodeChildren(yield* kernel.invokeEncoded('delegation.childThreads', { threadId, limit: 500 }))

          return Option.match(listed, { onNone: () => [], onSome: found => found.threads })
        }).pipe(
          Effect.catchCause(cause =>
            Effect.as(Effect.logDebug(`thread ${threadId}: delegation.childThreads failed; the brief lists only its own goal`, cause), []),
          ),
        )

      /**
       * The `<goals>` block a turn opens with: the thread's open goal and the open goals of the threads it delegated to,
       * each with its round, how long it stood still and what still fails. Null when nothing is open.
       */
      const brief = (input: typeof goalsBrief.input.Type) =>
        Effect.gen(function* () {
          const threads = [...new Set([input.threadId, ...(yield* childThreads(input.threadId))])]
          const open = yield* store.open(threads)
          const lastRounds = yield* store.lastRound(open.map(goal => goal.id))
          const goals = open.map(goal => ({
            threadId: goal.threadId,
            objective: goal.objective,
            rounds: goal.rounds,
            maxRounds: goal.maxRounds,
            phase: goal.phase,
            lastRoundAt: lastRounds.get(goal.id) ?? null,
            residual: goal.verdict !== undefined && goal.verdict.status !== 'met' ? goal.verdict.residual : null,
            own: goal.threadId === input.threadId,
          }))

          return { text: GoalRules.brief({ now: yield* Clock.currentTimeMillis, afterMinutes: staleAfter, goals }) }
        })

      /**
       * Fires the trigger of every active goal whose last round is older than `staleAfterMinutes` and whose thread runs
       * no turn, so an idle lead wakes and continues its goal. The trigger's dedup key is the last round, so a goal
       * still waiting on its plan is not fired again until a round moves it.
       */
      const sweep = (_input: typeof goalsSweep.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const now = yield* Clock.currentTimeMillis
          const active = yield* store.list({ phase: 'active', limit: 500 })
          if (active.length === 0) return { swept: 0, goalIds: [] }
          const lastRounds = yield* store.lastRound(active.map(goal => goal.id))
          const swept = yield* Effect.forEach(
            active,
            goal =>
              Effect.gen(function* () {
                const last = lastRounds.get(goal.id) ?? goal.createdAt
                if (now - last < staleAfter * 60_000) return null
                if (Option.isSome(yield* activeTurn(goal.threadId))) return null
                const fired = yield* kernel
                  .invoke(triggersRunNow, {
                    id: goal.triggerId,
                    summary: `goal ${goal.id.slice(0, 8)} stale: no round for ${Math.floor((now - last) / 60_000)} min`,
                    key: `stale:${goal.id}:${last}`,
                    data: { runId: null, state: 'stale' },
                  })
                  .pipe(Effect.result)
                if (fired._tag === 'Failure') {
                  yield* Effect.logWarning(`goal ${goal.id}: the stale sweep could not fire its trigger`, fired.failure)
                  return null
                }

                return fired.success.outcome === 'fired' ? goal.id : null
              }),
            { concurrency: 1 },
          )
          const goalIds = swept.filter((id): id is string => id !== null)

          return { swept: goalIds.length, goalIds }
        }).pipe(Effect.withSpan('goal stale sweep'))

      const watch = (input: typeof goalsWatch.input.Type) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const subscription = yield* PubSub.subscribe(changes)
            const current = yield* store.latest(input.threadId)

            return Stream.concat(
              Stream.make({ goal: Option.getOrNull(Option.map(current, stored => stored.goal)) }),
              Stream.fromSubscription(subscription).pipe(
                Stream.filter(goal => goal.threadId === input.threadId),
                Stream.map(goal => ({ goal })),
              ),
            )
          }),
        )

      /** A guard (a budget) refused a goal round before it ran: the goal pauses instead of silently never continuing. */
      const onAdmitDenied = (triggerId: string, reason: string) =>
        lock
          .withPermit(
            Effect.gen(function* () {
              if (!triggerId.startsWith(triggerPrefix)) return
              const found = yield* store.byId(triggerId.slice(triggerPrefix.length))
              if (Option.isNone(found) || found.value.goal.phase !== 'active') return
              yield* settle(found.value, { phase: 'paused', reason: { code: 'budget', message: `a round was refused: ${reason}` }, by: triggerId })
            }),
          )
          .pipe(Effect.catchCause(cause => Effect.logWarning(`goal trigger ${triggerId}: could not pause after a refused round`, cause)))

      if (sweepEnabled) {
        const everySeconds = Math.max(5, Math.min(60, Math.floor((staleAfter * 60) / 4)))
        const handle = yield* KernelHandle
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep(Duration.seconds(everySeconds))
              const kernel = yield* handle.ready
              yield* sweep({}).pipe(
                Effect.provideService(Kernel, kernel),
                Effect.catchCause(cause => Effect.logWarning('goal stale sweep failed', cause)),
              )
            }
          }),
        )
      }

      return [
        contribute(goalsCreate).impl({ name: 'sqlite', strength: 'default', run: create }),
        DecisionCallers.declare({
          plugin: 'goals',
          callers: [{ id: 'stall', question: 'Has meaningful progress occurred on this goal while it ran?', active: stallAdvice === 'decide' }],
        }),
        contribute(goalsGet).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const stored = yield* resolve(input).pipe(
                Effect.map(Option.some),
                Effect.catchTag('GoalNotFound', error => (input.id === undefined ? Effect.succeed(Option.none<StoredGoal>()) : Effect.fail(error))),
              )

              if (Option.isNone(stored)) return { goal: null, events: [] }
              return { goal: stored.value.goal, events: yield* store.events(stored.value.goal.id, 20) }
            }),
        }),
        contribute(goalsList).impl({ name: 'sqlite', strength: 'default', run: input => store.list({ ...input, limit: input.limit ?? 50 }) }),
        contribute(goalsUpdate).impl({ name: 'sqlite', strength: 'default', run: update }),
        contribute(goalsPause).impl({ name: 'sqlite', strength: 'default', run: pause }),
        contribute(goalsResume).impl({ name: 'sqlite', strength: 'default', run: resume }),
        contribute(goalsComplete).impl({ name: 'sqlite', strength: 'default', run: complete }),
        contribute(goalsBlock).impl({ name: 'sqlite', strength: 'default', run: block }),
        contribute(goalsExtend).impl({ name: 'sqlite', strength: 'default', run: extend }),
        contribute(goalsWatch).impl({ name: 'pubsub', strength: 'default', run: watch }),
        contribute(goalsContinue).impl({ name: 'sqlite', strength: 'default', run: continueGoal }),
        contribute(goalsProgress).impl({ name: 'messages', strength: 'default', run: progress }),
        contribute(goalsBrief).impl({ name: 'sqlite', strength: 'default', run: brief }),
        contribute(goalsSweep).impl({ name: 'sqlite', strength: 'default', run: sweep }),
        // A goal's rounds run on its own thread, so its cost limit belongs to that thread.
        whenLoaded(
          contribute(budgetsThreadOf).finalize({
            name: 'goals-trigger',
            map: (output, { scope, subject }) => {
              if (output.threadId !== null || scope !== 'trigger') return Effect.succeed(output)
              const threadId = starting.get(subject)
              return threadId === undefined
                ? store.threadOfTrigger(subject).pipe(
                    Effect.map(stored => ({ threadId: stored })),
                    Effect.mapError(({ message, hint }) => new BudgetsStorageFailure({ message, hint })),
                  )
                : Effect.succeed({ threadId })
            },
          }),
        ),
        // A goal not yet complete is unfinished work: auto-archive would hide it from its owner.
        whenLoaded(
          contribute(threadsArchiveHolds).finalize({
            name: 'goals-open-goal',
            map: (output, input) =>
              Effect.gen(function* () {
                const stored = yield* resolve({ threadId: input.thread }).pipe(
                  Effect.map(found => (found.goal.phase === 'complete' ? Option.none() : Option.some(found.goal))),
                  Effect.catchTag('GoalNotFound', () => Effect.succeed(Option.none())),
                  Effect.catchTag(['GoalIdInvalid', 'GoalsStorageFailure'], error =>
                    Effect.succeed(Option.some({ id: 'unknown', phase: 'unreadable', objective: error.message })),
                  ),
                )

                if (Option.isNone(stored)) return output
                const goal = stored.value
                return {
                  holds: [
                    ...output.holds,
                    {
                      by: 'goals',
                      reason: `goal ${goal.id.slice(0, 8)} is ${goal.phase}: ${goal.objective.slice(0, 300)}`,
                      hint: `Finish or complete it (notre goals get ${goal.id.slice(0, 8)}), or archive the thread by hand with notre threads archive.`,
                    },
                  ],
                }
              }),
          }),
        ),
        contribute(triggersAdmit).observe({
          name: 'goals-refused-round',
          tap: event => (event._tag === 'Denied' || event._tag === 'Asked' ? onAdmitDenied(event.input.triggerId, event.reason) : Effect.void),
        }),
        ...goalTurnsSource(store),
        goalsUi,
        // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded.
        ...[exposeTools({ name: 'goals', entries: goalExposures })].map(whenLoaded),
      ]
    }),
  })
