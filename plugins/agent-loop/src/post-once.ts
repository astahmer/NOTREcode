import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type MessagePart, messagesList, messagesSend } from '@notrecode/threads/contracts'
import { Effect } from 'effect'

/**
 * Posts a message once per `key`: the key is the message's correlation id, so a step re-run after a crash finds the
 * message it already posted instead of posting it twice. The store looks the key up, so a step finds its message however
 * many newer ones arrived since (a busy thread, a long tool loop).
 *
 * `once` names what the message was made from when another run may post it too: the store keeps one message per value, and
 * the caller that comes second gets the other run's message back (its `correlationId` is not `key`). The write itself looks
 * that value up, so the key is not looked up before it: a CLI turn asked for each line it posts and found nothing.
 */
export const postOnce = Effect.fn('post once')(function* (input: {
  readonly threadId: string
  readonly parts: readonly [MessagePart, ...Array<MessagePart>]
  readonly key: string
  readonly once?: string | undefined
  readonly as: Invocation
}) {
  const kernel = yield* Kernel
  if (input.once === undefined) {
    const posted = yield* kernel.invoke(messagesList, { thread: input.threadId, correlationId: input.key, order: 'desc', limit: 1 })
    const existing = posted.messages[0]
    if (existing) return existing
  }

  return yield* kernel
    .invoke(messagesSend, { thread: input.threadId, parts: input.parts, ...(input.once === undefined ? {} : { once: input.once }) })
    .pipe(withInvocation({ ...input.as, correlationId: input.key }))
})
