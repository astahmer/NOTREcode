import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { type RunEvent, runsGet, runsWatch } from '@notrecode/runs/contracts'
import { type Interrupt, interruptPartKind } from '@notrecode/threads/contracts'
import { Cause, Effect, Option, Schema, Stream } from 'effect'
import { type AgentEvent, turnRunKind } from './contracts.ts'
import { postOnce } from './post-once.ts'
import { participantIdOf } from './settings.ts'

/** The one field of a turn's stored input the notice needs: the agent it ran as. */
const decodeAgent = Schema.decodeUnknownOption(Schema.Struct({ agent: Schema.String }))

/**
 * Claude Code's `Interrupt` event: when an agent turn is cancelled or paused, the thread gets an `agent.interrupt`
 * notice that says who stopped it (a person, an agent, the budget guard, its deadline, its parent run), posted as the
 * turn's own agent so it never reads as new input, then `agent.events` gets `Interrupted`. The run journal is the
 * source, so every way a turn stops is covered, not only `agent.interrupt`.
 */
const noticeFor = (entry: RunEvent, publish: (event: AgentEvent) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const event = entry.event
    if (event._tag !== 'Lifecycle' || (event.state !== 'cancelled' && event.state !== 'paused') || event.stoppedBy === undefined) return
    const kernel = yield* Kernel
    const run = yield* kernel.invoke(runsGet, { runId: entry.runId })
    if (run.threadId === null) return
    const agent = Option.getOrUndefined(decodeAgent(run.input))?.agent
    if (agent === undefined || (run.kind !== turnRunKind && run.kind !== `agent.external.${agent}`)) return
    const notice: Interrupt = { runId: run.runId, state: event.state, by: event.stoppedBy, reason: event.reason }
    const key = `interrupt:${run.runId}:${entry.cursor}`
    yield* postOnce({
      threadId: run.threadId,
      parts: [{ _tag: 'Extension', kind: interruptPartKind, data: notice }],
      key,
      as: { participant: { id: participantIdOf(agent), kind: 'agent' }, scope: { thread: run.threadId }, correlationId: key },
    })
    yield* publish({ _tag: 'Interrupted', runId: run.runId, threadId: run.threadId, step: 0, state: event.state, by: event.stoppedBy, reason: event.reason })
  }).pipe(Effect.catchCause(cause => Effect.logWarning(`the stop notice of run ${entry.runId} was not posted: ${Cause.pretty(cause)}`)))

/** Follows the run journal from now on and posts one notice per stop of an agent turn; lives as long as the plugin, so it opens no span of its own (each notice is its own unit). */
export const followInterrupts = Effect.fnUntraced(function* (publish: (event: AgentEvent) => Effect.Effect<void>) {
  const handle = yield* KernelHandle
  const kernel = yield* handle.ready
  yield* kernel.stream(runsWatch, { fromNow: true }).pipe(Stream.runForEach(entry => Effect.provideService(noticeFor(entry, publish), Kernel, kernel)))
})
