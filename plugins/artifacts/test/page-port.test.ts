import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { sharedPanelsPlugin } from '@notrecode/shared-panels'
import { sharedPanelsGet } from '@notrecode/shared-panels/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { KernelClient } from '@notrecode/web-plugin/client'
import type { PageStatePort, PageStateValues } from '@notrecode/web-plugin/sandboxed-page'
import { Effect, Exit, Option, Queue, type Schema, Scope, Stream } from 'effect'
import { type Device, makeDevice } from '../../shared-panels/test/device.ts'
import { readersPlugin } from '../../shared-panels/test/readers-plugin.ts'
import { artifactsPut } from '../src/contracts.ts'
import { openPagePort } from '../src/ui/page-port.ts'
import { alice, artifactsKernel, scratch } from './harness.ts'

const page = (options: { readonly name?: string; readonly continues?: boolean; readonly body?: string } = {}) =>
  `<!doctype html><html><head><meta name="notre-page" content="${options.name ?? 'trip'}"${options.continues === true ? ' data-continues' : ''}></head><body>${options.body ?? 'checklist'}</body></html>`

const store = (kernel: KernelShape, thread: string, text: string) =>
  kernel.invoke(artifactsPut, { text, mediaType: 'text/html', thread }).pipe(
    withInvocation(alice),
    Effect.map(stored => stored.id),
  )

/** A thread with one page in it. */
const trip = Effect.gen(function* () {
  const kernel = yield* artifactsKernel({ scratch: yield* scratch, providers: [sharedPanelsPlugin(), readersPlugin] })
  const { id: thread } = yield* kernel.invoke(threadsCreate, { title: 'Trip' }).pipe(withInvocation(alice))

  return { kernel, thread, artifact: yield* store(kernel, thread, page()) }
})

/** The port of one card on a device. */
const open = Effect.fnUntraced(function* (device: Device, at: { readonly thread: string; readonly artifact: string }) {
  const scope = yield* Effect.acquireRelease(Scope.make(), made => Scope.close(made, Exit.void))
  const { port, notice } = yield* openPagePort(at).pipe(Effect.provideService(KernelClient, device.client), Scope.provide(scope))

  return {
    port,
    /** Waits until the notice is one of these, and returns it. */
    notice: (test: (text: string | null) => boolean) => Effect.map(Stream.runHead(Stream.filter(notice, test)), Option.getOrThrow),
    close: Scope.close(scope, Exit.void),
  }
})

/** The page in a frame: it asks, sets and keeps what it was posted. */
const makeFrame = Effect.fnUntraced(function* (port: PageStatePort) {
  const inbox = yield* Queue.unbounded<PageStateValues>()

  const posted: Array<PageStateValues> = []
  const { receive, detach } = port.attach(message => {
    posted.push(message)
    Queue.offerUnsafe(inbox, message)
  })
  let n = 0
  return {
    posted,
    detach,
    receive,
    ask: () => receive({ type: 'notre.state-on' }),
    set: (key: string, value: Schema.Json, pressed = true, at = posted.at(-1)?.post ?? 0) =>
      receive({ type: 'notre.state-set', n: ++n, key, value, pressed, at }),
    /** Waits for the first message from here on that passes. */
    gets: (test: (message: PageStateValues) => boolean) => Queue.take(inbox).pipe(Effect.repeat({ until: test })),
  }
})
const any = () => true

/** A frame whose page has its first values. */
const openFrame = Effect.fnUntraced(function* (port: PageStatePort) {
  const frame = yield* makeFrame(port)
  frame.ask()
  yield* frame.gets(any)

  return frame
})

/** What the server holds for the pages of a thread, by page name. */
const saved = (kernel: KernelShape, thread: string) =>
  kernel.invoke(sharedPanelsGet, { thread, kind: 'page' }).pipe(
    withInvocation(alice),
    Effect.map(({ panels }) => Object.fromEntries(panels.map(each => [each.panel, each.values]))),
  )

