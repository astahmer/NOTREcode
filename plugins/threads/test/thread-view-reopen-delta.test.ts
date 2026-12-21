// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Ref, Schema, Stream } from 'effect'
import { type MessagesEvent, messagesList, messagesSend, messagesWatch, threadsCreate } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { openThread, Recording, type ThreadViewModel, ThreadViewPart } from '../src/ui/thread-view-part.ts'

/**
 * S5 of plans/work/web-sync-engine.md, "thread open by delta": a thread tab that comes back to a thread it drew a moment
 * ago keeps that page with its `seq` and asks `messages.watch` only for what came after it. Today every mount opens
 * `{ tail: 80 }`, so the seeded 500-message thread cost 232.6 kB per reopen on the scratch recording — a page the tab
 * already held — against a 5 kB target.
 *
 * A real kernel behind a real socket server and client, driven through the view's own open, its own subscription and its
 * own update: nothing here stands in for the kernel, the transport or the kept page.
 */

const alice = human('alice')
const token: Authenticated = { participant: alice.participant, scope: {} }
const asAlice: Invocation = { participant: alice.participant, scope: {}, correlationId: 'corr-seed' }

const database = temporaryDatabase('reopen-delta.db')

/** What the socket was asked, in call order: the input the transport carried, not what the page meant to send. */
const askedEveryCall = (calls: Ref.Ref<ReadonlyArray<{ readonly operation: string; readonly input: unknown }>>) =>
  definePlugin({
    id: 'asked-calls',
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([
      contribute(messagesWatch).observe({
        name: 'messages.watch',
        tap: event => (event._tag === 'Started' ? Ref.update(calls, seen => [...seen, { operation: messagesWatch.id, input: event.input }]) : Effect.void),
      }),
      contribute(messagesList).observe({
        name: 'messages.list',
        tap: event => (event._tag === 'Started' ? Ref.update(calls, seen => [...seen, { operation: messagesList.id, input: event.input }]) : Effect.void),
      }),
    ]),
  })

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

/** One message of the seeded history: text, a tool call and its result, the shape a real turn has. */
const seeded = (index: number) => ({
  parts: [
    { _tag: 'Text' as const, text: `Reading module ${index}.` },
    { _tag: 'ToolCall' as const, callId: `call-${index}`, tool: 'fs.read', input: { path: `/src/module-${index}.ts` } },
    { _tag: 'ToolResult' as const, callId: `call-${index}`, output: 'export const value = 1\n'.repeat(40), isError: false },
  ],
})

describe('reopening a thread tab', () => {
  it.effect('keeps the page it drew and asks messages.watch only for what came after it', () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<{ readonly operation: string; readonly input: unknown }>>([])
      const kernel = yield* makeKernelWithBus([threadsPlugin, askedEveryCall(calls)])
      const thread = (yield* kernel.invoke(threadsCreate, { title: 'Seeded 500' }).pipe(withInvocation(asAlice))).id
      yield* Effect.forEach(
        Array.from({ length: 500 }, (_, index) => index),
        index => kernel.invoke(messagesSend, { thread, ...seeded(index) }).pipe(withInvocation(asAlice)),
        { concurrency: 1 },
      )

      const server = yield* serve({ expose: [messagesWatch.id, messagesList.id], port: 0 }).pipe(
        Effect.provideService(Kernel, kernel),
        Effect.provide(layerStaticTokens(new Map([['alice-token', token]]))),
      )
      const client = yield* connect(server.wsUrl, { token: 'alice-token' })

      // A tab opens the thread: the watch's bounded snapshot, read once.
      const opened = openThread(ThreadViewPart.init().model, thread, 'Seeded 500', undefined)
      const cold = yield* firstMessage(opened, client)
      assert.strictEqual(cold.event._tag, 'Snapshot')
      const drawn = ThreadViewPart.update(opened, cold.message)
      assert.lengthOf(drawn.model.messages, 80, 'the page is the newest 80 messages')

      // The person opens another thread, then this one again: the tab comes back to the page it drew.
      const left = openThread(drawn.model, 'another-thread', 'Another', undefined)
      const reopened = openThread(left, thread, 'Seeded 500', undefined)
      assert.lengthOf(reopened.messages, 80, 'the cached page is drawn at once')

      const before = (yield* Ref.get(calls)).length
      const back = yield* firstMessage(reopened, client)
      const askedSince = (yield* Ref.get(calls)).slice(before)

      assert.isAtMost(back.bytes, 5_000, `the reopen costs ${Math.round(back.bytes / 100) / 10} kB, not the page again`)
      assert.deepEqual(
        askedSince.map(call => call.operation),
        [messagesWatch.id],
        'the reopen asks for no page: what the tab holds is not read again',
      )
      assert.deepEqual(askedSince[0]?.input, { thread, cursor: 500, view: 'page' }, 'and asks only for what came after the page it has')
      assert.deepEqual(back.event, { _tag: 'Snapshot', thread, messages: [], cursor: 500 }, 'which is nothing, the thread having no newer message')
      assert.strictEqual(reopened.earlier, 421, 'and the kept page keeps the boundary it has, so older pages still page back')
    }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
  )

  // A thread shorter than a page is entirely held, so a reopen has nothing left to page back to: saying otherwise drew
  // the "load earlier" line on a page that starts at the thread's first message, and the line's own read answered nothing
  // (2 × 66 B of `messages.list` per minute on the scratch recording, all of it a page the tab already held).
  it.effect('leaves nothing to page back to when the kept page starts at the thread’s first message', () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<{ readonly operation: string; readonly input: unknown }>>([])
      const kernel = yield* makeKernelWithBus([threadsPlugin, askedEveryCall(calls)])
      const thread = (yield* kernel.invoke(threadsCreate, { title: 'Short' }).pipe(withInvocation(asAlice))).id
      yield* Effect.forEach(
        Array.from({ length: 6 }, (_, index) => index),
        index => kernel.invoke(messagesSend, { thread, ...seeded(index) }).pipe(withInvocation(asAlice)),
        { concurrency: 1 },
      )
      const server = yield* serve({ expose: [messagesWatch.id, messagesList.id], port: 0 }).pipe(
        Effect.provideService(Kernel, kernel),
        Effect.provide(layerStaticTokens(new Map([['alice-token', token]]))),
      )
      const client = yield* connect(server.wsUrl, { token: 'alice-token' })

      const opened = openThread({ ...ThreadViewPart.init().model, opened: 0 }, thread, 'Short', undefined)
      const cold = yield* firstMessage(opened, client)
      const drawn = ThreadViewPart.update(opened, cold.message)
      assert.lengthOf(drawn.model.messages, 6, 'the page is the whole thread')
      assert.isNull(drawn.model.earlier, 'which starts at its first message')

      const left = openThread(drawn.model, 'another-thread', 'Another', undefined)
      const reopened = openThread(left, thread, 'Short', undefined)
      assert.isNull(reopened.earlier, 'the kept page still starts at the first message, so nothing is left to read back')

      const before = (yield* Ref.get(calls)).length
      const back = yield* firstMessage(reopened, client)
      assert.deepEqual(
        (yield* Ref.get(calls)).slice(before).map(call => call.operation),
        [messagesWatch.id],
        'and the reopen reads no page at all',
      )
      assert.deepEqual(back.event, { _tag: 'Snapshot', thread, messages: [], cursor: 6 })
    }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
  )
})
