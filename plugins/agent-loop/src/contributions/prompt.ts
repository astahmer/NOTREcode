import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesSend } from '@notrecode/threads/contracts'
import { Clock, Effect, Option, Schema } from 'effect'
import { agentRun } from '../contracts.ts'
import { LastTurn } from '../last-turn.ts'
import { agentPrompt, TurnNotStarted } from '../prompt-contracts.ts'
import type { ContributionDomain } from './sources.ts'

const refusalOf = Schema.decodeUnknownOption(TurnNotStarted.fields.cause)

/** A message and the turn that answers it. Both calls run as the caller, so every guard decides as when a page made them itself. */
export const promptDomain: ContributionDomain = {
  file: 'prompt.ts',
  order: 21,
  build: () =>
    Effect.succeed([
      contribute(agentPrompt).impl({
        name: 'native',
        strength: 'default',
        run: ({ threadId, parts, annotations, ...turn }) =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const key = turn.idempotencyKey
            const before = yield* Clock.currentTimeMillis
            const message = yield* kernel.invoke(messagesSend, {
              thread: threadId,
              parts,
              ...(annotations === undefined ? {} : { annotations }),
              ...(key === undefined ? {} : { idempotencyKey: key }),
            })
            // The thread held it already, so this call repeats one whose answer was lost: its turn may have run since.
            const lastTurn = LastTurn.of(threadId).pipe(Effect.orElseSucceed(() => Option.none()))
            const last = message.at < before ? yield* lastTurn : Option.none()
            const sent = { messageId: message.id }
            if (Option.isSome(last) && last.value.createdAt >= message.at) return { ...sent, runId: last.value.runId, started: false, state: last.value.state }

            return yield* kernel.invoke(agentRun, { threadId, ...turn }).pipe(
              Effect.map(run => ({
                ...sent,
                runId: run.runId,
                started: run.started,
                state: run.state,
                ...(run.eventsFrom === undefined ? {} : { eventsFrom: run.eventsFrom }),
              })),
              // Nothing is left to answer: the turn that was running when the message arrived read it.
              Effect.catchTag('NothingToRun', error =>
                Effect.flatMap(lastTurn, turn =>
                  Option.isSome(turn) ? Effect.succeed({ ...sent, runId: turn.value.runId, started: false, state: turn.value.state }) : Effect.fail(error),
                ),
              ),
              Effect.mapError(
                error =>
                  new TurnNotStarted({
                    thread: threadId,
                    messageId: message.id,
                    cause: Option.getOrElse(refusalOf(error), () => ({ _tag: error._tag })),
                    hint: 'The message is in the thread. Fix what the cause names, then start the turn with agent.run.',
                  }),
              ),
            )
          }),
      }),
    ]),
}
