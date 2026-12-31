import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { AgentLoopFailure, agentRun, agentSteer, agentSteerDeliver, NothingToRun, steerParts } from '@notrecode/agent-loop/contracts'
import { ThreadSettings } from '@notrecode/agent-loop/thread-settings'
import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsDriving, runsGet } from '@notrecode/runs/contracts'
import { messagesSend } from '@notrecode/threads/contracts'
import { Array, Effect, Option } from 'effect'
import { ClaudeSessions } from '../claude-session.ts'
import { ExternalThreadHistory } from '../history.ts'
import { UnreadMail } from '../unread-mail.ts'
import { cliTakesModel } from '../protocols.ts'
import { activeStates } from '../active-states.ts'
import { runErrorTags, runsFailure } from './run-common.ts'
import type { ContributionDomain, RuntimeSources } from './sources.ts'

/**
 * A CLI turn reads its prompt once, at spawn (stdin is closed after it), so its next safe point is the end of the turn:
 * while it runs, the message goes into the thread's queue (`agent.queue.add`, stored before this answers) and is sent as
 * the next turn, resuming the same CLI session, once this one completes, also after a restart. A turn that already ended
 * gets its new turn at once. `now` needs the CLI to accept input mid-turn, which `claude -p` and `codex exec` do not
 * here (plans/work/claude-runtime.md D1), so on a turn this process does not hold warm it queues the message as
 * `next-step` does (`delivered: "queued"`), naming the turn when another server drives it or its CLI is not attached yet:
 * the server driving it then takes the message from the queue and steers it in; a warm Claude Code session's running turn reads it on its live stdin (S9),
 * as does an OpenCode turn through the server beside its CLI (`keeper/opencode-bridge.ts`),
 * also when the message was sent to another run of the thread that waits in line or ended: the answer names the turn that
 * took it.
 */
