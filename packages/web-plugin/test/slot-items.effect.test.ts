// @vitest-environment happy-dom
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { IslandEvents, type IslandModule } from '../src/island.ts'
import { pageSlots, slotSource } from '../src/page-sources.ts'
import { slotItems } from '../src/slot-items.ts'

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
    observer.observe(element, { subtree: true, childList: true })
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

const Host = Html.component({ name: 'SlotHost', model: Schema.String, message: Schema.Never }).make({
  init: $ => $.set(''),
  update: {},
  view: h =>
    h.div.children(
      ...slotItems(h, { slot: 'test.slot', params: {}, key: 'test', pending: () => h.p.attr('data-pending', '').children('rows the host already has') }),
    ),
})

describe('slotItems', () => {
  // Owner 2026-12-19: a context card's contributed body sat empty under its count while its chunk loaded.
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
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false })
      const pending = yield* appeared(element, '[data-slot-item="item"] [data-pending]')
      assert.strictEqual(pending.textContent, 'rows the host already has')
      release(body)
      yield* appeared(element, '[data-slot-item="item"] [data-loaded]')
      assert.strictEqual(element.querySelector('[data-pending]'), null)
    }),
  )
})
