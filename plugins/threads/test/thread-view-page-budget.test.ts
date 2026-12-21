// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import { type Message, type MessagesEvent, messagesList, messagesSend, messagesWatch, threadsCreate } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { openThread, Recording, type ThreadViewModel, ThreadViewMessage, ThreadViewPart } from '../src/ui/thread-view-part.ts'

/**
 * S5 of plans/work/web-sync-engine.md, "compact projection": tool payload bodies above a byte bound are dropped from the
 * page and fetched when the person opens the call. A cold open of a thread whose newest page holds 8 tool results of
 * 24 kB each carried 232.6 kB on the scratch recording, against a 150 kB budget for the page answer.
 *
 * A real kernel behind a real socket server and client, opened through the view's own subscription: the page answer is
 * measured where it costs, on the wire.
 */

const alice = human('alice')
const token: Authenticated = { participant: alice.participant, scope: {} }
const asAlice: Invocation = { participant: alice.participant, scope: {}, correlationId: 'corr-seed' }

const database = temporaryDatabase('page-budget.db')

/** A file body of `bytes` bytes: what a read of a long file answers with. */
const body = (index: number, bytes: number) => {
  const line = `export const value${index} = ${index}\n`

  return `${line.repeat(Math.ceil(bytes / line.length))}// result ${index}\n`.slice(0, bytes)
}

const bodyBytes = 24_000
const messages = 500
/** Every tenth message carries a large tool result, so the newest page holds eight of them. */
const largeEvery = messages / 50

const encoder = new TextEncoder()

/** The bytes one element costs on the wire: the transport frames the encoded output, JSON. */
const bytesOf = (event: MessagesEvent) => encoder.encode(JSON.stringify(Schema.encodeSync(Schema.toCodecJson(messagesWatch.output))(event))).length

/** The first message event the view's own `messages.watch` stream receives, with the bytes it cost on the wire. */
const firstMessage = (model: ThreadViewModel, client: TransportClient) =>
  Effect.gen(function* () {
    const stream = Recording.streams(model).find(entry => entry.operation === messagesWatch.id)?.stream
    if (stream === undefined) return yield* Effect.die('the view subscribes to no messages.watch')
    const head = yield* Stream.runHead(stream).pipe(Effect.provideService(KernelClient, KernelClient.of(client)))
    if (head._tag === 'None') return yield* Effect.die('the view received no first element')
    const message = head.value
    if (message._tag !== 'ReceivedMessages') return yield* Effect.die(`the first element is ${message._tag}, not a message event`)

    return { message, event: message.event, bytes: bytesOf(message.event) }
  })

/** The tool result each message of a page carries, as the bytes its own JSON costs. */
const toolResults = (page: ReadonlyArray<Message>) =>
  page.flatMap(message =>
    message.parts.flatMap(part =>
      part._tag === 'ToolResult' ? [{ seq: message.seq, part: 'output' as const, bytes: JSON.stringify(part.output).length, dropped: part.dropped }] : [],
    ),
  )

describe('the page a thread tab opens on', () => {
  it.effect(
    'carries no tool body over the bound, and reads the one the person opens whole',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin])
        const thread = (yield* kernel.invoke(threadsCreate, { title: 'Seeded 500' }).pipe(withInvocation(asAlice))).id
        yield* Effect.forEach(
          Array.from({ length: messages }, (_, index) => index),
          index =>
            kernel
              .invoke(messagesSend, {
                thread,
                parts:
                  index % largeEvery === 0
                    ? [
                        { _tag: 'Text', text: `Reading module ${index}.` },
                        { _tag: 'ToolCall', callId: `call-${index}`, tool: 'fs.read', input: { path: `/src/module-${index}.ts` } },
                        { _tag: 'ToolResult', callId: `call-${index}`, output: body(index, bodyBytes), isError: false },
                      ]
                    : [
                        { _tag: 'Text', text: `Reading module ${index}.` },
                        { _tag: 'ToolCall', callId: `call-${index}`, tool: 'fs.list', input: { path: `/src/${index}` } },
                        { _tag: 'ToolResult', callId: `call-${index}`, output: `module-${index}.ts\n`, isError: false },
                      ],
              })
              .pipe(withInvocation(asAlice)),
          { concurrency: 1 },
        )

        const server = yield* serve({ expose: [messagesWatch.id, messagesList.id], port: 0 }).pipe(
          Effect.provideService(Kernel, kernel),
          Effect.provide(layerStaticTokens(new Map([['alice-token', token]]))),
        )
        const client = yield* connect(server.wsUrl, { token: 'alice-token' })

        // Five cold opens of the same thread: a page answer is what one of them costs. Each mount is its own open (the
        // tab collection counts them), so the transport keeps no stream the next one would be answered from.
        const coldOpen = (index: number) => openThread({ ...ThreadViewPart.init().model, opened: index * 2, recent: [] }, thread, 'Seeded 500', undefined)
        const opens = yield* Effect.forEach(
          Array.from({ length: 5 }, (_, index) => index),
          index => firstMessage(coldOpen(index), client),
          {
            concurrency: 1,
          },
        )
        const page = opens[0]?.event
        assert.strictEqual(page?._tag, 'Snapshot')
        const arrived = page?._tag === 'Snapshot' ? page.messages : []
        assert.lengthOf(arrived, 80, 'the newest page is 80 messages')

        const p95 = opens.map(open => open.bytes).toSorted((left, right) => left - right)[Math.ceil(opens.length * 0.95) - 1] ?? Number.NaN
        assert.isAtMost(p95, 150_000, `the page answer costs ${Math.round(p95 / 100) / 10} kB`)

        // Eight of the page's tool results came from a 24 kB body: each is cut, and each says how much it left out.
        const cut = toolResults(arrived).filter(result => result.dropped !== undefined)
        assert.lengthOf(cut, 8, 'the bodies over the bound are dropped from the page')
        assert.isTrue(
          cut.every(result => result.bytes <= 2_100),
          `a dropped body keeps only what a page can afford (${Math.max(...cut.map(result => result.bytes))} B)`,
        )
        assert.isTrue(
          cut.every(result => (result.dropped ?? 0) >= bodyBytes - 2_100),
          'and counts the bytes it left out, so the row can say what it is missing',
        )

        // The person opens the large call: the view reads that one message, and the read answers the body whole.
        const large = arrived.find(message => message.parts.some(part => part._tag === 'ToolResult' && part.dropped !== undefined))
        assert.isDefined(large, 'the page holds the call it dropped the body of')
        if (large === undefined) return yield* Effect.die('no large tool result in the page')
        const callId = large.parts.flatMap(part => (part._tag === 'ToolResult' ? [part.callId] : []))[0] ?? ''
        const drawn = coldOpen(9)
        const loaded = ThreadViewPart.update(drawn, opens[0] === undefined ? ThreadViewMessage.Failed({ message: 'no page' }) : opens[0].message)
        const step = ThreadViewPart.update(loaded.model, ThreadViewMessage.ToggledTool({ callId }))
        const read = step.commands.find(command => command.name === 'LoadMessage')
        assert.isDefined(read, 'opening a call whose body the page left out reads that message')
        assert.include(JSON.stringify(read), `"seq":${large.seq}`, 'the one message it belongs to')

        const whole = yield* client.invoke(messagesList, { thread, order: 'desc', cursor: large.seq + 1, limit: 1 })
        const readBody = whole.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolResult' ? [part.output] : [])))[0]
        assert.strictEqual(typeof readBody === 'string' ? readBody.length : 0, bodyBytes, 'and the read answers the body whole')
      }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
    120_000,
  )
})
