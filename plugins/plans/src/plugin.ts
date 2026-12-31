import { BudgetsStorageFailure, budgetsThreadOf } from '@notrecode/budgets/contracts'
import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { agentThreadRoute } from '@notrecode/agent-loop/contracts'
import { todosGet } from '@notrecode/agent-plan/contracts'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { CallerGrant, callerIsPerson, callerRootedAtOwner, CurrentInvocation, type Participant, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import {
  type RunDetail,
  runsApprove,
  runsStop,
  runsGet,
  runsPause,
  runsReject,
  runsResume,
  runsSignal,
  runsStart,
  type RunState,
  runsWatch,
} from '@notrecode/runs/contracts'
import { migrate } from '@notrecode/storage'
import { guardsGet } from '@notrecode/guards/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { Clock, Context, Effect, Layer, Option, Schema, Stream } from 'effect'
import { Digest } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import {
  defaultStepRounds,
  maxStepRounds,
  operations,
  planExtendEvent,
  planRunKind,
  type PlanDefinition,
  type PlanDetail,
  PlanNotFound,
  PlanRouteMissing,
  type PlanRow,
  PlanRunInput,
  PlansRefused,
  type PlanSummary,
  plansApprove,
  plansCancel,
  plansExtend,
  plansGet,
  plansList,
  plansPause,
  plansPreviewOrders,
  plansReject,
  plansResume,
  plansStart,
  plansWatch,
  PlanKeys,
} from './contracts.ts'
import { planExposures } from './exposures.ts'
import { plansPanel } from './ui-metadata.ts'
import { planFromTodos } from './from-todos.ts'
import { PlanOrders } from './orders.ts'
import { PlanRules } from './rules.ts'
import type { PlanRunInput as PlanRunInputShape } from './contracts.ts'
import { planRun } from './run-kind.ts'
import { makeStore, migrations } from './store.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const decodeSettledRoute = Schema.decodeUnknownOption(agentThreadRoute.output)

/** A plan's settings (`plugins.builtin.plans.config`): what a step gets when it names no loop of its own. */
export const PlansOptions = Schema.Struct({
  /** Rounds a step gets when its `loop` names none. Default 20, never past 256. */
  defaultStepRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxStepRounds }))),
  /** Consecutive rounds a step may produce nothing new before it parks as stalled. Default 3. */
  stallRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 50 }))),
})
export type PlansOptions = typeof PlansOptions.Type

/** The person a plan works for: a person calling, or the one an agent or automation acts for. */
/** A failure's tag and hint as `invokeEncoded` answers it; an `OperationFailed` carries the operation's own error. */
const decodeErrorDetail = Schema.decodeUnknownOption(
  Schema.Struct({ _tag: Schema.String, hint: Schema.optionalKey(Schema.String), error: Schema.optionalKey(Schema.Unknown) }),
)

const ownerOf = (participant: Participant): string => (participant.kind === 'human' ? participant.id : (participant.onBehalfOf?.id ?? participant.id))

/** A plan's steps run while its run is in one of these: a second plan on the thread would fight it for its turns. */
const openStates: ReadonlyArray<RunState> = ['queued', 'running', 'waitingApproval', 'waiting', 'paused']

/**
 * A step's work is done by agent turns, and `mayApprove` already refuses every non-person: the agent that did the work
 * can never sign it off. What is left is a person who did the work by hand, which a plan does not track yet, so this
 * list stays empty rather than guessing an approver out of somebody's way.
 */
const noWorkers: ReadonlyArray<string> = []

/** `runs.start` takes JSON: the plan is decoded into a JSON document once, and read back from the run's input later. */
const toJson = Schema.decodeUnknownEffect(Schema.Json)
const decodeRunInput = Schema.decodeUnknownEffect(PlanRunInput)

/** The bytes a digest hashes: UTF-8 text, so the encoding is the same on every runtime. */
const encoder = new TextEncoder()

