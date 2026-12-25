import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsCancel, runsDriving, runsGet } from '@notrecode/runs/contracts'
import { type Message, messagesList, messagesSend } from '@notrecode/threads/contracts'
import { Array, Effect, Option } from 'effect'
import { BackgroundCommands } from '../background-commands.ts'
import {
  agentBackgroundCommands,
  agentInterrupt,
  agentRun,
  agentSteer,
  agentSteerDeliver,
  agentStopBackgroundCommand,
  NothingToRun,
  steerParts,
} from '../contracts.ts'
import { activeStates, runErrorTags, runsFailure } from './run-common.ts'
import type { ContributionDomain } from './sources.ts'
import { Turns } from './turns.ts'

/**
 * The turn in flight, steered or stopped: a message the running turn reads at its next step (or at once), and the stop
 * that completes the turn's abort handle.
 */
export const steeringDomain: ContributionDomain = {
  file: 'steering.ts',
  order: 8,
  build: sources =>
    Effect.succeed([
      contribute(agentSteer).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { detail, turn } = yield* Turns.loadTurn(input.runId)
            // Only the server that drives the turn can cut its step: elsewhere the message is read at the next one.
            const cuts =
              input.mode === 'now' &&
              (detail.state !== 'running' ||
                (yield* kernel.invoke(runsDriving, {}).pipe(
                  Effect.map(driven => driven.runIds.includes(input.runId)),
                  Effect.orElseSucceed(() => true),
                )))
            const mode = cuts ? ('now' as const) : ('next-step' as const)
            const parts = steerParts(input)
            if (Array.isReadonlyArrayEmpty(parts))
              return yield* new NothingToRun({ thread: turn.threadId, hint: 'Type a message or attach a picture, then steer again.' })
            const key = input.idempotencyKey
            const invocation = yield* CurrentInvocation
            // Posted under its key as the correlation id, so a steer resent after an answer never arrived finds its
            // message (`messages.list { correlationId }`) instead of posting a second one.
            const found =
              key === undefined
                ? Option.none<Message>()
                : yield* kernel
                    .invoke(messagesList, { thread: turn.threadId, correlationId: key, limit: 1 })
                    .pipe(Effect.map(page => Option.fromUndefinedOr(page.messages[0])))
            const message = Option.isSome(found)
              ? found.value
              : yield* kernel
                  .invoke(messagesSend, {
                    thread: turn.threadId,
                    parts,
                    ...(input.once === undefined ? {} : { once: input.once }),
                    ...(key === undefined ? {} : { idempotencyKey: key }),
                  })
                  .pipe(effect => (key === undefined ? effect : Effect.provideService(effect, CurrentInvocation, { ...invocation, correlationId: key })))
            const sent = { messageSeq: message.seq, messageId: message.id, mode }
            // Queued before any turn can read it, so the turn that does always reports it delivered. A message found
            // again was queued by the call that posted it.
            if (Option.isNone(found))
              yield* sources.steering.queue({
                runId: detail.runId,
                threadId: turn.threadId,
                messageId: message.id,
                seq: message.seq,
                mode,
                person: invocation.participant.kind === 'human',
              })
            const state = (yield* kernel.invoke(runsGet, { runId: detail.runId })).state
            if (activeStates.some(candidate => candidate === state)) return { runId: detail.runId, ...sent, delivered: 'next-step' as const }
            // A new turn on the thread's agent and route (council 2026-12-15): an agent or model the last turn was named
            // is the thread's already (sticky), and a pick made since wins over it.
            const started = yield* kernel.invoke(agentRun, { threadId: turn.threadId, ...(key === undefined ? {} : { idempotencyKey: key }) })

            return {
              runId: started.runId,
              ...sent,
              delivered: started.runId === detail.runId ? ('next-step' as const) : ('new-run' as const),
            }
          }).pipe(Effect.catchTag(runErrorTags, runsFailure)),
      }),
      contribute(agentInterrupt).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Turns.loadTurn(input.runId)
            const cancel = { runId: input.runId, force: input.force === true }
            const cancelled = yield* kernel.invoke(runsCancel, input.reason === undefined ? cancel : { ...cancel, reason: input.reason })

            return { runId: input.runId, state: cancelled.run.state }
          }).pipe(Effect.catchTag(runErrorTags, runsFailure)),
      }),
      BackgroundCommands.onForceStop,
      contribute(agentBackgroundCommands).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const { turn } = yield* Turns.loadTurn(input.runId)
            const found = { ...(yield* BackgroundCommands.ofThread(turn.threadId)), known: true }

            return { ...found, text: BackgroundCommands.beforePress(found) }
          }),
      }),
      contribute(agentStopBackgroundCommand).impl({ name: 'native', strength: 'default', run: BackgroundCommands.stopOne }),
      /**
       * The loop reads its steering messages at every step boundary, and a step runs one model call: nothing here can take
       * one sooner, so the message goes when the step in flight ends. A runtime with a live session (a warm CLI) answers
       * true in place of this (`agent-runtimes`' steering policy).
       */
      contribute(agentSteerDeliver).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            yield* Turns.loadTurn(input.runId)

            return { delivered: false, reason: 'turn-end' as const }
          }),
      }),
    ]),
}
