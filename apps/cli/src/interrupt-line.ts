import { Effect } from 'effect'

/**
 * What the first Ctrl-C prints before the command is interrupted. A command whose turn went to this home's `notre serve`
 * only stops watching it, so saying `interrupting…` there told the reader the turn was being stopped when it was not
 * (M52). The signal handler in `start.ts` runs outside the command, so the command's runtime marks the hand-off here,
 * for the command's own lifetime: one process runs one command, and a test process running several starts each from
 * the default.
 */
let handedOff = 0

/** Marks the hand-off until the caller's scope closes (the command ends). */
const handOff = Effect.acquireRelease(
  Effect.sync(() => {
    handedOff += 1
  }),
  () =>
    Effect.sync(() => {
      handedOff -= 1
    }),
)

const text = (): string => (handedOff > 0 ? 'detaching… (Ctrl-C again to quit now)' : 'interrupting… (Ctrl-C again to quit now)')

export const interruptLine = { handOff, text }