/**
 * Plans (`plans.*`): an ordered list of steps, each an instruction plus a win condition, run as one durable
 * `plan.run`. The run is the state machine and its journal the evidence; this plugin's row only says which run is a
 * thread's plan. Setup needs the `SqlClient` and uses runs (start, pause, resume, cancel, signal, approve, reject,
 * watch), threads and the agent plan's todos. The step engine itself is `run-kind.ts`.
 */
export const plansPlugin = (options: PlansOptions = {}) =>
  definePlugin({
    id: 'plans',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(PlansOptions)(options)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'plans', migrations })
      const store = makeStore(sql)
      // The thread of each plan being started, by run: its budget is set before the plan is stored.
      const starting = new Map<string, string>()
      // A preview's digest hashes the packet's canonical bytes: WebCrypto when the runtime provides it, the same
      // implementation the plugin host records content hashes with otherwise.
      const provided = yield* Effect.serviceOption(Digest.Digest)
      const digest = Option.isSome(provided) ? provided.value : Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest)
      const ordersHash = (text: string) => digest.digestHex(Digest.sha256, encoder.encode(text))

      const refused = (message: string, hint: string) => new PlansRefused({ message, hint })

      /** The plan a run actually executes, from its journaled input: never a row that could have drifted. */
      const definitionOf = (run: RunDetail) =>
        decodeRunInput(run.input).pipe(
          Effect.map(decoded => decoded.definition),
          Effect.mapError(error =>
            refused(
              `run ${run.runId} holds a plan this plugin cannot read: ${error.message}`,
              'The plan definition is journaled as the run input; a run started by something else is not a plan. Start a new plan with plans.start.',
            ),
          ),
        )

      const summaryOf = (row: PlanRow, run: RunDetail, definition: PlanDefinition): PlanSummary => {
        const steps = PlanRules.stepViews({ definition, activities: run.activities, state: run.state, runId: run.runId, turnTokens: null })
        const current = steps.find(step => step.state === 'running' || step.state === 'waiting')
        return {
          id: row.id,
          threadId: row.threadId,
          title: row.title,
          runId: row.runId,
          owner: row.owner,
          createdBy: row.createdBy,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          state: run.state,
          currentStep: current?.key ?? null,
          steps: steps.length,
        }
      }

      /** The plan, its run and its steps projected from the journal; a pruned run is a refusal that names the loss. */
      const describe = (row: PlanRow) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel
            .invoke(runsGet, { runId: row.runId })
            .pipe(
              Effect.catchTag('RunNotFound', () =>
                Effect.fail(
                  refused(
                    `plan ${row.id} names run ${row.runId}, which is gone`,
                    'A plan run is its evidence: keep retention off plan.run, then start a new plan.',
                  ),
                ),
              ),
            )
          const definition = yield* definitionOf(run)

          // Each round's turn meters its calls under its own run id, so the step's tokens are exact, not a time window. No
          // usage plugin (or a store that fails to read) leaves the meter null: a step's state never depends on it.
          const metered = yield* Effect.result(kernel.invoke(usageReport, { groupBy: 'run', thread: row.threadId }))
          const turnTokens =
            metered._tag === 'Success'
              ? new Map(
                  metered.success.groups.flatMap((group): ReadonlyArray<readonly [string, number]> =>
                    group.key === null ? [] : [[group.key, group.inputTokens + group.outputTokens]],
                  ),
                )
              : null
          const steps = PlanRules.stepViews({ definition, activities: run.activities, state: run.state, runId: run.runId, turnTokens })

          return {
            summary: summaryOf(row, run, definition),
            detail: {
              plan: row,
              run,
              definition,
              steps,
            } satisfies PlanDetail,
          }
        })

      /** What `plans.get` answers: the plan in full, plus the phase and the step lines a render and a script read flat. */
      const projected = (row: PlanRow) =>
        Effect.map(describe(row), found => ({
          plan: found.detail,
          phase: PlanRules.phaseOf({ state: found.detail.run.state, hasPlan: true }),
          steps: PlanRules.stepLines(found.detail.steps),
        }))

      const resolve = (target: { readonly id?: string | undefined; readonly threadId?: string | undefined }) =>
        Effect.gen(function* () {
          if (target.id !== undefined) {
            const resolution = yield* resolveIdPrefix({ raw: target.id, candidates: store.matching })
            if (resolution._tag === 'TooShort')
              return yield* PlanRules.planIdInvalid({ id: resolution.prefix, reason: 'too-short', matches: [], minPrefix: minIdPrefix })
            if (resolution._tag === 'Ambiguous')
              return yield* PlanRules.planIdInvalid({ id: resolution.prefix, reason: 'ambiguous', matches: resolution.candidates, minPrefix: minIdPrefix })
            if (resolution._tag === 'None')
              return yield* new PlanNotFound({ message: `no plan ${resolution.prefix}`, hint: 'List plans with plans.list (notre plans list).' })
            const found = yield* store.byId(resolution.id)
            if (Option.isNone(found))
              return yield* new PlanNotFound({ message: `no plan ${resolution.id}`, hint: 'List plans with plans.list (notre plans list).' })
            return found.value
          }
          const invocation = yield* CurrentInvocation
          const threadId = target.threadId ?? invocation.scope.thread
          if (threadId === undefined)
            return yield* new PlanNotFound({
              message: 'no plan named',
              hint: 'Pass id or threadId, or call it from an agent turn of the plan’s thread.',
            })
          const found = yield* store.latest(threadId)
          if (Option.isNone(found))
            return yield* new PlanNotFound({ message: `thread ${threadId} has no plan`, hint: 'Start one with plans.start (notre plans start).' })

          return found.value
        })

      /** One open plan per thread, like a goal. A pruned or missing run counts as settled: it cannot be fought with. */
      const openPlanOf = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const found = yield* store.latest(threadId)
          if (Option.isNone(found)) return Option.none<{ readonly row: PlanRow; readonly state: RunState }>()
          const run = yield* Effect.option(kernel.invoke(runsGet, { runId: found.value.runId }))

          if (Option.isNone(run)) return Option.none<{ readonly row: PlanRow; readonly state: RunState }>()
          return Option.some({ row: found.value, state: run.value.state })
        })

      /** `stepsFrom: 'todos'`: the promotion path, so a list the agent already wrote can become a commitment. */
      const fromTodos = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel
            .invoke(threadsGet, { thread: threadId })
            .pipe(Effect.mapError(() => refused(`thread ${threadId} cannot take a plan`, 'Check the thread id with notre threads list.')))
          const plan = yield* kernel
            .invoke(todosGet, { threadId })
            .pipe(
              Effect.mapError(error =>
                refused(
                  `the thread’s todos cannot be read: ${error._tag}`,
                  'Enable the agent-plan plugin (todos.get), or pass `plan` with the steps you want.',
                ),
              ),
            )
          const definition = PlanRules.stepsFromTodos({ title: `From todos: ${thread.title}`, steps: plan.steps })
          if (definition === undefined)
            return yield* refused(
              `thread ${threadId} has no open todo to promote`,
              'Write the steps with todos.write first, or pass `plan` with the steps you want.',
            )

          return definition
        })

      /** A `Guard` step names a guard that exists now: a typo would otherwise park the step only after its first round. */
      const guardsExist = (definition: PlanDefinition) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const guardIds = definition.steps.flatMap(step => (step.condition._tag === 'Guard' ? [step.condition.guardId] : []))
          if (guardIds.length === 0) return
          if (Option.isNone(yield* Effect.option(kernel.operation(guardsGet.id))))
            return yield* refused(
              'a step waits on a guard, but the guards plugin is not loaded',
              'Load the guards built-in, or use a `Checks` or `Judge` condition.',
            )
          yield* Effect.forEach(
            guardIds,
            guardId =>
              kernel
                .invoke(guardsGet, { id: guardId })
                .pipe(
                  Effect.mapError(error =>
                    refused(`guard ${guardId} cannot be read: ${error._tag}`, 'Create it with guards.create, or name one notre guards list prints.'),
                  ),
                ),
            { discard: true },
          )
        })

      /** Checked before anything spends: a gate without a reason, a repeated key, a step that does and waits for nothing. */
      const validated = (definition: PlanDefinition) => {
        const gate = PlanRules.refusalOf(definition)
        return gate === null ? Effect.as(guardsExist(definition), definition) : Effect.fail(gate)
      }

      /**
       * The plan's spend limit, as one `budgets.set` row scoped to its run: a guard then refuses an overspending call
       * inside a step, whichever plugin makes it, instead of the engine counting what a round cost. Set before the run
       * exists, so a refused budget starts nothing; an installation without the budgets plugin runs without one.
       */
      const setBudget = (input: { readonly planId: string; readonly runId: string; readonly limitMicros: number }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation('budgets.set')))) return
          yield* kernel
            .invokeEncoded('budgets.set', {
              budget: {
                id: `plan-${input.planId.slice(0, 8)}`,
                scope: 'run',
                subject: input.runId,
                metric: 'costMicros',
                window: 'total',
                limit: input.limitMicros,
              },
              resume: false,
            })
            .pipe(
              Effect.mapError(() =>
                refused(
                  `the plan’s budget of ${input.limitMicros} micro-dollars could not be set`,
                  'A budget is set by a person: ask them to start the plan (notre plans start), or start it without budgetMicros.',
                ),
              ),
            )
        })

      /**
       * Council 2026-12-15: a plan's steps run on the thread's route alone, so the thread gets one now from its creator
       * (`agent.threadRoute`), or the plan is refused instead of parking at its first step. Without the agent loop no
       * step runs a turn, so nothing is settled. The answer is kept with the plan: saving it on the thread may fail.
       */
      const settleRoute = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const settled = yield* Effect.result(kernel.invokeEncoded('agent.threadRoute', { threadId }))
          if (settled._tag === 'Success') return Option.getOrNull(Option.map(decodeSettledRoute(settled.success), ({ route }) => route))
          const detail = Option.getOrUndefined(decodeErrorDetail(settled.failure))
          const inner = detail?._tag === 'OperationFailed' ? Option.getOrUndefined(decodeErrorDetail(detail.error)) : detail
          if (inner?._tag === 'ResolutionError') return null
          if (inner?._tag !== 'TurnRouteMissing')
            return yield* refused(
              `the plan's route could not be settled: ${inner?._tag ?? 'unknown failure'}`,
              inner?.hint ?? 'Retry once the agent loop answers.',
            )
          return yield* new PlanRouteMissing({
            thread: threadId,
            message: `thread ${threadId} has no route for the plan's steps to run on`,
            hint: inner?.hint ?? 'Pick a model in the thread’s composer first, then start the plan.',
          })
        })

      const start = (input: typeof plansStart.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const threadId = input.threadId ?? invocation.scope.thread
          if (threadId === undefined) return yield* refused('plans.start needs a thread', 'Pass threadId, or call it from an agent turn.')
          if (input.stepsFrom === 'todos' && input.plan !== undefined)
            return yield* refused('plans.start takes `plan` or `stepsFrom`, not both', 'Pass the plan you drafted, or promote the todos, never both.')
          if (input.stepsFrom === undefined && input.plan === undefined)
            return yield* refused('plans.start needs a plan', 'Pass `plan`, or `stepsFrom: "todos"` to promote the thread’s open todos.')
          const open = yield* openPlanOf(threadId)
          if (Option.isSome(open) && openStates.includes(open.value.state))
            return yield* refused(
              `thread ${threadId} already runs plan ${open.value.row.id} (${open.value.state})`,
              'Finish, cancel or resume that plan first: one open plan per thread, or a second one fights it for the thread’s turns (notre plans show).',
            )
          const draft = input.stepsFrom === 'todos' ? yield* fromTodos(threadId) : input.plan
          if (draft === undefined) return yield* refused('plans.start needs a plan', 'Pass `plan`, or `stepsFrom: "todos"` to promote the todos.')
          const definition = yield* validated(draft)
          const route = yield* settleRoute(threadId)
          const at = yield* Clock.currentTimeMillis
          const id = WallClock.randomId()
          const runId = WallClock.randomId()
          const runInput = yield* toJson({ planId: id, threadId, definition, runId } satisfies PlanRunInputShape).pipe(
            Effect.mapError(() =>
              refused(
                `the plan cannot be journaled: ${definition.title}`,
                'A plan is stored as the run input, so every step must serialize: use only the fields of the plan and step schemas.',
              ),
            ),
          )
          const grant = yield* CallerGrant
          const row: PlanRow = {
            id,
            threadId,
            title: definition.title,
            runId,
            owner: ownerOf(invocation.participant),
            createdBy: invocation.participant.id,
            createdAt: at,
            updatedAt: at,
          }
          // runs.start drives the first round inline: the row goes in first so plans.get and plans.cancel find the plan
          // while that round runs, and comes out again when the run never starts.
          const rooted = yield* callerRootedAtOwner
          yield* Effect.gen(function* () {
            starting.set(runId, threadId)
            if (definition.budgetMicros !== undefined) yield* setBudget({ planId: id, runId, limitMicros: definition.budgetMicros })
            yield* store.insert(row, { participant: invocation.participant, grant: grant === undefined ? null : [...grant], rooted, route })
          }).pipe(Effect.ensuring(Effect.sync(() => starting.delete(runId))))
          yield* kernel.invoke(runsStart, { kind: planRunKind, input: runInput, threadId, runId }).pipe(Effect.tapError(() => Effect.ignore(store.remove(id))))

          return (yield* describe(row)).summary
        }).pipe(Effect.withSpan('plans start'))

      /**
       * The plan, and `plan: null` for a thread that has none. An id is resolved for real, so a prefix too short to name
       * a plan stays `PlanIdInvalid` and never reads as "this thread has no plan".
       */
      const detail = (input: typeof plansGet.input.Type) =>
        Effect.gen(function* () {
          if (input.id !== undefined) return yield* projected(yield* resolve(input))
          const found = yield* resolve({ threadId: input.threadId }).pipe(
            Effect.map(row => Option.some(row)),
            Effect.catchTag('PlanNotFound', () => Effect.succeed(Option.none<PlanRow>())),
          )
          if (Option.isNone(found)) return { plan: null, phase: 'none' as const, steps: [] }
          return yield* projected(found.value)
        })

      const list = (input: typeof plansList.input.Type) =>
        Effect.gen(function* () {
          const rows = yield* store.list({ threadId: input.threadId, limit: input.limit ?? 20 })
          // One at a time: each row reads its run, and a thread lists at most a handful.
          const described = yield* Effect.forEach(rows, row => Effect.option(describe(row)), { concurrency: 1 })

          return described.flatMap(found => (Option.isSome(found) ? [found.value.summary] : []))
        })

      const paused = (input: { readonly id?: string | undefined; readonly threadId?: string | undefined }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const row = yield* resolve(input)
          yield* kernel.invoke(runsPause, { runId: row.runId })

          return (yield* describe(row)).summary
        })

      const resumed = (input: { readonly id?: string | undefined; readonly threadId?: string | undefined }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          if (!Participants.actsAsPerson(invocation.participant))
            return yield* refused(
              `only a person may resume a plan (${invocation.participant.id} is ${invocation.participant.kind})`,
              'Tell a person why the plan stopped and ask them to resume it (notre plans resume).',
            )
          const row = yield* resolve(input)
          yield* kernel.invoke(runsResume, { runId: row.runId })

          return (yield* describe(row)).summary
        })

      const cancelled = (input: { readonly id?: string | undefined; readonly threadId?: string | undefined; readonly reason?: string | undefined }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const row = yield* resolve(input)
          yield* kernel.invoke(runsStop, { runId: row.runId, reason: input.reason ?? `cancelled by ${invocation.participant.id}` })

          return (yield* describe(row)).summary
        })

      /** Rounds are added through the journal (`plan.extend`), so the parked step takes whatever it was given on replay. */
      const extended = (input: typeof plansExtend.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const row = yield* resolve(input)
          const run = yield* kernel.invoke(runsGet, { runId: row.runId })
          if (run.state !== 'waiting' || run.pendingWait?.event !== planExtendEvent)
            return yield* refused(
              `plan ${row.id} is ${run.state} and parked on no step`,
              'Extend only a step that parked: at its round cap, on a stall, on a condition this installation cannot run, or after a person rejected its plan approval (notre plans show says which).',
            )
          if (!(yield* callerIsPerson)) {
            const key = run.pendingWait.key
            if (PlanKeys.waitsForPerson(key))
              return yield* refused(
                `plan ${row.id} waits for a person to do an action it was refused (${invocation.participant.id} is ${invocation.participant.kind})`,
                `Tell a person what it waits for, and ask them to do it and to continue the plan themselves (notre plans extend ${row.id} --rounds 1 --justification "…").`,
              )
            // Match only the parked step. A sibling's rejection cannot block an unrelated stall.
            const definition = yield* definitionOf(run)
            const steps = PlanRules.stepViews({ definition, activities: run.activities, state: run.state, runId: run.runId, turnTokens: null })
            const parkedStep = PlanKeys.stepOfParkedWait(key)
            if (steps.some(step => step.state === 'rejected' && step.key === parkedStep))
              return yield* refused(
                `plan ${row.id} waits for a person after a rejected plan approval`,
                `Ask a person whether to continue the plan themselves (notre plans extend ${row.id} --rounds 1 --justification "…").`,
              )
          }
          yield* kernel.invoke(runsSignal, {
            event: planExtendEvent,
            runId: row.runId,
            data: { rounds: input.rounds, justification: input.justification, by: invocation.participant.id },
          })

          return (yield* describe(row)).summary
        })

      /** The gate a plan waits on: which step (`key`, when the caller names one), and may this caller answer it. */
      const gateOf = (row: PlanRow, key: string | undefined) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const run = yield* kernel.invoke(runsGet, { runId: row.runId })
          if (run.pendingApproval === null)
            return yield* refused(
              `plan ${row.id} is ${run.state} and waits on no person`,
              run.pendingWait === null
                ? 'Read it with plans.get (notre plans show): only a step parked on its Approval condition can be approved or rejected.'
                : `It waits on the ${run.pendingWait.event ?? run.pendingWait.kind} event: continue it with plans.extend (notre plans extend), or cancel it. Only a step parked on its Approval condition can be approved or rejected.`,
            )
          const approval = run.pendingApproval.key
          const stepKey = PlanKeys.stepOfApprovalKey(approval)
          const definition = yield* definitionOf(run)
          const step = stepKey === null ? undefined : definition.steps.find(candidate => candidate.key === stepKey)
          if (step === undefined)
            return yield* refused(
              `the approval ${approval} names no step of plan ${row.id}`,
              'That run parked on a wait this plugin does not own; read it with runs.get and answer it with runs.approve.',
            )
          if (key !== undefined && key !== step.key)
            return yield* refused(
              `plan ${row.id} waits on step ${step.key}, not ${key}`,
              'Answer the plan approval that is waiting (notre plans show), or omit `key`.',
            )
          const gate = PlanRules.mayApprove({
            participant: invocation.participant,
            owner: row.owner,
            approvers: PlanRules.approversOf({ owner: row.owner, step }),
            workers: noWorkers,
          })
          if (gate !== null) return yield* gate

          return { approval, request: run.pendingApproval.request?.digest }
        })

      const approved = (input: typeof plansApprove.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const row = yield* resolve(input)
          const gate = yield* gateOf(row, input.key)
          // Bound to the gate the caller read (its `request`), else to the one the approvers were just checked on.
          const request = input.request ?? gate.request
          yield* kernel.invoke(
            runsApprove,
            request === undefined ? { runId: row.runId, approval: gate.approval } : { runId: row.runId, approval: gate.approval, request },
          )

          return (yield* describe(row)).summary
        })

      const rejected = (input: typeof plansReject.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const row = yield* resolve(input)
          const gate = yield* gateOf(row, input.key)
          yield* kernel.invoke(
            runsReject,
            input.reason === undefined ? { runId: row.runId, approval: gate.approval } : { runId: row.runId, approval: gate.approval, reason: input.reason },
          )

          return (yield* describe(row)).summary
        })

      /**
       * The preview an executor batch is dispatched from. It answers data: the canonical packet, its count and one
       * digest. It starts nothing, writes nothing and reads no inventory, so a planner can inspect a batch — and a
       * refused one — without spending a token or a file.
       */
      const previewOrders = (input: typeof plansPreviewOrders.input.Type) =>
        Effect.gen(function* () {
          const refusal = PlanOrders.refusalOf(input)
          if (refusal !== null) return yield* refusal

          const packet = PlanOrders.packetOf(input)
          return { ...packet, digest: yield* ordersHash(PlanOrders.canonicalTextOf(packet)) }
        }).pipe(Effect.withSpan('plans preview orders'))

      /** A route that reached this kernel over a server previews the orders only when its grant names the operation. */
      const previewGranted = () =>
        Effect.map(CallerGrant, grant =>
          grant === undefined || grant.has(plansPreviewOrders.id)
            ? Verdict.allow
            : Verdict.deny(`${plansPreviewOrders.id} is not on this route’s grant, so this caller may not preview executor orders`),
        )

      const watch = (input: typeof plansWatch.input.Type) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const found = yield* store.latest(input.threadId)
            if (Option.isNone(found))
              return yield* Effect.fail(
                new PlanNotFound({ message: `thread ${input.threadId} has no plan`, hint: 'Start one with plans.start (notre plans start).' }),
              )

            const row = found.value
            return kernel.stream(runsWatch, { runId: row.runId }).pipe(Stream.map(event => ({ planId: row.id, runId: row.runId, event })))
          }),
        )

      return [
        DecisionCallers.declare({
          plugin: 'plans',
          callers: [{ id: 'judge-step', operation: 'plans.start', question: 'Does a Judge step’s condition hold against its evidence?', active: true }],
        }),
        contribute(plansStart).impl({ name: 'runs', strength: 'default', run: start }),
        planFromTodos(),
        contribute(plansPreviewOrders).admit({ name: 'granted-route', guard: previewGranted }),
        contribute(plansPreviewOrders).impl({ name: 'orders', strength: 'default', run: previewOrders }),
        contribute(plansGet).impl({ name: 'runs', strength: 'default', run: detail }),
        contribute(plansList).impl({ name: 'runs', strength: 'default', run: list }),
        contribute(plansPause).impl({ name: 'runs', strength: 'default', run: paused }),
        contribute(plansResume).impl({ name: 'runs', strength: 'default', run: resumed }),
        contribute(plansCancel).impl({ name: 'runs', strength: 'default', run: cancelled }),
        contribute(plansExtend).impl({ name: 'runs', strength: 'default', run: extended }),
        contribute(plansApprove).impl({ name: 'runs', strength: 'default', run: approved }),
        contribute(plansReject).impl({ name: 'runs', strength: 'default', run: rejected }),
        contribute(plansWatch).impl({ name: 'runs', strength: 'default', run: watch }),
        ...planRun({
          settings: { defaultStepRounds: settings.defaultStepRounds ?? defaultStepRounds, stallRounds: settings.stallRounds ?? 3 },
          starterOf: store.starterOf,
        }),
        // A plan's steps run on its own thread, so its budget belongs to that thread.
        whenLoaded(
          contribute(budgetsThreadOf).finalize({
            name: 'plans-run',
            map: (output, { scope, subject }) => {
              if (output.threadId !== null || scope !== 'run') return Effect.succeed(output)
              const threadId = starting.get(subject)
              return threadId === undefined
                ? store.threadOfRun(subject).pipe(
                    Effect.map(stored => ({ threadId: stored })),
                    Effect.mapError(({ message, hint }) => new BudgetsStorageFailure({ message, hint })),
                  )
                : Effect.succeed({ threadId })
            },
          }),
        ),
        ...[exposeTools({ name: 'plans', entries: planExposures })].map(whenLoaded),
        contributeUi({ plugin: 'plans', entries: [plansPanel] }),
      ]
    }),
  })
