import { Participants, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsCancel, runsGet, runsWatch, RunStates } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Option, Schema, Stream } from 'effect'
import type { Stagger } from './stagger.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * One fan-out start loop, written once for every caller that needs N children each on its own thread and workspace
 * (D2/D12 of plans/work/swarm.md): lift it from `bestof.start` and the swarm, the delegation fan-out and anything else
 * that starts siblings call this, never a copy.
 *
 * The loop owns what a fan-out always does the same way: a thread per child, an optional workspace branched from one
 * recorded base, the message, `agent.run` (journaled as a child of the caller's run when it names one), a
 * response-based stagger between starts, and an abort that leaves nothing behind when a start fails half-way. What
 * differs per caller — its own row, its own wording, its own refusals — rides in the hooks.
 */

/** One child to start: the caller's words, and the agent and model it runs, if it pins them. */
export interface ChildSpec {
  /** The thread title; the loop appends the child's number, so two siblings never share a title. */
  readonly title: string
  /** What the child is told: its first user message. */
  readonly text: string
  /** The agent the child runs; omitted runs the caller's own (or the installation's default). */
  readonly agent?: string
  /** The model the child runs; omitted uses the agent's own. */
  readonly model?: string
  /**
   * The run this child is journaled under (another fan-out's parent run), when the caller has one. The child's thread is
   * then a sub-thread of that run's thread, as a delegated child's is, so the thread list nests it under its coordinator.
   */
  readonly parentRunId?: string
  /** The id the child's turn run gets; omitted is a fresh UUID. A caller that journals its children names them itself. */
  readonly runId?: string
}

/** A child that started: its thread, its turn's run, and the workspace it works in. */
interface ChildStarted {
  readonly index: number
  readonly threadId: string
  readonly runId: string
  /** The workspace directory; null when the fan-out shares the coordinator's workspace. */
  readonly workspace: string | null
  /** The commit the workspace branched from; null with no workspace. */
  readonly base: string | null
}

/** A step of the loop failed: which step, the error's own line, and the recovery a person reads. */
export class FanoutStepFailed extends Schema.TaggedError<FanoutStepFailed>()('FanoutStepFailed', {
  step: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const InnerFailure = Schema.Struct({ _tag: Schema.String, message: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) })
const decodeInner = Schema.decodeUnknownOption(InnerFailure)
const WorkspaceOutput = Schema.Struct({ path: Schema.String, base: Schema.String })
const decodeWorkspace = Schema.decodeUnknownOption(WorkspaceOutput)
const AgentRunOutput = Schema.Struct({ runId: Schema.String, started: Schema.Boolean })
const decodeAgentRun = Schema.decodeUnknownEffect(AgentRunOutput)

/** A by-id call fails with `OperationFailed` wrapping the operation's own error: name that one, and its recovery. */
const describeFailure = (
  step: string,
  error: { readonly _tag: string; readonly error?: unknown; readonly hint?: unknown },
  fallbackHint: string,
): FanoutStepFailed => {
  const inner = decodeInner(error.error)
  const detail = Option.isSome(inner) ? `${inner.value._tag}${inner.value.message === undefined ? '' : `: ${inner.value.message}`}` : error._tag
  const hint = Option.isSome(inner) && inner.value.hint !== undefined ? inner.value.hint : typeof error.hint === 'string' ? error.hint : fallbackHint
  return new FanoutStepFailed({ step, message: `${step} failed: ${detail}`, hint })
}

const decodeKept = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.Struct({ files: Schema.Array(Schema.String), hint: Schema.String }) }))

/**
 * Removes the workspace of a child whose batch is undone. The undo goes on when that fails, but a folder kept for its
 * files is logged with their names: nobody else hears of that refusal.
 */
const removeUndone = (kernel: Kernel['Service'], thread: string): Effect.Effect<void> =>
  Participants.asPartOf('fanout')(kernel.invokeEncoded('workspaces.remove', { thread, confirm: true, force: true })).pipe(
    Effect.asVoid,
    Effect.catch(failure =>
      Option.match(decodeKept(failure), {
        onNone: () => Effect.void,
        onSome: ({ error }) => Effect.logWarning('an undone batch kept a workspace folder for its files', { thread, files: error.files, hint: error.hint }),
      }),
    ),
    Effect.ignoreCause,
  )

