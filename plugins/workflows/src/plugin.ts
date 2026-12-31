import { agentChildren, agentDelegate, type ChildStatus, type DelegateTask } from '@notrecode/delegation/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { triggersDisable } from '@notrecode/triggers/contracts'
import { Duration, Effect, Option, Schema, Stream } from 'effect'
import { operations, WorkflowInvalid, type WorkflowStep, type WorkflowStepResult, workflowsRun } from './contracts.ts'
import { exposures } from './exposures.ts'
import { plan, renderPrompt } from './plan.ts'
import { RunStates, runsWatch } from '@notrecode/runs/contracts'

export interface WorkflowsOptions {
  /**
   * How long one step's subagent may run before the workflow stops waiting for it and reads its state as it stands.
   * Default 30 minutes: a step that runs longer is one to inspect, not one to hold the whole run open.
   */
  readonly stepWindowMillis?: number
  /** How many steps of one layer run at once when a call names none. Default 4; spend is bounded by the budgets plugin. */
  readonly concurrency?: number
}

/** A run that will not change state again. */

/** A failed operation, and the error it wrapped when the kernel wrapped one. */
const FailureShape = Schema.Struct({
  _tag: Schema.String,
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Unknown),
})
const decodeFailure = Schema.decodeUnknownOption(FailureShape)

/** A refused dependency names its own error and its recovery; the kernel wraps an operation's failure once, so read the inner one. */
const invalidOf = (what: string, error: unknown, fallbackHint: string): WorkflowInvalid => {
  const outer = Option.getOrUndefined(decodeFailure(error))
  const inner = outer === undefined ? undefined : Option.getOrUndefined(decodeFailure(outer.error))
  const named = inner ?? outer
  if (named === undefined) return new WorkflowInvalid({ message: `${what} failed.`, hint: fallbackHint })
  return new WorkflowInvalid({
    message: `${what} failed: ${named.message === undefined ? named._tag : `${named._tag}: ${named.message}`}`,
    hint: named.hint ?? outer?.hint ?? fallbackHint,
  })
}

/** The project the steps run in: the caller's scope, else the calling thread's. */
const projectOf = Effect.fn('project of')(function* (
  kernel: KernelShape,
  invocation: { readonly scope: { readonly thread?: string | undefined; readonly project?: string | undefined } },
) {
  if (invocation.scope.project !== undefined) return invocation.scope.project
  if (invocation.scope.thread === undefined) return undefined
  const held = yield* Effect.option(kernel.invoke(threadsGet, { thread: invocation.scope.thread }))

  return Option.getOrUndefined(Option.map(held, thread => thread.project ?? undefined))
})

/** Waits until a subagent's run reaches a terminal state, or the window closes on it. */
const waitForRun = (kernel: KernelShape, runId: string, window: Duration.Duration) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
    Stream.runHead,
    Effect.timeout(window),
    Effect.ignore,
    Effect.asVoid,
  )

/**
 * Workflows: a DAG of steps, each one a delegated subagent turn, run layer by layer with at most `concurrency` steps of
 * a layer in flight. A step's prompt may embed a finished dependency's answer, a failed step skips its dependents, and
 * nothing is retried or landed on its own: the result says what every step did and where to look.
 */
