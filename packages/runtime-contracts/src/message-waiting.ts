import { Context, Effect } from 'effect'

/**
 * Completes when a person's message waits for the turn a call runs in. A command that takes long hands itself over as a
 * background job then, so the agent reads the message and the command goes on. Never completes outside an agent's turn.
 */
export const MessageWaiting = Context.Reference<Effect.Effect<void>>('notrecode/MessageWaiting', { defaultValue: () => Effect.never })

/** A foreground command offers the turn a way to move it immediately and to end it on Stop. */
export const CommandHandoff = Context.Reference<((stop: Effect.Effect<void>) => Effect.Effect<void>) | undefined>('notrecode/CommandHandoff', {
  defaultValue: () => undefined,
})

/** One turn's next model step can read a notice. No queue or wake when the turn is gone. */
export const CommandNotice = Context.Reference<(text: string) => void>('notrecode/CommandNotice', { defaultValue: () => () => undefined })
