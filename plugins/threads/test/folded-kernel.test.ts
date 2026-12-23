import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Effect, Queue, Stream } from 'effect'
import { type Message, type MessagePart, type MessagesEvent, messagesList, messagesSend, messagesWatch } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { agent, alice, createThread, database, text } from './harness.ts'

const output = 'a long line of output, '.repeat(200)
const mail = `Message id-1 from claude:\n\n${Array.from({ length: 40 }, (_, index) => `line ${index} ${'of a report '.repeat(6)}`).join('\n')}\n\nAnswer it with agents_send { "replyTo": "id-1" }.`

const parts: ReadonlyArray<MessagePart> = [
  text(mail),
  { _tag: 'ToolCall', callId: 'c1', tool: 'example.read', input: { path: 'notes.txt' } },
  { _tag: 'ToolResult', callId: 'c1', output: { output }, isError: false },
]

const droppedOf = (message: Message | undefined) => message?.parts.map(part => ('dropped' in part ? (part.dropped ?? 0) > 0 : false))

/** The page's view of a thread, asked through the kernel as the web page asks it. */
describe('a folded page through the kernel', () => {
  it.layer(database)(it => {
    it.effect('messages.list folds a page, keeps its words when asked, and answers one message whole to a row that opens', () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin])
        const thread = (yield* createThread(kernel)).id
        const sent = yield* kernel.invoke(messagesSend, { thread, parts }).pipe(withInvocation(agent))

        const folded = yield* kernel.invoke(messagesList, { thread, view: 'page' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(droppedOf(folded.messages[0]), [true, false, true])
        const words = yield* kernel.invoke(messagesList, { thread, view: 'page', texts: 'whole' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(droppedOf(words.messages[0]), [false, false, true])
        assert.deepStrictEqual(words.messages[0]?.parts[0], text(mail))

        const whole = yield* kernel.invoke(messagesList, { thread, cursor: sent.seq - 1, limit: 1 }).pipe(withInvocation(alice))
        assert.deepStrictEqual(whole.messages[0]?.parts, parts)
      }),
    )

    it.effect('messages.watch folds its snapshot, and leaves the words of a message that arrives after it', () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin])
        const thread = (yield* createThread(kernel)).id
        yield* kernel.invoke(messagesSend, { thread, parts }).pipe(withInvocation(agent))
        const events = yield* Queue.unbounded<MessagesEvent>()
        yield* kernel.stream(messagesWatch, { thread, view: 'page' }).pipe(
          Stream.provideService(CurrentInvocation, alice),
          Stream.runForEach(event => Queue.offer(events, event)),
          Effect.forkScoped,
        )

        const snapshot = yield* Queue.take(events)
        assert.deepStrictEqual(snapshot._tag === 'Snapshot' ? droppedOf(snapshot.messages[0]) : snapshot._tag, [true, false, true])

        yield* kernel.invoke(messagesSend, { thread, parts: [text(mail)] }).pipe(withInvocation(agent))
        const delta = yield* Queue.take(events)
        assert.deepStrictEqual(delta._tag === 'Delta' ? delta.message.parts : delta._tag, [text(mail)])
      }).pipe(Effect.scoped),
    )
  })
})
