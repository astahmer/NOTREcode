import { agentEvents, agentInterrupt, agentRun, isAgentProgress, turnRunKind, type AgentEvent } from '@notrecode/agent-loop/contracts'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { type PendingApproval, type RunSummary, runsApprove, runsGet, runsReject, runsWatch, RunStates } from '@notrecode/runs/contracts'
import { type MessagePart, messagesSend } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, Match, Ref, Schedule, Schema, Semaphore, Stream } from 'effect'
import { AcpRpcError, rpcErrorOf, type AcpPeer } from './json-rpc.ts'
import { acpMethods, RequestPermissionResponse, type SessionUpdate, type StopReason, type ToolKind } from './schema.ts'

/**
 * Adapted from `apps/cli/src/turn.ts` (`settle`, `runTurn`), retargeted to ACP `session/update`
 * notifications and `session/request_permission`. Extracting one shared turn driver into `@notrecode/agent-loop` is
 * tracked in plans/14 I10; until then the two copies move together.
 */

/** What a parked approval gets answered with; `cancelled` ends the turn the ACP way and reports `cancelled`. */
type ApprovalAnswer = 'approve' | 'reject' | 'cancelled'

/** A settled turn: the run as it rested, and whether the client cancelled it (the prompt must then answer `cancelled`). */
interface Settled {
  readonly run: RunSummary
  readonly cancelled: boolean
}

const TextInput = Schema.Struct({ command: Schema.optionalKey(Schema.String), path: Schema.optionalKey(Schema.String) })
const decodeTextInput = Schema.decodeUnknownOption(TextInput)
const decodePermission = Schema.decodeUnknownEffect(RequestPermissionResponse)

/** ACP tool kinds: the icon and UI treatment an editor picks. `kindOf` maps a notrecode operation id to one. */
const kindOf = (operationId: string): ToolKind => {
  if (operationId === 'fs.read' || operationId === 'fs.list' || operationId === 'fs.glob') return 'read'
  if (operationId === 'fs.grep' || operationId.endsWith('.search')) return 'search'
  if (operationId === 'fs.write' || operationId === 'fs.edit' || operationId === 'fs.patch') return 'edit'
  if (operationId.startsWith('shell.') || operationId.startsWith('processes.')) return 'execute'
  if (operationId.startsWith('web.')) return 'fetch'
  return 'other'
}

/** The human-readable tool title: the operation id, plus the command or path it acts on when the input names one. */
const titleOf = (operationId: string, input: Schema.Json): string => {
  const details = decodeTextInput(input)
  if (details._tag === 'None') return operationId
  const subject = details.value.command ?? details.value.path
  return subject === undefined ? operationId : `${operationId}: ${subject}`
}

/** The `session/update` an agent event streams, or undefined for the events ACP has no equivalent for. */
const updateOf = (event: AgentEvent): SessionUpdate | undefined => {
  return Match.value(event).pipe(
    Match.withReturnType<SessionUpdate | undefined>(),
    Match.tags({
      TextDelta: event => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: event.delta } }),
      ReasoningDelta: event => ({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: event.delta } }),
      ToolCalled: event => {
        return {
          sessionUpdate: 'tool_call',
          toolCallId: event.callId,
          title: titleOf(event.operationId, event.input),
          kind: kindOf(event.operationId),
          status: 'pending',
          rawInput: event.input,
        }
      },
      ToolFinished: event => ({ sessionUpdate: 'tool_call_update', toolCallId: event.callId, status: event.isError ? 'failed' : 'completed' }),
    }),
    Match.orElse(() => undefined),
  )
}

/** How notrecode's progress maps onto ACP: the tool kind and title a `tool_call` carries, and the update a delta becomes. */
export const acpProgress = { kindOf, titleOf, updateOf }

/** ACP's stop reason for a finished run: a cancelled run always reports `cancelled`, whatever the loop signalled. */
const stopReasonOf = (run: RunSummary, finishedWith: string | null): StopReason => {
  if (run.state === 'cancelled') return 'cancelled'
  switch (finishedWith) {
    case 'max-steps':
      return 'max_turn_requests'
    case 'interrupted':
      return 'cancelled'
    default:
      return 'end_turn'
  }
}