const run = <A, E>(test: Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) => test.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('the port of a page', () => {
  it.live('brings a set to the frame of another device, and to a port opened afterwards', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const one = yield* openFrame((yield* open(yield* makeDevice(kernel), at)).port)
        const two = yield* makeDevice(kernel, { as: human('bob') })
        const other = yield* openFrame((yield* open(two, at)).port)
        one.set('done/passport', true)
        yield* other.gets(({ values }) => values['done/passport'] === true)

        const late = yield* openFrame((yield* open(yield* makeDevice(kernel, { as: human('carol') }), at)).port)
        assert.deepStrictEqual(late.posted[0], { type: 'notre.state-values', post: 1, seen: 0, values: { 'done/passport': true } })
      }),
    ),
  )

  it.live('posts nothing before the page asks, and ignores a set made before its first values', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const { port } = yield* open(yield* makeDevice(kernel), at)
        const asking = yield* openFrame(port)
        const silent = yield* makeFrame(port)
        silent.set('early', 1)
        asking.set('count', 1)
        yield* asking.gets(({ values }) => values['count'] === 1)
        assert.deepStrictEqual(silent.posted, [])
        silent.ask()
        assert.deepStrictEqual(yield* silent.gets(any), { type: 'notre.state-values', post: 1, seen: 0, values: { count: 1 } })
        silent.set('late', 1)
        const { values } = yield* silent.gets(message => message.seen === 2)
        assert.deepStrictEqual(values, { count: 1, late: 1 })
      }),
    ),
  )

  it.live('never says a set was seen beside the value from before it', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const one = yield* openFrame((yield* open(yield* makeDevice(kernel), at)).port)
        const other = yield* openFrame((yield* open(yield* makeDevice(kernel, { as: human('bob') }), at)).port)
        // Each set changes the values while the change before it is still being told.
        for (let count = 1; count <= 20; count++) one.set('count', count)
        yield* other.gets(({ values }) => values['count'] === 20)
        other.set('after', true)
        yield* one.gets(({ values }) => values['after'] === true)
        for (const { seen, values } of one.posted) assert.strictEqual(values['count'] ?? 0, seen)
      }),
    ),
  )

  it.live('handles each set once, and takes nothing but its key and value from the page', () =>
    run(
      Effect.gen(function* () {
        const { kernel, thread, artifact } = yield* trip
        const packing = yield* store(kernel, thread, page({ name: 'packing', body: 'bags' }))
        const one = yield* openFrame((yield* open(yield* makeDevice(kernel), { thread, artifact })).port)
        const other = yield* openFrame((yield* open(yield* makeDevice(kernel, { as: human('bob') }), { thread, artifact })).port)
        const message = { type: 'notre.state-set', pressed: true, at: 1 }
        one.receive({ ...message, n: 1, key: 'a', value: 1 })
        one.receive({ ...message, n: 1, key: 'a', value: 2 })
        one.receive({ ...message, type: 'notre.other', n: 2, key: 'a', value: 3 })
        one.receive({ ...message, n: 2, key: 'b', value: 1, page: 'packing', panel: 'packing', thread: 'elsewhere', kind: 'counter', id: packing })
        const { values } = yield* other.gets(got => got.values['b'] === 1)
        assert.deepStrictEqual(values, { a: 1, b: 1 })
        assert.deepStrictEqual(yield* saved(kernel, thread), { trip: { a: 1, b: 1 } })
      }),
    ),
  )

  it.live('holds what a frame set just before it went when the next frame asks', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const { port } = yield* open(yield* makeDevice(kernel), at)
        const inline = yield* openFrame(port)
        const before = inline.posted.length
        inline.set('done/passport', true)
        inline.detach()
        const full = yield* openFrame(port)
        assert.deepStrictEqual(full.posted[0], { type: 'notre.state-values', post: 1, seen: 0, values: { 'done/passport': true } })
        full.set('done/tickets', true)
        yield* full.gets(({ seen }) => seen === 1)
        assert.lengthOf(inline.posted, before)
      }),
    ),
  )

  it.live('saves a set made right before the card closes', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const card = yield* open(yield* makeDevice(kernel), at)
        const frame = yield* openFrame(card.port)
        const other = yield* openFrame((yield* open(yield* makeDevice(kernel, { as: human('bob') }), at)).port)
        frame.set('done/passport', true)
        yield* card.close
        yield* other.gets(({ values }) => values['done/passport'] === true)
        assert.deepStrictEqual(yield* saved(kernel, at.thread), { trip: { 'done/passport': true } })
      }),
    ),
  )

  it.live('does not take an unpressed set based on an older post, and posts the newer value again', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const frame = yield* openFrame((yield* open(yield* makeDevice(kernel), at)).port)
        const other = yield* openFrame((yield* open(yield* makeDevice(kernel, { as: human('bob') }), at)).port)
        other.set('a', 5)
        yield* frame.gets(({ post, values }) => post === 2 && values['a'] === 5)
        frame.set('a', 1, false, 1)
        const again = yield* frame.gets(({ post, seen }) => seen === 1 && post >= 3)
        assert.deepStrictEqual(again.values, { a: 5 })
        assert.deepStrictEqual(yield* saved(kernel, at.thread), { trip: { a: 5 } })
      }),
    ),
  )

  it.live('takes a pressed set made after a newer post even when it was based on an older one', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const frame = yield* openFrame((yield* open(yield* makeDevice(kernel), at)).port)
        const other = yield* openFrame((yield* open(yield* makeDevice(kernel, { as: human('bob') }), at)).port)
        other.set('a', 5)
        yield* frame.gets(({ post, values }) => post === 2 && values['a'] === 5)
        frame.set('a', 1, true, 1)
        yield* frame.gets(({ seen, values }) => seen === 1 && values['a'] === 1)
        yield* other.gets(({ values }) => values['a'] === 1)
        assert.deepStrictEqual(yield* saved(kernel, at.thread), { trip: { a: 1 } })
      }),
    ),
  )

  it.live('keeps the second of two unpressed sets of one key made in a row', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const frame = yield* openFrame((yield* open(yield* makeDevice(kernel), at)).port)
        frame.set('a', 1, false, 1)
        frame.set('a', 2, false, 1)
        const { values } = yield* frame.gets(({ seen }) => seen === 2)
        assert.deepStrictEqual(values, { a: 2 })
        assert.deepStrictEqual(yield* saved(kernel, at.thread), { trip: { a: 2 } })
      }),
    ),
  )
})