export class UndoneWorkspace {
  static readonly remove = removeUndone
}

type AgentRunInput = { threadId: string; runId: string; agent?: string; model?: string; parentRunId?: string }

/** `agent.run` takes its agent, model and parent as optional keys: a child that names none passes none. */
const agentRunInput = (threadId: string, runId: string, spec: ChildSpec): AgentRunInput => {
  const input: AgentRunInput = { threadId, runId }
  if (spec.agent !== undefined) input.agent = spec.agent
  if (spec.model !== undefined) input.model = spec.model
  if (spec.parentRunId !== undefined) input.parentRunId = spec.parentRunId
  return input
}

export interface StartChildrenOptions {
  readonly children: ReadonlyArray<ChildSpec>
  /** The repository every isolated workspace branches from; required when `isolated`. */
  readonly project?: string
  /** Each child gets its own workspace branched from one base; false shares the coordinator's workspace. Default true. */
  readonly isolated?: boolean
  /** The revision every isolated workspace starts from; omitted lets the workspace plugin pick the project's base. */
  readonly base?: string
  /** The response-based spacing between starts (`makeStagger`). */
  readonly stagger: Stagger
  /** The calling turn's agent, so a child that runs it posts as an automation instead of as the agent itself. */
  readonly callerAgent?: string
  /** What a child is called in its thread title: `child` by default, `candidate` for a best-of batch. */
  readonly suffixNoun?: string
  /**
   * Called once per child right after its turn started, with what the caller records (its own row). A failure here
   * aborts the fan-out like any other step.
   */
  readonly onSpawned?: (child: ChildStarted) => Effect.Effect<void, FanoutStepFailed>
  /** Called on abort after the loop's own cleanup: the caller drops the rows it recorded for `threads`. */
  readonly onAbort?: (threads: ReadonlyArray<string>) => Effect.Effect<void, never>
}

/**
 * Starts every child in order, each thread and workspace created for it, staggered on the previous child's first model
 * response. A failure cancels the turns it started, waits for them, removes their workspaces with `force` (the abort is
 * evidence nobody keeps) and purges their threads; the caller's `onAbort` then drops whatever it recorded.
 *
 * The caller owns what the fan-out produced: the threads, runs and workspaces stay, as evidence, once the call returns.
 */
