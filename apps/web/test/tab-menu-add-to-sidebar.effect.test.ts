import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type TabFacts, TabMenuView } from '../src/web/shell/tab-menu-view.ts'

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
  othersClosable: false,
  rightClosable: false,
  place: 'main',
  maximized: false,
  copiable: false,
  shown: true,
  pluginEntries: [],
  ...over,
})

describe("a main-area tab's menu adds it to a sidebar", () => {
  it.effect('Add to left sidebar runs page.tab.layout toLeft, Add to right sidebar toRight', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TabMenuView, { facts: facts({}), submenu: '', header: false })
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

  it.effect('a tab that already sits in a sidebar, or floats, is not added to one again', () =>
    Effect.gen(function* () {
      for (const place of ['left', 'right', 'floating'] as const) {
        const s = yield* HtmlScene.make(TabMenuView, { facts: facts({ place }), submenu: '', header: false })
        s.expect(Locator.attr('data-tab-menu-item', 'sidebar:left')).toBeAbsent()
        s.expect(Locator.attr('data-tab-menu-item', 'sidebar:right')).toBeAbsent()
      }
    }),
  )
})
