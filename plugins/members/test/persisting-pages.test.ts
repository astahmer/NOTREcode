import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { connect } from '@notrecode/transport/client'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { Deferred, Effect, Fiber, Option, Queue, Ref, Schema } from 'effect'
import { type DeviceRow, type DeviceRows, type PageAccess, pageStore, persistingPages } from '../src/persisted-pages.ts'

const list = defineOperation({
  id: 'messages.list',
  kind: 'query',
  input: Schema.Struct({ thread: Schema.String, order: Schema.optionalKey(Schema.Literal('desc')), cursor: Schema.optionalKey(Schema.Number) }),
  output: Schema.String,
})
const touch = defineOperation({ id: 'messages.touch', kind: 'mutation', input: Schema.Struct({}), output: Schema.Void })
const edit = defineOperation({ id: 'messages.edit', kind: 'mutation', input: Schema.Struct({}), output: Schema.Void, invalidates: ['messages.list'] })

const alice: Authenticated = { participant: { id: 'alice', kind: 'human', installation: 'i1' }, scope: { project: 'p1' } }
const bob: Authenticated = { participant: { id: 'bob', kind: 'human', installation: 'i1' }, scope: { project: 'p1' } }
const tokens = new Map([
  ['alice-token', alice],
  ['bob-token', bob],
])
const kept = { keep: true }
const older = (thread: string, cursor: number) => ({ thread, order: 'desc' as const, cursor })

/** A device in memory: a second client on it is a reloaded tab, a second store on its rows a reloaded page. */
const memoryDevice = (rows = new Map<string, DeviceRow>()) =>
  Effect.gen(function* () {
    const written = yield* Queue.unbounded<void>()
    const device: DeviceRows = {
      get: key => Effect.sync(() => Option.fromNullishOr(rows.get(key))),
      write: options =>
        Effect.andThen(
          Effect.sync(() => {
            for (const row of options.put) rows.set(row.key, row)
            for (const key of options.remove) rows.delete(key)
          }),
          Queue.offer(written, undefined),
        ),
      sizes: Effect.sync(() => Array.from(rows.values(), row => ({ key: row.key, at: row.at, bytes: row.bytes }))),
      clear: Effect.sync(() => rows.clear()),
    }
    // Every thread is Alice's and shared, but the ones the test makes private.
    const privateThreads = new Set<string>()
    const store = yield* pageStore({
      rows: device,
      access: thread => Effect.succeed<PageAccess>({ visibility: privateThreads.has(thread) ? 'private' : 'shared', createdBy: 'alice', enforced: true }),
    })

    return { rows, written, store, privateThreads }
  })

