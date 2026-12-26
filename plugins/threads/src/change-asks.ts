import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ProposedChange } from '@notrecode/kernel/errors'
import { Clock, Effect } from 'effect'
import { threadsAncestry } from './ancestry-contracts.ts'
import { messagesList } from './follow-contracts.ts'

/** Where a "no" is kept: the store of the standing answers (`makeApprovalGrants`), which outlives the server. */
interface Refusals {
  readonly find: (key: string) => Effect.Effect<string | undefined>
  readonly keep: (key: string, value: string) => Effect.Effect<void>
}

/** Read as the process: an agent that may not list the thread above it must not find its "no" gone. */
const reader = { participant: { id: 'change-asks', kind: 'service' as const }, scope: {}, correlationId: 'change-asks' }

/** The thread a person started and every agent below it was started from: a "no" there holds for all of them. */
const topOf = Effect.fn('change ask top thread')(function* (threadId: string) {
  const { ancestors } = yield* (yield* Kernel).invoke(threadsAncestry, { threadId }).pipe(withInvocation(reader))

  return ancestors.at(-1)?.threadId ?? threadId
})

const keyOf = (top: string, target: string) => ['change refused', top, target].join('\u0000')

/** Whether a person wrote in the thread after `at`. */
const wroteAfter = Effect.fn('change ask person wrote')(function* (threadId: string, at: number) {
  const { messages } = yield* (yield* Kernel)
    .invoke(messagesList, { thread: threadId, author: 'human', order: 'desc', limit: 1, view: 'authors' })
    .pipe(withInvocation(reader))

  return messages.some(message => message.at > at)
})

/**
 * A person's "no" to a change an agent asked for (`ProposedChange`). It holds for the agent that asked and for every
 * agent started from the same thread, so none of them can put the same card up again before the person has written.
 */
export class ChangeAsks {
  /** What the agent is told instead of a new card, or `undefined` when it may ask. */
  static readonly refusal = (options: { readonly refusals: Refusals; readonly threadId: string; readonly change: ProposedChange }) =>
    Effect.gen(function* () {
      const top = yield* topOf(options.threadId)
      const refusedAt = yield* options.refusals.find(keyOf(top, options.change.target))
      if (refusedAt === undefined) return undefined
      const at = Number(refusedAt)
      const wrote = yield* Effect.forEach(new Set([top, options.threadId]), thread => wroteAfter(thread, at))

      return wrote.includes(true)
        ? undefined
        : `a person already said no to this change ("${options.change.title}"); do not ask again before they have written to you`
    }).pipe(
      Effect.catchCause(cause =>
        Effect.as(
          Effect.logWarning('whether a person already refused this change could not be read; it is not asked', cause),
          `whether a person already said no to this change ("${options.change.title}") could not be read, so it was not asked; go on without it`,
        ),
      ),
    )

  /** Keeps the "no". */
  static readonly refused = (options: { readonly refusals: Refusals; readonly threadId: string; readonly change: ProposedChange }) =>
    Effect.gen(function* () {
      const top = yield* topOf(options.threadId)
      yield* options.refusals.keep(keyOf(top, options.change.target), String(yield* Clock.currentTimeMillis))
    }).pipe(Effect.catchCause(cause => Effect.logWarning('a refused change could not be kept; the agent may ask for it again', cause)))
}