describe('the notice of a page', () => {
  it.live('says that a newer version is below, and the next set stays in the window', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const device = yield* makeDevice(kernel)
        const card = yield* open(device, at)
        const frame = yield* openFrame(card.port)
        assert.isNull(yield* card.notice(any))
        yield* store(kernel, at.thread, page({ continues: true, body: 'second' }))
        assert.include(yield* card.notice(text => text !== null), 'A newer version of this page is below')
        frame.set('done/passport', true)
        const { values } = yield* frame.gets(({ seen }) => seen === 1)
        assert.deepStrictEqual(values, { 'done/passport': true })
        assert.deepStrictEqual(device.sent, [])
      }),
    ),
  )

  it.live('says to a person who may only read that nothing is saved, and still shows their set', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const device = yield* makeDevice(kernel, { as: human('reader') })
        const card = yield* open(device, at)
        const frame = yield* openFrame(card.port)
        frame.set('total', 3, false)
        assert.include(yield* card.notice(text => text !== null), 'you can read this thread, but not write in it')
        const { values } = yield* frame.gets(({ seen }) => seen === 1)
        assert.deepStrictEqual(values, { total: 3 })
        assert.deepStrictEqual(device.sent, [])
      }),
    ),
  )

  it.live('says what to do when the thread knows no such page', () =>
    run(
      Effect.gen(function* () {
        const { kernel, thread } = yield* trip
        const unnamed = yield* store(kernel, thread, page({ name: '' }))
        const card = yield* open(yield* makeDevice(kernel), { thread, artifact: unnamed })
        assert.strictEqual(
          yield* card.notice(text => text !== null),
          'Changes on this page are not saved: the thread does not know it as a page that keeps them. Ask the agent to store it again.',
        )
      }),
    ),
  )

  it.live('stands for a page drawn without its scripts, before any other, until a frame attaches again', () =>
    run(
      Effect.gen(function* () {
        const { kernel, ...at } = yield* trip
        const card = yield* open(yield* makeDevice(kernel), at)
        yield* store(kernel, at.thread, page({ continues: true, body: 'second' }))
        yield* card.notice(text => text?.includes('newer version') === true)
        card.port.withoutScripts()
        assert.strictEqual(
          yield* card.notice(text => text?.includes('scripts') === true),
          'Changes on this page are not saved: its scripts could not run here. Reload the page to try again.',
        )
        yield* makeFrame(card.port)
        yield* card.notice(text => text?.includes('newer version') === true)
      }),
    ),
  )
})