const start = Effect.gen(function* () {
  const reads = yield* Ref.make(0)
  // A `slow` thread answers only once the test opens the gate: a write lands while it is in flight.
  const gate = yield* Deferred.make<void>()
  const arrived = yield* Queue.unbounded<string>()
  const plugin = definePlugin({
    id: 'messages',
    version: '1.0.0',
    operations: [list, touch, edit],
    setup: Effect.succeed([
      contribute(list).impl({
        name: 'impl',
        run: input =>
          Effect.andThen(
            input.thread === 'slow' ? Effect.andThen(Queue.offer(arrived, input.thread), Deferred.await(gate)) : Effect.void,
            Effect.as(
              Ref.update(reads, count => count + 1),
              `page ${input.thread} ${input.cursor ?? 'newest'}`,
            ),
          ),
      }),
      contribute(touch).impl({ name: 'impl', run: () => Effect.void }),
      contribute(edit).impl({ name: 'impl', run: () => Effect.void }),
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: ['messages.list', 'messages.touch', 'messages.edit'], port: 0 }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(tokens)),
  )
  const client = (options: { readonly token: string; readonly store: Effect.Success<ReturnType<typeof pageStore>> }) =>
    Effect.flatMap(connect(server.wsUrl, { token: options.token }), client => persistingPages({ client, store: options.store }))

  return { reads, gate, arrived, client }
})

describe("a thread's older page outlives the tab", () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    // Scrolling back after a reload waited on a busy server for pages the tab had already drawn: they cannot change.
    it.effect('a reloaded tab draws an older page from the device and asks the server for the newest', () =>
      Effect.gen(function* () {
        const t = yield* start
        const device = yield* memoryDevice()
        const first = yield* t.client({ token: 'alice-token', store: device.store })
        for (const page of [older('t', 5), { thread: 't' }]) yield* first.invoke(list, page, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 2)
        yield* Queue.take(device.written)
        assert.strictEqual(device.rows.size, 1, 'only the page below a cursor')

        const reloaded = yield* t.client({ token: 'alice-token', store: device.store })
        assert.strictEqual(yield* reloaded.invoke(list, older('t', 5), kept), 'page t 5')
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'the page below a cursor came from the device')
        yield* reloaded.invoke(list, { thread: 't' }, kept)
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'the newest page is read again')
      }),
    )

    // A scrolling page sends writes that name nothing (`threads.seen`, `docklayout.set`) while it reads older pages.
    it.effect('a page read while a write that names nothing lands is kept, one read while a write naming it lands is not', () =>
      Effect.gen(function* () {
        const t = yield* start
        const device = yield* memoryDevice()
        const client = yield* t.client({ token: 'alice-token', store: device.store })
        const slow = yield* Effect.forkChild(client.invoke(list, older('slow', 5), kept))
        yield* Queue.take(t.arrived)
        yield* client.invoke(touch, {})
        yield* Deferred.succeed(t.gate, undefined)
        yield* Fiber.join(slow)
        yield* Queue.take(device.written)
        assert.strictEqual(device.rows.size, 1, 'kept on the device')

        const gated = yield* start
        const other = yield* memoryDevice()
        const again = yield* gated.client({ token: 'alice-token', store: other.store })
        const edited = yield* Effect.forkChild(again.invoke(list, older('slow', 7), kept))
        yield* Queue.take(gated.arrived)
        yield* again.invoke(edit, {})
        yield* Deferred.succeed(gated.gate, undefined)
        yield* Fiber.join(edited)
        yield* other.store.writeNow
        assert.strictEqual(other.rows.size, 0, 'the device never holds an answer a write naming it raced')
      }),
    )

    it.effect("a page of a thread made private leaves the device once drawn, and another participant never draws Alice's", () =>
      Effect.gen(function* () {
        const t = yield* start
        const device = yield* memoryDevice()
        const first = yield* t.client({ token: 'alice-token', store: device.store })
        yield* first.invoke(list, older('t', 5), kept)
        yield* Queue.take(device.written)

        const asBob = yield* t.client({ token: 'bob-token', store: device.store })
        yield* asBob.invoke(list, older('t', 5), kept)
        assert.strictEqual(yield* Ref.get(t.reads), 2, "alice's page is not bob's")

        const later = yield* memoryDevice(device.rows)
        const reloaded = yield* t.client({ token: 'alice-token', store: later.store })
        later.privateThreads.add('t')
        assert.strictEqual(yield* reloaded.invoke(list, older('t', 5), kept), 'page t 5', 'drawn at once')
        yield* Queue.take(later.written)
        assert.strictEqual(later.rows.size, 0, 'then removed: the thread is private now')
      }),
    )

    it.effect('`invalidate` removes the matching pages from the device', () =>
      Effect.gen(function* () {
        const t = yield* start
        const device = yield* memoryDevice()
        const first = yield* t.client({ token: 'alice-token', store: device.store })
        for (const cursor of [5, 12]) yield* first.invoke(list, older('t', cursor), kept)
        yield* Queue.take(device.written)
        assert.strictEqual(device.rows.size, 2)
        yield* first.invalidate?.({ operations: ['messages.list'], where: { thread: 't', cursor: { above: 10 } } }) ?? Effect.void

        const reloaded = yield* t.client({ token: 'alice-token', store: device.store })
        yield* reloaded.invoke(list, older('t', 5), kept)
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'the page below the change is still on the device')
        yield* reloaded.invoke(list, older('t', 12), kept)
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'the invalidated page is read again')
      }),
    )

    // The sync lead's rule: nothing of the participant stays on a device they signed out of.
    it.effect('`forget` empties the device', () =>
      Effect.gen(function* () {
        const t = yield* start
        const device = yield* memoryDevice()
        const client = yield* t.client({ token: 'alice-token', store: device.store })
        yield* client.invoke(list, older('t', 5), kept)
        yield* Queue.take(device.written)
        yield* client.forget ?? Effect.void
        assert.strictEqual(device.rows.size, 0)
      }),
    )
  })
})
