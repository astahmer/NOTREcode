import { Effect, Option, Schema } from 'effect'
import { deviceStore } from './device-store.ts'

/**
 * How foldable rows above the composer (`[data-part="thread-status"]`) unwrap (`web.stackUnwrap`):
 * - `downward` (default): children open below the parent row.
 * - `upward`: children open above the parent row so the pointer stays on the parent.
 *
 * Writes `data-stack-unwrap` on the root element, which `stack-card.ts` and `message-queue.ts` read via
 * `:root[data-stack-unwrap="upward"]`.
 */
export const StackUnwrapDirection = Schema.Literals(['downward', 'upward'])
export type StackUnwrapDirection = typeof StackUnwrapDirection.Type

const decodeDirection = Schema.decodeUnknownOption(StackUnwrapDirection)

/** What this browser wore last: applied before the first settings read so the stack does not flip after paint. */
const stackUnwrapStore = deviceStore('notrecode.stackUnwrap', StackUnwrapDirection, 'downward')

const wear = (direction: StackUnwrapDirection) =>
  Effect.sync(() => {
    document.documentElement.setAttribute('data-stack-unwrap', direction)
    stackUnwrapStore.write(direction)
    return direction
  })

export const StackUnwrap = {
  /** What this browser wore last. */
  remembered: stackUnwrapStore.read,
  /** A setting's value as a direction; anything else, unset included, is none, which wears `downward`. */
  decode: decodeDirection,
  /** Wears the direction a setting names, `downward` when it names none. */
  follow: (direction: Option.Option<StackUnwrapDirection>) => wear(Option.getOrElse(direction, () => 'downward' as const)),
  /** Wears a direction on the open page. */
  set: wear,
}
