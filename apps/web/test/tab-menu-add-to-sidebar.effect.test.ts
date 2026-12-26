import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type TabFacts, TabMenuView } from '@notrecode/web-plugin/tab-menu-view'

/**
 * A main-area tab's menu offers to add it to a sidebar (the lead's round: right-click a tab, Add to left or right
 * sidebar). It runs `page.tab.layout` with `toLeft` / `toRight`, the same command the panel's own Move to … menu runs,
 * so the panel lands in that side's dock as a stacked panel; the kit menu's arrows and Enter reach the two rows like any
 * other entry, no submenu in the way.
 */

const facts = (over: Partial<TabFacts>): TabFacts => ({
  panel: 'p1',
  anchor: 'wb-tab-p1',
  threadId: 't1',
  pinned: false,
  editable: true,
  generateTitle: false,
  othersClosable: false,
  rightClosable: false,
  place: 'main',
  maximized: false,
  copiable: false,
  shown: true,
  binding: 'none',
  placeKind: '',
  pluginEntries: [],
  threadViews: [],
  ...over,
})

describe("a main-area tab's menu adds it to a sidebar", () => {
  it.effect('Add to left sidebar runs page.tab.layout toLeft, Add to right sidebar toRight', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TabMenuView, { facts: facts({}), submenu: '', header: false, point: null })
      s.expect(Locator.attr('data-tab-menu-item', 'sidebar:left'))
        .toHaveText('Add to left sidebar')
        .expect(Locator.attr('data-tab-menu-item', 'sidebar:right'))
        .toHaveText('Add to right sidebar')
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'sidebar:left' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.tab.layout', input: { panel: 'p1', action: 'toLeft' } } })
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'sidebar:right' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.tab.layout', input: { panel: 'p1', action: 'toRight' } } })
    }),
  )

  it.effect('a thread tab names the one thread pin, while another tab keeps Pin tab', () =>
    Effect.gen(function* () {
      const pinned = yield* HtmlScene.make(TabMenuView, { facts: facts({ pinned: true }), submenu: '', header: false, point: null })
      pinned.expect(Locator.attr('data-tab-menu-item', 'unpin')).toHaveText('Unpin thread')
      const unpinned = yield* HtmlScene.make(TabMenuView, { facts: facts({ pinned: false }), submenu: '', header: false, point: null })
      unpinned.expect(Locator.attr('data-tab-menu-item', 'pin')).toHaveText('Pin thread')
      const other = yield* HtmlScene.make(TabMenuView, { facts: facts({ threadId: '', pinned: true }), submenu: '', header: false, point: null })
      other.expect(Locator.attr('data-tab-menu-item', 'unpin')).toHaveText('Unpin tab')
    }),
  )

  it.effect('a tab that already sits in a sidebar, or floats, is not added to one again', () =>
    Effect.gen(function* () {
      for (const place of ['left', 'right', 'floating'] as const) {
        const s = yield* HtmlScene.make(TabMenuView, { facts: facts({ place }), submenu: '', header: false, point: null })
        s.expect(Locator.attr('data-tab-menu-item', 'sidebar:left')).toBeAbsent()
        s.expect(Locator.attr('data-tab-menu-item', 'sidebar:right')).toBeAbsent()
      }
    }),
  )
})

// Owner 2026-12-18: a right click on a tab or a rail view opens its menu at the mouse; the keyboard's, on the tab.
describe("a tab's menu opens where it was asked for", () => {
  it.effect('at a right click’s pointer, and on its tab without one', () =>
    Effect.gen(function* () {
      const pointed = yield* HtmlScene.make(TabMenuView, { facts: facts({}), submenu: '', header: false, point: { x: 48, y: 210 } })
      pointed.expect(Locator.attr('data-tab-menu', 'p1')).toHaveAttribute('data-menu-point', '48,210')
      const keyed = yield* HtmlScene.make(TabMenuView, { facts: facts({}), submenu: '', header: false, point: null })
      keyed.expect(Locator.attr('data-tab-menu', 'p1')).toExist()
      assert.isUndefined(keyed.current.get(Locator.attr('data-tab-menu', 'p1')).attrs?.['data-menu-point'], 'no pointer: on its tab')
    }),
  )

  it.effect('a tab whose kind has a remembered place offers Reset to default place, which forgets it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TabMenuView, {
        facts: facts({ threadId: '', place: 'left', placeKind: 'scene3d.studio' }),
        submenu: '',
        header: false,
        point: null,
      })
      s.expect(Locator.attr('data-tab-menu-item', 'place:reset'))
        .toHaveText('Reset to default place')
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'place:reset' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.panel.place.reset', input: { kind: 'scene3d.studio' } } })
      const none = yield* HtmlScene.make(TabMenuView, { facts: facts({ threadId: '', place: 'left' }), submenu: '', header: false, point: null })
      none.expect(Locator.attr('data-tab-menu-item', 'place:reset')).toBeAbsent()
    }),
  )
})
