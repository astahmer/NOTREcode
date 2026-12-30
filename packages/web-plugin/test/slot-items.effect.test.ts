// @vitest-environment happy-dom
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { UiSchema } from '@effect/ui'
import { Effect, Fiber, Option, Schema, Stream } from 'effect'
import { KernelClient } from '../src/client.ts'
import { HintActions } from '../src/hint-actions.ts'
import { IslandEvents, type IslandModule } from '../src/island.ts'
import { PageParts } from '../src/page-part.ts'
import { pageSlots, slotSource } from '../src/page-sources.ts'
import { markdownNodes } from '../src/markdown.ts'
import { slotItems } from '../src/slot-items.ts'
import { runAsks } from '../src/shell-channel.ts'
import { type ToastInput, toasts } from '../src/toast.ts'

const appeared = (element: Element, selector: string) =>
  Effect.callback<Element>(resume => {
    const found = element.querySelector(selector)
    if (found !== null) return resume(Effect.succeed(found))
    const observer = new MutationObserver(() => {
      const match = element.querySelector(selector)
      if (match === null) return
      observer.disconnect()
      resume(Effect.succeed(match))
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true })
    return Effect.sync(() => observer.disconnect())
  })

const body: IslandModule = {
  component: Html.component({ name: 'LoadedBody', model: Schema.String, message: Schema.Never, events: IslandEvents }).make({
    init: $ => $.set('loaded'),
    update: {},
    view: h => h.p.attr('data-loaded', '').children('loaded'),
  }),
  events: IslandEvents,
}

