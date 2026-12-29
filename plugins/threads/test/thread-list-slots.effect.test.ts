// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { slotItemChild } from '@notrecode/web-plugin/slot-items'
import { Effect } from 'effect'
import { ListUrl } from '../src/ui/list-url.ts'
import { LoadThreadsPage, ReadClock, RowPrefetch, ThreadListLandingNoDeps, ThreadListMessage, ThreadListNoDeps } from '../src/ui/thread-list.ts'

/**
 * The list's own look stays its own: a picked project without a plugin in `threads.list-head` keeps the View menu, its
 * Project submenu (the project picker) and Add project, and draws no project head (that is a layout plugin's).
 */
describe('a picked project with no list head', () => {
  it.effect('keeps the View menu and its Project submenu, and draws no channel head', () =>
    Effect.gen(function* () {
      // The list opens on the project, as a link or the rail leaves it.
      ListUrl.write({ project: '/h/dev/notrecode' })
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('id', 'thread-filters')).toHaveCount(1)
      s.expect(Locator.inside(Locator.attr('id', 'thread-filters-menu'), Locator.attr('data-list-option', 'view:project'))).toHaveCount(1)
      s.expect(Locator.attr('id', 'thread-project-head')).toBeAbsent()
      s.expect(Locator.attr('id', 'thread-archived-row')).toBeAbsent()
    }),
  )
})

/**
 * What an item over or under the list asks the page for reaches it: a layout plugin's head `+` asks for a thread in its
 * project (`thread.new`), and a list that dropped its items' events left that button dead (Martin Ledoux, 2026-12-07).
 */
describe("an item in the list's head", () => {
  it.effect('passes what it asks on to the page', () =>
    Effect.gen(function* () {
      const project = '/h/dev/notrecode'
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'threads.list-head' ? [{ id: 'demo-head' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      ListUrl.write({ project })
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      const asked = IslandEvents.RunCommand({ command: 'thread.new', input: { project } })
      s.childEmit(slotItemChild('threads.list-head', 'demo-head', { project }), 'threads.list-head:demo-head', asked).emitted(asked)
      // A head that shows the list's project names the list's tab after it (the Discord layout's project panel); the list
      // gave its tab its own title back as it mounted, so a head that is gone leaves no stale name behind.
      const named = IslandEvents.TitleChanged({ title: 'notrecode' })
      s.childEmit(slotItemChild('threads.list-head', 'demo-head', { project }), 'threads.list-head:demo-head', named).emitted(named)
    }).pipe(Effect.scoped),
  )
})

/**
 * Inline at the end of the thread list's toolbar, a small status a plugin fills (the quota ring): drawn inside the
 * toolbar with its buttons, and never on the phone's compact landing, whose items belong to the Threads place's header.
 */
describe("an item in the list's toolbar", () => {
  const toolbar = (id: string) => Locator.inside(Locator.attr('id', 'thread-list-toolbar'), Locator.attr('data-slot-item', id))

  it.effect('draws inside the toolbar and never on the compact landing', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'threads.list-toolbar' ? [{ id: 'demo-ring' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(toolbar('demo-ring')).toExist()
      const landing = (yield* HtmlScene.make(ThreadListLandingNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      landing.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      landing.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      landing.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      landing.expect(toolbar('demo-ring')).toBeAbsent()
    }).pipe(Effect.scoped),
  )
})
