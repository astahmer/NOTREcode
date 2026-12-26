import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type TabFacts, TabMenuView, sectionsOf } from '@notrecode/web-plugin/tab-menu-view'

const facts = (over: Partial<TabFacts>): TabFacts => ({
  panel: 'p1',
  anchor: 'wb-tab-p1',
  threadId: 't1',
  pinned: false,
  editable: true,
  generateTitle: true,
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

describe("a thread tab's menu generates a title", () => {
  it.effect('offers Generate title next to Edit title when served, and runs page.thread.generatetitle for its thread', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        sectionsOf(facts({}), false)[0]?.map(entry => entry.value),
        ['pin', 'rename', 'generate-title'],
      )
      const s = yield* HtmlScene.make(TabMenuView, { facts: facts({}), submenu: '', header: false, point: null })
      s.expect(Locator.attr('data-tab-menu-item', 'rename')).toHaveText('Edit title')
      s.expect(Locator.attr('data-tab-menu-item', 'generate-title'))
        .toHaveText('Generate title')
        .childEmit(Menu, 'tab-menu', MenuEvents.Picked({ value: 'generate-title' }))
        .emitted({ _tag: 'Ran', command: { id: 'page.thread.generatetitle', input: { threadId: 't1' } } })
    }),
  )

  it.effect('leaves the entry out while the operation is not served and on a tab that is not a thread', () =>
    Effect.gen(function* () {
      const unserved = yield* HtmlScene.make(TabMenuView, { facts: facts({ generateTitle: false }), submenu: '', header: false, point: null })
      unserved.expect(Locator.attr('data-tab-menu-item', 'generate-title')).toBeAbsent()
      const other = yield* HtmlScene.make(TabMenuView, { facts: facts({ threadId: '' }), submenu: '', header: false, point: null })
      other.expect(Locator.attr('data-tab-menu-item', 'generate-title')).toBeAbsent()
    }),
  )
})
