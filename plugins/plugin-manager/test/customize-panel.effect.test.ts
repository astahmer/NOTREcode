// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { Effect, Schema } from 'effect'
import { CustomizeMessage, CustomizeNoDeps, customizeUrl, LoadTabs, ReadPanel, tabsOf } from '../src/ui/customize.ts'
import { customizePanel, customizePluginsTab, customizeSidebarPlace } from '../src/ui-metadata.ts'

/**
 * The Customize panel: its tabs are the `customize.tab` slot items it is given, ranked, never a hard-coded list; the
 * first is shown when `tab` is unset; two panel instances keep their own tab; and no tabs leaves one empty state with the
 * way to Settings › Plugins.
 */

type SlotItem = Extract<UiContribution, { readonly _tag: 'SlotItem' }>
type Tab = SlotItem & { readonly title: string }

const tab = (id: string, title: string, rank: number): Tab => ({
  _tag: 'SlotItem',
  plugin: 'fixture',
  slot: 'customize.tab',
  id,
  title,
  rank,
  when: [{ param: 'tab', equals: id }],
  source: { _tag: 'Island', module: `@fixture/ui/${id}` },
})

const tabs = [tab('mcp.customize.connectors', 'MCP servers', 100), tab('plugin-manager.customize.plugins', 'Plugins', 200)] as const

const fakeBody = (name: string, text: string): IslandModule => ({
  component: Html.component({ name, model: Schema.Null, message: UiSchema.TaggedEnum({}), events: IslandEvents }).make({
    init: () => null,
    update: {},
    view: h => h.p.children(text),
  }),
  events: IslandEvents,
})

const slotsWith = (items: ReadonlyArray<{ readonly id: string; readonly title: string }>) => ({
  ordered: (slot: string, params: Readonly<Record<string, string>>) =>
    slot === 'customize.tab' ? items.filter(item => item.id === params['tab']).map(item => ({ id: item.id, title: item.title })) : [],
  load: async (_slot: string, id: string) => (items.some(item => item.id === id) ? fakeBody(id, `BODY ${id}`) : undefined),
  version: () => 1,
  subscribe: () => () => undefined,
})

const loadedTabs = tabs.map(item => ({ id: item.id, title: item.title ?? item.id }))