export const startChildren = ({
  children,
  project,
  isolated = true,
  base,
  stagger,
  callerAgent,
  suffixNoun = 'child',
  onSpawned,
  onAbort,
}: StartChildrenOptions) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const invocation = yield* CurrentInvocation
    if (isolated && project === undefined)
      return yield* new FanoutStepFailed({
        step: 'workspaces.create',
        message: 'the fan-out has no project, so there is no repository to branch its workspaces from',
        hint: 'Pass the project the subagents work in (an absolute project folder), or share the coordinator’s workspace.',
      })
    const started: Array<ChildStarted> = []
    const createdThreads: Array<string> = []
    const startedRunIds: Array<string> = []

    // The thread each parent run lives on, read once per parent: a batch names one parent for all its children.
    const parentThreads = new Map<string, string | null>()
    const parentThreadOf = (runId: string) =>
      Effect.gen(function* () {
        const known = parentThreads.get(runId)
        if (known !== undefined) return known
        // A parent run nobody can read nests nothing: the child starts as a root thread, as before it had a parent.
        const thread = yield* kernel.invoke(runsGet, { runId }).pipe(
          Effect.map(run => run.threadId),
          Effect.orElseSucceed(() => null),
        )
        parentThreads.set(runId, thread)

        return thread
      })

    const spawn = (index: number, spec: ChildSpec) =>
      Effect.gen(function* () {
        const title = `${spec.title} · ${suffixNoun} ${index + 1}`.slice(0, 120)
        const parent = spec.parentRunId === undefined ? null : yield* parentThreadOf(spec.parentRunId)
        const thread = yield* kernel
          .invoke(threadsCreate, {
            title,
            notifyCreator: false,
            ...(project === undefined ? {} : { project }),
            ...(parent === null ? {} : { parent }),
          })
          .pipe(Effect.mapError(error => describeFailure('threads.create', error, 'Check the threads plugin, then start the fan-out again.')))
        createdThreads.push(thread.id)
        const createdWorkspace = isolated
          ? yield* kernel.invokeEncoded('workspaces.create', base === undefined ? { thread: thread.id, project } : { thread: thread.id, project, base }).pipe(
              Effect.mapError(
                error =>
                  new FanoutStepFailed({
                    step: 'workspaces.create',
                    message: `workspaces.create failed for subagent ${index + 1}: ${error._tag}`,
                    hint: 'Enable the workspace plugin (workspaces.create), then start the fan-out again.',
                  }),
              ),
            )
          : undefined
        const workspace = Option.getOrNull(decodeWorkspace(createdWorkspace ?? {}))
        const runId = spec.runId ?? WallClock.randomId()
        yield* stagger.track(runId)
        // An agent's own messages are never input to it: when a child runs the caller's agent, the fan-out posts the
        // text on the caller's behalf instead.
        const sameAgent = invocation.participant.kind === 'agent' && (spec.agent === undefined || spec.agent === callerAgent)
        const post = kernel
          .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: spec.text }] })
          .pipe(Effect.mapError(error => describeFailure('messages.send', error, 'Check the threads plugin, then start the fan-out again.')))
        yield* sameAgent
          ? post.pipe(
              withInvocation({
                ...invocation,
                participant: { id: `fanout:${invocation.scope.thread ?? 'local'}`, kind: 'automation', onBehalfOf: invocation.participant },
              }),
            )
          : post
        const run = yield* kernel.invokeEncoded('agent.run', agentRunInput(thread.id, runId, spec)).pipe(
          Effect.flatMap(decodeAgentRun),
          Effect.mapError(error => describeFailure('agent.run', error, 'Check agents.list and the agent-loop plugin, then start the fan-out again.')),
        )
        if (run.runId !== runId) {
          yield* stagger.forget(runId)
          yield* stagger.track(run.runId)
        }
        const row: ChildStarted = {
          index,
          threadId: thread.id,
          runId: run.runId,
          workspace: workspace === null ? null : workspace.path,
          base: workspace === null ? null : workspace.base,
        }
        startedRunIds.push(row.runId)
        started.push(row)
        if (onSpawned !== undefined) yield* onSpawned(row)

        return row
      })

    /** A run that is terminal, and the settle the abort waits for: a cancelled turn's journal reaches it on its own. */
    const settled = (runId: string) =>
      kernel.stream(runsWatch, { runId }).pipe(
        Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
        Stream.runHead,
        Effect.timeout('30 seconds'),
        Effect.ignore,
      )

    const abort = Effect.ignore(
      Effect.gen(function* () {
        yield* Effect.forEach(startedRunIds, id => Effect.ignore(kernel.invoke(runsCancel, { runId: id })), { discard: true })
        yield* Effect.forEach(startedRunIds, settled, { discard: true })
        yield* Effect.forEach(createdThreads, thread => UndoneWorkspace.remove(kernel, thread), { discard: true })
        yield* Effect.forEach(
          createdThreads,
          thread =>
            Effect.ignore(
              Effect.andThen(
                kernel.invokeEncoded('threads.archive', { thread }),
                Participants.asPartOf('fanout')(kernel.invokeEncoded('threads.purge', { threads: [thread], confirm: true })),
              ),
            ),
          { discard: true },
        )
        if (onAbort !== undefined) yield* onAbort(createdThreads)
      }),
    )

    yield* Effect.forEach(
      children.map((spec, index) => ({ spec, index })),
      ({ spec, index }) =>
        Effect.gen(function* () {
          // Every sibling after the first waits for the one before it to be cached by the provider, bounded by the
          // stagger's own cap; with the stagger off this is a no-op and every start goes through at once.
          const previous = started.at(-1)
          if (previous !== undefined) yield* stagger.waitFor(previous.runId)
          yield* spawn(index, spec)
        }),
      { concurrency: 1 },
    ).pipe(Effect.onError(() => abort))

    return started
  }).pipe(Effect.withSpan('fanout start children', { attributes: { children: children.length } }))