const failedRun = (run: RunSummary) =>
  new AcpRpcError({
    code: -32603,
    message: `run ${run.runId} failed: ${run.reason ?? 'no reason recorded'}; inspect it with \`notre runs show ${run.runId}\``,
  })

export interface AcpPromptOptions {
  readonly kernel: KernelShape
  readonly peer: AcpPeer
  readonly sessionId: string
  readonly parts: ReadonlyArray<MessagePart>
  readonly agent: string | undefined
  readonly model: string | undefined
  /** The run each session is driving right now, so `session/cancel` finds it. */
  readonly active: Map<string, string>
}

/**
 * The tool call the run parked on. `ApprovalNeeded` is published before the run rests, so the live feed only has to catch
 * up with it: reading the ref once raced the feed and named the approval key where the editor shows a call.
 */
const parkedCallId = (lastToolCall: Ref.Ref<string | null>) =>
  Ref.get(lastToolCall).pipe(
    Effect.filterOrFail(
      call => call !== null,
      () => 'the live feed has not delivered the parked call yet' as const,
    ),
    Effect.retry({ schedule: Schedule.spaced('10 millis'), times: 200 }),
    Effect.orElseSucceed(() => null),
  )

/** Asks the editor for permission and turns its answer into an approval, a rejection, or a cancellation. */
const decide = (options: AcpPromptOptions, lastToolCall: Ref.Ref<string | null>) => (pending: PendingApproval) =>
  Effect.gen(function* () {
    const callId = yield* parkedCallId(lastToolCall)
    const answer = yield* options.peer
      .request(acpMethods.requestPermission, {
        sessionId: options.sessionId,
        toolCall: { toolCallId: callId ?? pending.key, title: pending.reason },
        options: [
          { optionId: 'approve', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      })
      .pipe(Effect.flatMap(decodePermission), Effect.mapError(rpcErrorOf))

    if (answer.outcome.outcome === 'cancelled') return 'cancelled' as const
    // Only the option we offered as approval is approval: an unknown option id is never treated as consent (spec §Security).
    return (answer.outcome.optionId === 'approve' ? 'approve' : 'reject') satisfies ApprovalAnswer
  })

/**
 * After interrupting a cancelled turn, waits until the run is terminal so this process never reports a stale parked
 * state. Bounded like `interruptRun` in `apps/cli/src/turn.ts`: a run whose driver is another process may not settle
 * here, and the ACP answer must still say `cancelled`.
 */
const awaitTerminal = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
    Stream.runHead,
    Effect.timeoutOption('10 seconds'),
    Effect.mapError(rpcErrorOf),
  )

/** Interrupts a run the ACP client cancelled, then reads the state it reached. */
const cancelRun = Effect.fn('cancel run')(function* (options: AcpPromptOptions, runId: string) {
  yield* options.kernel.invoke(agentInterrupt, { runId, reason: 'stopped by the ACP client' }).pipe(Effect.ignore)
  yield* awaitTerminal(options.kernel, runId)
  return yield* options.kernel.invoke(runsGet, { runId }).pipe(Effect.mapError(rpcErrorOf))
})

/**
 * Answers parked approvals until the run is terminal or someone chose to leave it parked. `runs.approve`/`runs.reject`
 * drive the resumed run in this process and return once it rests again.
 */
const settle = Effect.fn('acp settle')(function* (options: AcpPromptOptions, runId: string, lastToolCall: Ref.Ref<string | null>) {
  const answerFor = decide(options, lastToolCall)
  const current = yield* options.kernel.invoke(runsGet, { runId }).pipe(Effect.mapError(rpcErrorOf))
  let run: RunSummary = current
  while (run.state === 'waitingApproval' && run.pendingApproval !== null) {
    const pending = run.pendingApproval
    const answer = yield* answerFor(pending)
    // ACP: a cancelled permission request means the turn is over, and `session/prompt` still answers `cancelled`.
    if (answer === 'cancelled') return { run: yield* cancelRun(options, runId), cancelled: true } satisfies Settled
    const signalled =
      answer === 'approve'
        ? yield* (
            options.kernel
              // Bound to the call the client was asked about (multiplayer M6).
              .invoke(
                runsApprove,
                pending.request === undefined ? { runId, approval: pending.key } : { runId, approval: pending.key, request: pending.request.digest },
              )
              .pipe(Effect.mapError(rpcErrorOf))
          )
        : yield* (
            options.kernel
              // Bound to the call the client was asked about (multiplayer M6), a rejection too.
              .invoke(runsReject, {
                runId,
                approval: pending.key,
                ...(pending.request === undefined ? {} : { request: pending.request.digest }),
                reason: 'rejected by the operator from the ACP client',
              })
              .pipe(Effect.mapError(rpcErrorOf))
          )
    run = signalled.run
  }

  return { run, cancelled: false } satisfies Settled
})

/**
 * One ACP prompt as one notrecode turn: subscribe to the thread's live events first (so no delta is lost), post the
 * message, start the native loop without blocking (`wait: false`, so `session/cancel` can interrupt it), follow the run
 * until it rests while asking the editor for each approval, then report the ACP stop reason.
 */
export const runAcpPrompt = Effect.fn('acp prompt')(function* (options: AcpPromptOptions) {
  const send = yield* Semaphore.make(1)
  const lastToolCall = yield* Ref.make<string | null>(null)
  const finishedWith = yield* Ref.make<string | null>(null)
  const turnFinished = yield* Deferred.make<void>()

  // One update at a time: the two concurrent sources (agent events, approval decisions) must not interleave mid-line.
  const update = (sessionUpdate: SessionUpdate) =>
    send.withPermit(options.peer.notify(acpMethods.sessionUpdate, { sessionId: options.sessionId, update: sessionUpdate })).pipe(Effect.ignore)

  const events = yield* options.kernel.stream(agentEvents, { threadId: options.sessionId }).pipe(
    Stream.filter(isAgentProgress),
    Stream.map(delivery => delivery.event),
    Stream.runForEach(event =>
      Effect.gen(function* () {
        const mapped = updateOf(event)
        if (mapped !== undefined) yield* update(mapped)
        if (event._tag === 'ApprovalNeeded') yield* Ref.set(lastToolCall, event.callId)
        if (event._tag === 'TurnFinished') {
          yield* Ref.set(finishedWith, event.stopReason)
          yield* Deferred.succeed(turnFinished, undefined)
        }
      }),
    ),
    // A lagged or failed live feed must not fail the turn: the durable messages still hold every completed step.
    Effect.ignore,
    Effect.forkChild({ startImmediately: true }),
  )

  const started = yield* Effect.gen(function* () {
    yield* options.kernel.invoke(messagesSend, { thread: options.sessionId, parts: options.parts }).pipe(Effect.mapError(rpcErrorOf))
    // An optional field is added to the input only when the connection set it: `agent.run` picks the default agent then.
    const base: typeof agentRun.input.Type = { threadId: options.sessionId, wait: false }
    const withAgent = options.agent === undefined ? base : { ...base, agent: options.agent }
    const input = options.model === undefined ? withAgent : { ...withAgent, model: options.model }
    return yield* options.kernel.invoke(agentRun, input).pipe(Effect.mapError(rpcErrorOf))
  })
  options.active.set(options.sessionId, started.runId)

  const drive = () =>
    Effect.gen(function* () {
      yield* RunStates.untilResting(options.kernel.stream(runsWatch, { runId: started.runId })).pipe(Effect.mapError(rpcErrorOf))
      const settled = yield* settle(options, started.runId, lastToolCall)
      // The native loop publishes TurnFinished before its run settles, so waiting for it flushes queued deltas. An
      // external runtime publishes no agent.events: its terminal run state is the completion signal. Bounded either way.
      if (settled.run.state === 'completed' && settled.run.kind === turnRunKind) yield* Deferred.await(turnFinished).pipe(Effect.timeoutOption('5 seconds'))

      return settled
    })

  const driver = yield* Effect.forkDetach(drive(), { startImmediately: true })
  const settled = yield* Fiber.join(driver).pipe(
    Effect.ensuring(Effect.sync(() => options.active.delete(options.sessionId))),
    Effect.ensuring(Fiber.interrupt(events)),
  )

  // A cancelled turn always answers `cancelled`, whatever state the interrupted run reached before this process looked.
  if (settled.cancelled) return 'cancelled'
  if (settled.run.state === 'failed') return yield* failedRun(settled.run)

  return stopReasonOf(settled.run, yield* Ref.get(finishedWith))
})