const steering = (sources: RuntimeSources): ReadonlyArray<Contribution> => [
  contribute(agentSteer).around({
    name: sources.definition.id,
    // Inside the loop's `policy` check of whose words the running turn may take.
    band: 'default',
    wrap: next => input =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const detail = yield* kernel
          .invoke(runsGet, { runId: input.runId })
          .pipe(Effect.catchTag(runErrorTags, error => (error._tag === 'RunNotFound' ? Effect.succeed(null) : Effect.fail(runsFailure(error)))))
        if (detail === null || detail.kind !== sources.kind) return yield* next(input)
        const parts = steerParts(input)
        if (Array.isReadonlyArrayEmpty(parts))
          return yield* new NothingToRun({ thread: detail.threadId ?? '', hint: 'Type a message or attach a picture, then steer again.' })
        const mode = sources.queuesSteering ? 'next-step' : (input.mode ?? 'next-step')
        const warm = activeStates.some(state => state === detail.state) ? ClaudeSessions.turnOf(input.runId) : undefined
        // An agent's or an automation's message waits for the command, as before.
        const byPerson = (yield* CurrentInvocation).participant.kind === 'human'
        const makesWay = !sources.commandsMakeWay || !byPerson ? 'never' : mode === 'now' ? 'at-once' : 'after-a-while'
        const live = warm === undefined ? Option.none() : yield* sources.steerLive({ runId: input.runId, warm, parts, mode, makesWay, once: input.once })
        if (Option.isSome(live)) return live.value
        // The run named here reads nothing now: it waits in line for a slot or already ended (a wake run is often the
        // thread's newest run and does both). The thread's turn that does run takes the message, or it would wait for
        // that turn to end.
        const beside = detail.threadId === null ? undefined : ClaudeSessions.liveTurnOf(detail.threadId, input.runId)
        const besideKind =
          beside === undefined
            ? undefined
            : yield* kernel.invoke(runsGet, { runId: beside.runId }).pipe(
                Effect.map(run => run.kind),
                Effect.orElseSucceed(() => undefined),
              )
        const joined =
          beside === undefined || besideKind !== sources.kind
            ? Option.none()
            : yield* sources.steerLive({ runId: beside.runId, warm: beside.turn, parts, mode, makesWay, once: input.once })
        if (Option.isSome(joined)) return joined.value
        const turn = sources.decodeTurnInput(detail.input)
        if (turn._tag === 'None') return yield* next(input)
        const threadId = turn.value.threadId
        if (activeStates.some(state => state === detail.state)) {
          // The row names the turn when its CLI can still read it: another server holds that CLI, or this one has yet to
          // attach it (a turn's first seconds, or minutes after it moved here). The server driving the turn then steers
          // it in. A turn still waiting in line has no driver yet, and one whose CLI is here but took nothing is ending.
          const attaching = sources.keepsWarm && warm === undefined && turn.value.isolation === undefined
          const readsIt =
            !sources.queuesSteering &&
            detail.state === 'running' &&
            (attaching ||
              (yield* kernel.invoke(runsDriving, {}).pipe(
                Effect.map(driven => !driven.runIds.includes(input.runId)),
                Effect.orElseSucceed(() => false),
              )))
          const queued = yield* kernel
            .invoke(sources.queueAdd, {
              threadId,
              text: input.text,
              ...(input.attachments ? { attachments: input.attachments } : {}),
              ...(readsIt ? { steers: { runId: input.runId, mode } } : {}),
            })
            .pipe(
              Effect.mapError(
                error =>
                  new AgentLoopFailure({
                    message: `the message could not be stored for the next turn: ${error._tag}`,
                    hint: 'Send it again once the turn ends, or check the agent-loop plugin with notre plugins list.',
                  }),
              ),
            )
          return {
            runId: input.runId,
            queuedId: queued.queued.id,
            queuedFor: readsIt ? ('this-turn' as const) : ('next-turn' as const),
            mode,
            delivered: 'queued' as const,
          }
        }
        const saved = yield* ThreadSettings.savedAgentFor(threadId, sources.definition.id)
        const savedProfile = Option.getOrUndefined(Option.map(saved, entry => entry.profile))
        const savedModel = Option.getOrUndefined(Option.map(saved, entry => entry.model))
        const switched = savedProfile !== undefined && savedProfile !== turn.value.profile
        let chosen = switched ? savedModel : turn.value.model
        if (switched && savedModel === undefined) {
          const overrides = yield* ThreadSettings.overrides(threadId, ['model', 'route'])
          const route = Option.getOrUndefined(Option.map(overrides.route, entry => entry.model))
          const threadModel = Option.getOrUndefined(overrides.model)
          const routeTaken = route !== undefined && cliTakesModel(sources.definition.id, route)
          const threadTaken = threadModel !== undefined && cliTakesModel(sources.definition.id, threadModel)
          if (routeTaken) chosen = undefined
          else if (threadTaken) chosen = route !== undefined ? threadModel : undefined
          else chosen = turn.value.model
        }
        /**
         * The turn that answers the steering message: on the journaled agent (or none) it keeps the explicit model the
         * journaled turn asked for; on another saved agent it takes that agent's model. Else: a stored route this CLI
         * takes names no model, a stored route it does not take passes the thread's model when this CLI takes it, no
         * stored route lets the runtime read its own model setting, and otherwise the ended turn's model is kept.
         */
        const invocation = yield* CurrentInvocation
        const mail = invocation.participant.id.startsWith('mail:')
        const nextTurn = (thread: string): typeof agentRun.input.Type => ({
          threadId: thread,
          agent: sources.definition.id,
          ...(savedProfile === undefined ? {} : { profile: savedProfile }),
          ...(mail && !switched ? UnreadMail.continuation(turn.value) : {}),
          ...(chosen === undefined ? {} : { model: chosen }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        })
        const message = yield* kernel
          .invoke(messagesSend, {
            thread: threadId,
            parts,
            ...(input.once === undefined ? {} : { once: input.once }),
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
          })
          .pipe(AskedAddress.partOf(messagesSend.id, threadId), effect =>
            input.idempotencyKey === undefined
              ? effect
              : Effect.provideService(effect, CurrentInvocation, { ...invocation, correlationId: input.idempotencyKey }),
          )
        const started = yield* sources.start(nextTurn(threadId))

        return { runId: started.runId, messageSeq: message.seq, messageId: message.id, mode, delivered: 'new-run' as const }
      }),
  }),
  /**
   * A queued steer taken now (owner 2026-12-22): a warm session's CLI holds the message on its stdin, waiting for the tool
   * boundary of the command it runs. That command is moved to the background first, where it goes on. When nothing
   * moved (the model is writing, or a tool that cannot be moved runs), or the message still waits 2 s after a move, the CLI gives it back, the turn is interrupted
   * and the message goes in before every other one (`WarmTurn.take`). The steer's own reservations report it delivered and
   * applied. A turn this process does not hold warm reads a message only when it ends (`delivered: false`), and the loop
   * answers for its own turns.
   */
  contribute(agentSteerDeliver).around({
    name: sources.definition.id,
    band: 'policy',
    wrap: next => input =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const detail = yield* kernel
          .invoke(runsGet, { runId: input.runId })
          .pipe(Effect.catchTag(runErrorTags, error => (error._tag === 'RunNotFound' ? Effect.succeed(null) : Effect.fail(runsFailure(error)))))
        if (detail === null || detail.kind !== sources.kind) return yield* next(input)
        const named = activeStates.some(state => state === detail.state) ? ClaudeSessions.turnOf(input.runId) : undefined
        // A message sent to a run that reads nothing now went to the thread's live turn (agent.steer above): the press follows it.
        const beside = named !== undefined || detail.threadId === null ? undefined : ClaudeSessions.liveTurnOf(detail.threadId, input.runId)?.turn
        const warm = named ?? (beside !== undefined && (yield* beside.holds(input.messageId)) ? beside : undefined)
        if (warm === undefined) return { delivered: false, reason: 'turn-end' as const }
        // A press carries what the page's last event said, and that can be a second old: a message the CLI already reads (or
        // answered) needs no interrupt, and one this turn never held asks for none either. Writing one there would cut the
        // command the turn is in now, which is never the command the press waited for.
        if (!(yield* warm.holds(input.messageId))) return { delivered: true }
        if (sources.commandsMakeWay) {
          yield* ClaudeSessions.moveCommand({ warm, messageId: input.messageId })
          if (!(yield* warm.holds(input.messageId))) return { delivered: true }
        }
        const kept = yield* warm.keptLine(input.messageId)
        const line =
          kept ??
          // Posted by the server before this one: the thread still has its words.
          (yield* ExternalThreadHistory.named({ threadId: warm.threadId, ids: [input.messageId] }).pipe(
            Effect.map(([message]) =>
              message === undefined
                ? undefined
                : ClaudeSessions.takenInput({ uuid: message.id, text: ExternalThreadHistory.steerLine(message, false), images: [] }),
            ),
            Effect.mapError(
              error =>
                new AgentLoopFailure({
                  message: `the message could not be read from its thread: ${error._tag}`,
                  hint: 'The agent still reads it at its next step. Press Send now again, or Stop the turn to send it as the next one.',
                }),
            ),
          ))
        if (line === undefined) return { delivered: false, reason: 'turn-end' as const }

        return (yield* warm.take(input.messageId, line)) === 'taken' ? { delivered: true } : { delivered: false, reason: 'not-answering' as const }
      }),
  }),
]

export const steeringDomain: ContributionDomain = { file: 'steering.ts', order: 6, build: steering }
