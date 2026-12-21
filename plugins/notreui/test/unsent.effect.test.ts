import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { threadsPlugin } from '@notrecode/threads'
import { type MessagePart, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { CardKey } from '../src/card-key.ts'
import { notreuiStatePut, replyPartKind } from '../src/contracts.ts'
import { notreuiPlugin } from '../src/plugin.ts'

/**
 * What a person set on a card and never sent reaches the agent with their next own message: the card closes on that
 * message, so this is the agent's only chance to see it.
 */

const alice = human('alice')
const bot = agent('bot')

const texts = (parts: ReadonlyArray<MessagePart>) => parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))

describe('notreui unsent card state', () => {
  it.effect('rides along with the person`s next own message, once, and only for cards they changed', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, notreuiPlugin()])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'booking' }).pipe(withInvocation(alice))
      const send = (text: string, extra: ReadonlyArray<MessagePart> = []) =>
        kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }, ...extra] }).pipe(withInvocation(alice))
      yield* send('Book me a table')
      const booking = 'root = Card("Book seats", [Stepper("Seats", $n, 1, 8), Toggle("Kids", $kids)])\n$kids = false'
      const other = 'root = Card("Untouched", [Toggle("Wifi", $wifi)])\n$wifi = true'
      yield* kernel
        .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `Here.\n\n<!--notreui\n${booking}\n-->\n\n<!--notreui\n${other}\n-->` }] })
        .pipe(withInvocation(bot))
      const put = (program: string, vars: Record<string, number | boolean>, initials: Record<string, number | boolean>) =>
        Effect.flatMap(CardKey.of(program, null), cardKey =>
          kernel.invoke(notreuiStatePut, { threadId: thread.id, cardKey, expectedRevision: 0, card: { vars, initials } }).pipe(withInvocation(alice)),
        )
      yield* put(booking, { n: 3, kids: false }, { n: 1, kids: false })
      yield* put(other, { wifi: true }, { wifi: true })

      const viaCard = yield* send('Booking seats: 3', [{ _tag: 'Extension', kind: replyPartKind, data: {} }])
      assert.deepStrictEqual(texts(viaCard.parts), ['Booking seats: 3'], 'a card`s own reply carries nothing more')

      const first = yield* send('Actually, wait')
      assert.deepStrictEqual(texts(first.parts), ['Actually, wait', '[NOTREui card "Book seats", changed but not sent: n = 3]'])
      assert.isTrue(
        first.parts.some(part => part._tag === 'Text' && part.audience === 'agent'),
        'the line is for the agent, not the bubble',
      )

      const second = yield* send('Still thinking')
      assert.deepStrictEqual(texts(second.parts), ['Still thinking'], 'the card closed with the first message')
    }).pipe(Effect.scoped, Effect.provide(temporaryDatabase('notreui-unsent.db')), Effect.provide(NodeServices.layer)),
  )
})