describe('the Customize panel', () => {
  it('is a multiple panel with a tab param, its Plugins tab on customize.tab, and a hidden Customize sidebar place', () => {
    assert.deepInclude(customizePanel, {
      _tag: 'PanelKind',
      plugin: 'plugin-manager',
      id: 'customize',
      title: 'Customize',
      category: 'system',
      multiple: true,
      params: ['tab'],
      source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/customize' },
    })
    assert.deepInclude(customizePluginsTab, {
      _tag: 'SlotItem',
      plugin: 'plugin-manager',
      slot: 'customize.tab',
      id: 'plugin-manager.customize.plugins',
      title: 'Plugins',
      rank: 200,
      when: [{ param: 'tab', equals: 'plugin-manager.customize.plugins' }],
      source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/discover' },
    })
    assert.deepInclude(customizeSidebarPlace, {
      _tag: 'SlotItem',
      plugin: 'plugin-manager',
      slot: 'shell.sidebar-nav',
      id: 'plugin-manager.customize',
      title: 'Customize',
      rank: 490,
      hiddenByDefault: true,
      source: { _tag: 'Command', command: 'page.panel.open', input: { kind: 'customize' } },
    })
  })

  it('Tabs come from the given slot items in rank order, ignoring other slots', () => {
    const entries: ReadonlyArray<UiContribution> = [
      { ...tab('plugin-manager.customize.plugins', 'Plugins', 200) },
      { ...tab('mcp.customize.connectors', 'MCP servers', 100) },
      { ...tab('x.later', 'Later', 150) },
      { ...tab('other', 'Other', 1), slot: 'project.tabs' },
    ]
    assert.deepStrictEqual(tabsOf(entries), [
      { id: 'mcp.customize.connectors', title: 'MCP servers' },
      { id: 'x.later', title: 'Later' },
      { id: 'plugin-manager.customize.plugins', title: 'Plugins' },
    ])
  })

  it.effect('unset tab shows the first tab and its body', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide(slotsWith(tabs))
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* HtmlScene.make(CustomizeNoDeps, {})
      s.resolve(ReadPanel, CustomizeMessage.Opened({ tab: '', scope: 'p1' }))
      s.resolve(customizeUrl.reading, { tab: '' })
      s.resolve(LoadTabs, CustomizeMessage.TabsLoaded({ tabs: loadedTabs }))
      s.expect(Locator.attr('data-customize-tab', 'mcp.customize.connectors')).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-customize-tab', 'plugin-manager.customize.plugins')).toHaveAttribute('aria-selected', 'false')
      s.expect(Locator.attr('data-slot-item', 'mcp.customize.connectors')).toExist()
      s.expect(Locator.attr('data-slot-item', 'plugin-manager.customize.plugins')).toBeAbsent()
    }),
  )

  it.effect('two panels keep their own tab', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide(slotsWith(tabs))
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const one = yield* HtmlScene.make(CustomizeNoDeps, {})
      one.resolve(ReadPanel, CustomizeMessage.Opened({ tab: 'mcp.customize.connectors', scope: 'p1' }))
      one.resolve(customizeUrl.reading, { tab: 'mcp.customize.connectors' })
      one.resolve(LoadTabs, CustomizeMessage.TabsLoaded({ tabs: loadedTabs }))
      const two = yield* HtmlScene.make(CustomizeNoDeps, {})
      two.resolve(ReadPanel, CustomizeMessage.Opened({ tab: 'plugin-manager.customize.plugins', scope: 'p2' }))
      two.resolve(customizeUrl.reading, { tab: 'plugin-manager.customize.plugins' })
      two.resolve(LoadTabs, CustomizeMessage.TabsLoaded({ tabs: loadedTabs }))

      one.expect(Locator.attr('data-customize-tab', 'mcp.customize.connectors')).toHaveAttribute('aria-selected', 'true')
      two.expect(Locator.attr('data-customize-tab', 'plugin-manager.customize.plugins')).toHaveAttribute('aria-selected', 'true')
      one.expect(Locator.attr('data-slot-item', 'mcp.customize.connectors')).toExist()
      two.expect(Locator.attr('data-slot-item', 'plugin-manager.customize.plugins')).toExist()
      one.expect(Locator.attr('data-slot-item', 'plugin-manager.customize.plugins')).toBeAbsent()
      two.expect(Locator.attr('data-slot-item', 'mcp.customize.connectors')).toBeAbsent()
      assert.notStrictEqual(customizeUrl.nameOf({ instance: 'p1', name: 'tab' }), customizeUrl.nameOf({ instance: 'p2', name: 'tab' }))
    }),
  )

  it.effect('a tab click selects it, writes the URL and moves the panel; no tabs shows the empty state with the link', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide(slotsWith(tabs))
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* HtmlScene.make(CustomizeNoDeps, {})
      s.resolve(ReadPanel, CustomizeMessage.Opened({ tab: '', scope: 'p1' }))
      s.resolve(customizeUrl.reading, { tab: '' })
      s.resolve(LoadTabs, CustomizeMessage.TabsLoaded({ tabs: [{ id: 'plugin-manager.customize.plugins', title: 'Plugins' }] }))
      s.click(Locator.attr('data-customize-tab', 'plugin-manager.customize.plugins')).emitted(
        IslandEvents.PanelMoved({ params: { tab: 'plugin-manager.customize.plugins' } }),
      )
      s.resolve(customizeUrl.writing, undefined)

      const empty = yield* HtmlScene.make(CustomizeNoDeps, {})
      empty.resolve(ReadPanel, CustomizeMessage.Opened({ tab: '', scope: 'p9' }))
      empty.resolve(customizeUrl.reading, { tab: '' })
      empty.resolve(LoadTabs, CustomizeMessage.TabsLoaded({ tabs: [] }))
      empty
        .expect(Locator.attr('data-customize-empty', ''))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-customize-empty', ''), Locator.tag('p')))
        .toHaveText('No plugin adds a tab here. Enable MCP or Plugins in Settings › Plugins.')
      empty
        .click(HtmlLocator.role('button', { name: 'Open Settings' }))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:plugins' } }))
    }),
  )
})