export const workflowsPlugin = (options: WorkflowsOptions = {}) =>
  definePlugin({
    id: 'workflows',
    version: '0.1.0',
    operations,
    setup: Effect.succeed([
      contribute(workflowsRun).impl({
        name: 'workflows',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const invocation = yield* CurrentInvocation
            const stepWindow = Duration.millis(Math.max(1_000, options.stepWindowMillis ?? 1_800_000))
            const planned = yield* plan({ steps: input.steps })
            const concurrency = input.concurrency ?? options.concurrency ?? 4
            const project = yield* projectOf(kernel, invocation)
            /** What a finished step answered: the only thing a later prompt may embed. */
            const answers = new Map<string, string>()
            const results = new Map<string, WorkflowStepResult>()

            // One layer at a time: every step of a layer waits for all the steps before it, so the layers are the order.
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the DAG is the order
            for (const layer of planned.layers) {
              for (const step of layer) {
                const missing = (step.dependsOn ?? []).filter(dependency => !answers.has(dependency))
                if (missing.length === 0) continue
                results.set(step.id, {
                  id: step.id,
                  state: 'skipped',
                  thread: null,
                  answer: null,
                  reason: `a step it depends on did not finish: ${missing.join(', ')}. Inspect that step’s thread, then run the workflow again.`,
                })
              }
              const ready = layer.filter(step => !results.has(step.id))
              for (let at = 0; at < ready.length; at += concurrency) {
                const chunk = ready.slice(at, at + concurrency)
                const title = `workflow · ${chunk.map(step => step.id).join(', ')}`.slice(0, 120)
                // One coordinator thread per chunk: the steps of a chunk hang under it, and the next chunk starts with no
                // unreported child of its own to be refused for (delegation counts them per coordinator thread).
                const coordinator = yield* kernel
                  .invoke(threadsCreate, project === undefined ? { title, notifyCreator: false } : { title, notifyCreator: false, project })
                  .pipe(Effect.mapError(error => invalidOf('threads.create', error, 'Check the threads plugin, then run the workflow again.')))
                const taskOf = (step: WorkflowStep) => ({
                  task: renderPrompt(step, answers),
                  title: `${step.id} · ${step.prompt.split('\n').at(0) ?? ''}`.slice(0, 120),
                  ...(step.agent === undefined ? {} : { agent: step.agent }),
                })
                const [firstStep, ...restSteps] = chunk
                if (firstStep === undefined) continue
                const tasks: readonly [DelegateTask, ...DelegateTask[]] = [taskOf(firstStep), ...restSteps.map(taskOf)]
                const delegated = yield* Effect.match(kernel.invoke(agentDelegate, { threadId: coordinator.id, tasks, workspace: 'shared' }), {
                  onFailure: error => ({
                    _tag: 'Failed' as const,
                    refusal: invalidOf('agent.delegate', error, 'Check the delegation plugin, then run the workflow again.'),
                  }),
                  onSuccess: value => ({ _tag: 'Delegated' as const, value }),
                })
                if (delegated._tag === 'Failed') {
                  for (const step of chunk)
                    results.set(step.id, {
                      id: step.id,
                      state: 'failed',
                      thread: null,
                      answer: null,
                      reason: `${delegated.refusal.message} ${delegated.refusal.hint}`,
                    })
                  continue
                }
                // The workflow reads its steps' answers itself, so delegation's wake report would only start a turn nobody
                // asked for on the coordinator thread: the trigger it armed is disabled before any child can settle.
                yield* kernel
                  .invoke(triggersDisable, { id: delegated.value.triggerId })
                  .pipe(
                    Effect.ignore({ log: 'Warn', message: 'could not disable the delegation trigger, so a subagent may still wake the coordinator thread' }),
                  )
                yield* Effect.forEach(
                  delegated.value.children,
                  (child, index) =>
                    waitForRun(kernel, child.runId, stepWindow).pipe(
                      Effect.withSpan('workflow step', { attributes: { step: chunk[index]?.id ?? '', agent: child.agent ?? '' } }),
                    ),
                  { concurrency: chunk.length, discard: true },
                )
                const statuses: ReadonlyArray<ChildStatus> = yield* kernel
                  .invoke(agentChildren, { threadId: coordinator.id, limit: 500 })
                  .pipe(Effect.orElseSucceed((): ReadonlyArray<ChildStatus> => []))
                const byRun = new Map(statuses.map(status => [status.runId, status]))
                for (const [index, step] of chunk.entries()) {
                  const child = delegated.value.children[index]
                  const status = child === undefined ? undefined : byRun.get(child.runId)
                  const done = status?.state === 'completed'
                  const answer = status?.result ?? null
                  results.set(step.id, {
                    id: step.id,
                    state: done ? 'done' : 'failed',
                    thread: child?.threadId ?? null,
                    answer: done ? answer : null,
                    reason: done
                      ? null
                      : status === undefined
                        ? 'its subagent left no record: list the coordinator thread’s subagents with agent.children and inspect it.'
                        : `its run ended ${status.state}: read its thread ${child?.threadId ?? ''} for why, then run the step again.`,
                  })
                  if (done) answers.set(step.id, answer ?? '')
                }
              }
            }

            return {
              steps: input.steps.flatMap(step => {
                const result = results.get(step.id)
                return result === undefined ? [] : [result]
              }),
            }
          }).pipe(Effect.withSpan('workflows run', { attributes: { steps: input.steps.length, concurrency: input.concurrency ?? options.concurrency ?? 4 } })),
      }),
      contributeUi({
        plugin: 'workflows',
        entries: [
          {
            _tag: 'ToolView',
            plugin: 'workflows',
            id: 'workflows.run-view',
            tool: workflowsRun.id,
            label: 'Run workflow',
          },
          {
            _tag: 'SlotItem',
            plugin: 'workflows',
            id: 'workflows.run-card',
            slot: `timeline.card:${workflowsRun.id}`,
            title: 'Workflow',
            source: { _tag: 'Island', module: '@notrecode/workflows/ui/workflow-card' },
          },
        ],
      }),
      whenLoaded(exposures),
    ]),
  })