/** The page connection the slot's items run on; neither body here calls it. */
const idleClient = KernelClient.of({
  participant: { id: 'alice', kind: 'human' },
  invoke: () => Effect.die('no slot body here calls an operation'),
  invokeById: () => Effect.die('no slot body here calls an operation'),
  stream: () => Stream.die('no slot body here follows a watch'),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

const Host = Html.component({ name: 'SlotHost', model: Schema.String, message: Schema.Never }).make({
  init: $ => $.set(''),
  update: {},
  view: h =>
    h.div.children(
      ...slotItems(h, { slot: 'test.slot', params: {}, key: 'test', pending: () => h.p.attr('data-pending', '').children('rows the host already has') }),
    ),
})

const AskMessage = UiSchema.TaggedEnum({ Clicked: {} })

/** A turn's offer: it asks the page, since the row it sits in may go before the person answers. */
const askingBody: IslandModule = {
  component: Html.component({ name: 'AskingBody', model: Schema.Null, message: AskMessage, events: IslandEvents }).make({
    init: () => null,
    update: {
      Clicked: $ =>
        $.emit(
          IslandEvents.RunAsked({
            title: 'Land 2 revisions into main?',
            body: 'Queues it for main: rebased, checked, then landed.',
            confirm: 'Land',
            operation: 'landing.enqueue',
            input: { source: 'thread', thread: 't1' },
          }),
        ),
    },
    view: h => h.button.attr('data-asks', '').on('click', AskMessage.Clicked()).children('Land'),
  }),
  events: IslandEvents,
}

describe('slotItems', () => {
  // Owner 2026-12-19: a context card's contributed body sat empty under its count while its chunk loaded.
  // delegation.inMessages false: a part is claimed (its text never falls back to prose) but draws no box at all.
  it.effect('renders nothing, not even its box, for a silent item and loads no code for it', () =>
    Effect.gen(function* () {
      const before = slotSource()
      let loads = 0
      pageSlots.provide({
        ordered: slot => (slot === 'test.slot' ? [{ id: 'silent', silent: true }] : []),
        load: () => {
          loads += 1
          return Promise.resolve(body)
        },
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, idleClient))
      yield* Effect.promise(() => Promise.resolve())
      assert.isNull(element.querySelector('[data-slot-item="silent"]'))
      assert.strictEqual(loads, 0)
    }),
  )

  it.effect('draws the host’s pending view while an item’s chunk loads, and the item once it has', () =>
    Effect.gen(function* () {
      const before = slotSource()
      let release: (loaded: IslandModule) => void = () => undefined
      const loading = new Promise<IslandModule>(resolve => {
        release = resolve
      })
      pageSlots.provide({
        ordered: slot => (slot === 'test.slot' ? [{ id: 'item' }] : []),
        load: () => loading,
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, idleClient))
      const pending = yield* appeared(element, '[data-slot-item="item"] [data-pending]')
      assert.strictEqual(pending.textContent, 'rows the host already has')
      release(body)
      yield* appeared(element, '[data-slot-item="item"] [data-loaded]')
      assert.strictEqual(element.querySelector('[data-pending]'), null)
    }),
  )

  // 2026-12-23: the server restarted while `drafts.composer-binder` loaded, and it said "could not load" until a reload.
  it.effect('draws an item whose first load was cut off, with nothing registered again', () =>
    Effect.gen(function* () {
      const before = slotSource()
      let loads = 0
      pageSlots.provide({
        ordered: slot => (slot === 'test.cut' ? [{ id: 'cut' }] : []),
        load: () => {
          loads += 1
          return loads === 1 ? Promise.reject(new TypeError('Failed to fetch dynamically imported module')) : Promise.resolve(body)
        },
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const CutHost = Html.component({ name: 'CutHost', model: Schema.String, message: Schema.Never }).make({
        init: $ => $.set(''),
        update: {},
        view: h => h.div.children(...slotItems(h, { slot: 'test.cut', params: {}, key: 'cut' })),
      })
      yield* BrowserHost.mountEffect(CutHost, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, idleClient))
      yield* appeared(element, '[data-slot-item="cut"] [data-loaded]')
      assert.strictEqual(loads, 2)
    }),
  )

  it.effect('says an item whose tries are spent could not load, and Retry and a reconnect ask for it again', () =>
    Effect.gen(function* () {
      const before = slotSource()
      let loads = 0
      pageSlots.provide({
        ordered: slot => (slot === 'test.broken' ? [{ id: 'broken' }] : []),
        load: () => {
          loads += 1
          // Code that arrived and is wrong: it is not tried again by itself.
          return loads < 3 ? Promise.reject(new Error('the build is broken')) : Promise.resolve(body)
        },
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const BrokenHost = Html.component({ name: 'BrokenHost', model: Schema.String, message: Schema.Never }).make({
        init: $ => $.set(''),
        update: {},
        view: h => h.div.children(...slotItems(h, { slot: 'test.broken', params: {}, key: 'broken' })),
      })
      yield* BrowserHost.mountEffect(BrokenHost, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, idleClient))
      const button = yield* appeared(element, `[data-slot-item="broken"] [${HintActions.attribute}]`)
      assert.strictEqual(button.textContent, 'Retry')
      const pressed = Option.getOrThrow(HintActions.decode(button.getAttribute(HintActions.attribute)))
      assert.deepStrictEqual(pressed, { _tag: 'RetryParts' })
      assert.strictEqual(loads, 1)
      const said: Array<ToastInput> = []
      yield* Effect.acquireRelease(
        Effect.sync(() => toasts.subscribe(input => void said.push(input))),
        unsubscribe => Effect.sync(unsubscribe),
      )

      yield* HintActions.run(idleClient, pressed)
      assert.strictEqual(loads, 2)
      assert.strictEqual(said.at(-1)?.action?.label, 'Retry', 'a Retry that did not help says so and stays on offer')

      yield* Effect.promise(() => PageParts.again())
      yield* appeared(element, '[data-slot-item="broken"] [data-loaded]')
      assert.isNull(element.querySelector(`[${HintActions.attribute}]`))
      yield* Effect.promise(() => PageParts.again())
      assert.strictEqual(loads, 3, 'a part that loaded is not asked for again')
    }),
  )

  // 2026-12-22: a card had to wait for its whole comment, because new text meant a new child, mounted afresh.
  it.effect('keeps a comment’s item mounted while its text streams and when the comment closes', () =>
    Effect.gen(function* () {
      const before = slotSource()
      let mounts = 0
      const comment: IslandModule = {
        component: Html.component({
          name: 'CommentBody',
          props: Schema.Struct({ text: Schema.optionalKey(Schema.String), open: Schema.optionalKey(Schema.String) }),
          model: Schema.Number,
          message: Schema.Never,
          events: IslandEvents,
        }).make({
          init: $ => {
            mounts += 1
            return $.set(mounts)
          },
          update: {},
          view: h => h.p.attr('data-open', h.props.open).children(h.props.text ?? ''),
        }),
        events: IslandEvents,
      }
      pageSlots.provide({
        ordered: slot => (slot === 'markdown.comment:card' ? [{ id: 'card' }] : []),
        load: () => Promise.resolve(comment),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const steps = ['<!--card\na', '<!--card\na = 1', '<!--card\na = 1\n-->']
      const Streaming = Html.component({ name: 'Streaming', model: Schema.Number, message: UiSchema.TaggedEnum({ Next: {} }) }).make({
        init: $ => $.set(0),
        update: { Next: $ => $.set($.model + 1) },
        view: (h, step) =>
          h.div.children(h.button.on('click', { _tag: 'Next' }).children('next'), ...markdownNodes<{ readonly _tag: 'Next' }>(h, steps[step] ?? '')),
      })
      yield* BrowserHost.mountEffect(Streaming, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, idleClient))
      const drawn = yield* appeared(element, '[data-open="true"]')
      assert.strictEqual(drawn.textContent, 'a')
      const next = element.querySelector('button')
      next?.click()
      next?.click()
      const closed = yield* appeared(element, '[data-open="false"]')
      assert.strictEqual(closed.textContent, 'a = 1')
      assert.strictEqual(closed, drawn, 'the same element, not a new one')
      assert.strictEqual(mounts, 1)
    }),
  )
  it.effect("keeps a closed code block's text in sight while its item's own code loads, then draws the item", () =>
    Effect.gen(function* () {
      const before = slotSource()
      let arrive: (loaded: IslandModule) => void = () => undefined
      const loaded = new Promise<IslandModule>(resolve => (arrive = resolve))
      pageSlots.provide({
        ordered: slot => (slot === 'markdown.code:csv' ? [{ id: 'tables.csv' }] : []),
        load: () => loaded,
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const Prose = Html.component({ name: 'Prose', model: Schema.String, message: Schema.Never }).make({
        init: $ => $.set('```csv\nx,y\n8,9\n```'),
        update: {},
        view: (h, source) => h.div.children(...markdownNodes(h, source)),
      })
      yield* BrowserHost.mountEffect(Prose, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, idleClient))
      const item = element.querySelector('[data-slot-item="tables.csv"]')
      assert.strictEqual(item?.querySelector('pre code')?.textContent, 'x,y\n8,9')
      arrive(body)
      yield* appeared(element, '[data-slot-item="tables.csv"] [data-loaded]')
      assert.isNull(item?.querySelector('pre') ?? null)
    }),
  )

  // The turn's own Land lives in the timeline, whose host acts on panels and commands alone: an ask of the page must not
  // be dropped with the tags that host does not know (the page owns the question, the answer outlives the row).
  it.effect('hands an item’s ask of the page over, even where the host knows no such event', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'test.slot' ? [{ id: 'asking' }] : []),
        load: () => Promise.resolve(askingBody),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      // A host that knows `OpenPanel` and the page commands, as the timeline does: everything else is not its business.
      const Host = Html.component({ name: 'TurnHost', model: Schema.String, message: Schema.Never }).make({
        init: $ => $.set(''),
        update: {},
        view: h => h.div.children(...slotItems(h, { slot: 'test.slot', params: {}, key: 'test', onEmit: () => undefined })),
      })
      // Listening before the press: an ask published while nobody follows the channel is dropped.
      const heard = yield* runAsks.changes.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.map(chunk => Array.from(chunk)),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, idleClient))
      const button = yield* appeared(element, '[data-slot-item="asking"] [data-asks]')
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      const asks = yield* Fiber.join(heard)
      assert.strictEqual(asks.length, 1)
      assert.strictEqual(asks[0]?.operation, 'landing.enqueue')
      assert.deepStrictEqual(asks[0]?.input, { source: 'thread', thread: 't1' })
    }),
  )
})
