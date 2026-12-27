// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { documentVersion, emptyLayout, type Layout, layoutProblem, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { TabLooksChunk } from '../src/ui/tab-looks-chunk.ts'
import { FocusSelector, LoadLayout, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView, RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * A strip's `+` and a tab's menu (owner round 4): the `+` after the last tab asks for a new tab in its own group, a
 * right click or the Menu key opens the tab's menu, and the menu's Close other tabs, Close tabs to the right and Pin tab
 * are layout operations that keep pinned tabs.
 */

/** Four Notes tabs in one group: `p0`, `p2`, `p3`, `p4` (the group is `g1`). */
const fourTabs = (): Layout =>
  [0, 1, 2].reduce((layout: Layout) => Layouts.openPanel(layout, { kind: 'notes' }), Layouts.openPanel(emptyLayout, { kind: 'notes' }))

const tabsOf = (layout: Layout, group = 'g1') => layout.groups[group]?.panels

describe('tab operations', () => {
  it('closes the other tabs and the tabs to the right, keeping the pinned ones', () => {
    const layout = fourTabs()
    expect(tabsOf(layout)).toEqual(['p0', 'p2', 'p3', 'p4'])
    const pinned = Layouts.pinPanel(layout, { panel: 'p3', pinned: true })
    // A pinned tab leads its strip.
    expect(tabsOf(pinned)).toEqual(['p3', 'p0', 'p2', 'p4'])
    expect(pinned.panels.p3?.pinned).toBe(true)
    const others = Layouts.closeTabs(pinned, { panel: 'p0', which: 'others' })
    expect(tabsOf(others)).toEqual(['p3', 'p0'])
    expect(Object.keys(others.panels).toSorted()).toEqual(['p0', 'p3'])
    expect(layoutProblem(others)).toBeUndefined()
    const right = Layouts.closeTabs(Layouts.pinPanel(layout, { panel: 'p4', pinned: true }), { panel: 'p0', which: 'right' })
    expect(tabsOf(right)).toEqual(['p4', 'p0'])
    expect(layoutProblem(right)).toBeUndefined()
  })

  it('shows the tab whose others closed when the shown one went, and changes nothing when nothing closes', () => {
    const layout = fourTabs()
    expect(layout.groups.g1?.active).toBe('p4')
    expect(Layouts.closeTabs(layout, { panel: 'p2', which: 'right' }).groups.g1?.active).toBe('p2')
    expect(Layouts.closeTabs(layout, { panel: 'p4', which: 'right' })).toBe(layout)
    expect(Layouts.closeTabs(layout, { panel: 'p9', which: 'others' })).toBe(layout)
    expect(Layouts.pinPanel(layout, { panel: 'p0', pinned: false })).toBe(layout)
    // Unpinning puts the tab first among the unpinned ones, after the pinned ones.
    const unpinned = Layouts.pinPanel(Layouts.pinPanel(Layouts.pinPanel(layout, { panel: 'p3', pinned: true }), { panel: 'p4', pinned: true }), {
      panel: 'p4',
      pinned: false,
    })
    expect(tabsOf(unpinned)).toEqual(['p3', 'p4', 'p0', 'p2'])
    expect(unpinned.panels.p4?.pinned).toBeUndefined()
  })

  it('runs the menu’s Messages through the layout part', () => {
    const registry = createRegistry<IslandParams>()
    registerDemoKinds(registry)
    const part = makeLayoutPart({ registry, defaultDocument: () => ({ version: documentVersion, layout: fourTabs(), states: {} }) })
    const sent = [
      LayoutMessage.ToggledMenu({ menu: 'tab:p2' }),
      LayoutMessage.PinnedTab({ panel: 'p4', pinned: true }),
      LayoutMessage.ClosedTabs({ panel: 'p2', which: 'others' }),
    ].reduce((model: LayoutModel, message) => part.layoutUpdate(model, message).model, part.layoutInit().model)
    expect(tabsOf(sent.layout)).toEqual(['p4', 'p2'])
    // A menu's action closes the menu, as every layout menu does.
    expect(sent.menu).toBeNull()
    expect(sent.revision).toBeGreaterThan(0)
  })
})

/**
 * The layout part with its view, the store answered by the scene; `newTab` is what a `+` opens. A marker shows while a
 * tab's menu is open, as the shell draws the menu itself from `menu`.
 */
const host = (options: { readonly newTab?: boolean; readonly looks?: boolean } = {}) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument, newTab: () => ({ kind: 'thread', params: { threadId: 't9' } }) })
  const view = makeLayoutView(registry)
  const Host = Html.component({ name: 'TabStripHost', model: LayoutModel, message: LayoutMessage }).make({
    init: $ => {
      const started = part.layoutInit()
      // A tab's close button comes with the late chunk (`tab-looks.ts`), which a test that presses it fetches first.
      return $.set({ ...started.model, loaded: options.looks === true ? [TabLooksChunk.key] : [] }).run(...started.commands)
    },
    update: ($, message) => {
      const next = part.layoutUpdate($.model, message)
      return $.set(next.model).run(...next.commands)
    },
    view: (h, model) =>
      view(h, model, {
        wrap: message => message,
        newTab: options.newTab !== false,
        tabLabel: panel => (model.menu === `tab:${panel.id}` ? h.span.attr('data-menu-open', panel.id).children('menu') : null),
      }),
  })
  return Host
}

/**
 * Two groups side by side, thread tabs (a kind the host draws, so no body loads): `p0` in `g1` (focused), `p2` in `g3`
 * at the right edge, and `p4` in the left sidebar's `g5`.
 */
const twoGroups = (): Layout => {
  const first = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } })
  const split = Layouts.openPanel(first, { kind: 'thread', params: { threadId: 't2' }, to: { _tag: 'Root', edge: 'right' } })
  const docked = Layouts.openPanel(split, { kind: 'thread', params: { threadId: 't3' }, to: { _tag: 'Dock', side: 'left', index: 0 } })
  return Layouts.focusGroup(docked, { group: 'g1' })
}

/** Three thread tabs in one group, the last shown: `p0`, `p2` and `p3` (the group is `g1`). */
const threeThreads = (): Layout =>
  ['t2', 't3'].reduce(
    (layout: Layout, threadId) => Layouts.openPanel(layout, { kind: 'thread', params: { threadId } }),
    Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } }),
  )

describe('strip controls', () => {
  it.effect('opens a new tab in the group whose `+` was pressed, not in the focused one', () =>
    Effect.gen(function* () {
      const layout = twoGroups()
      assert.strictEqual(layout.active, 'g1')
      const s = yield* HtmlScene.make(host(), {})
      const tabsIn = (group: string) => Locator.inside(Locator.attr('data-wb-tabs', group), Locator.attr('data-wb-tab'))
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
        .expect(tabsIn('g3'))
        .toHaveCount(1)
        // A tab's tip is a hovercard under it, from its left edge, only while its title is cut (owner round 26).
        .expect(tabsIn('g3'))
        .toHaveAttribute('data-tip-when', 'cut')
        .expect(tabsIn('g3'))
        .toHaveAttribute('data-tip-side', 'bottom')
        .expect(tabsIn('g3'))
        .toHaveAttribute('data-tip-align', 'start')
        // Every strip ends with one, named for a tooltip; the sidebar's rail ends with its own list of views instead.
        .expect(Locator.attr('data-wb-new-tab', 'g1'))
        .toHaveAttribute('data-tip', 'New tab')
        .expect(Locator.attr('data-wb-new-tab', 'g5'))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-rail-add', 'left'))
        .toHaveAttribute('data-tip', 'Add to the sidebar')
        .click(Locator.attr('data-wb-new-tab', 'g3'))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(tabsIn('g3'))
        .toHaveCount(2)
        .expect(tabsIn('g1'))
        .toHaveCount(1)
    }),
  )

  // Multiplayer M8: an invitation's guest may not start a thread, so its page draws no `+` it would be refused.
  it.effect('draws no `+` when the host says a new tab is not offered', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(host({ newTab: false }), {})
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: twoGroups(), states: {} }, notice: '' }))
        .expect(Locator.attr('data-wb-tab', 'p0'))
        .toHaveCount(1)
        .expect(Locator.attr('data-wb-new-tab', 'g1'))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-new-tab', 'g3'))
        .toBeAbsent()
        // Nor the rail's Add to the sidebar: its list offers views the guest's ceiling refuses (VCS graph, Usage).
        .expect(Locator.attr('data-wb-rail-add', 'left'))
        .toBeAbsent()
    }),
  )

  it.effect('opens a tab’s menu on a right click and on the Menu key', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(host(), {})
      const tab = (panel: string) => Locator.attr('data-wb-tab', panel)
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: twoGroups(), states: {} }, notice: '' }))
        .expect(Locator.attr('data-menu-open'))
        .toBeAbsent()
        .fire(tab('p2'), 'contextmenu')
        .expectDefaultPrevented()
        .expect(Locator.attr('data-menu-open', 'p2'))
        .toExist()
        .keydown(tab('p0'), 'ContextMenu')
        .expect(Locator.attr('data-menu-open', 'p0'))
        .toExist()
        .keydown(tab('p0'), 'F10', { shift: true })
        .expect(Locator.attr('data-menu-open'))
        .toBeAbsent()
    }),
  )

  it.effect('shows and focuses the tab an arrow, Home or End moves to, and the neighbour of a closed one', () =>
    Effect.gen(function* () {
      yield* Effect.promise(TabLooksChunk.fetch)
      const s = yield* HtmlScene.make(host({ looks: true }), {})
      const tab = (panel: string) => Locator.attr('data-wb-tab', panel)
      const press = (from: string, key: string, to: string) =>
        s
          .keydown(tab(from), key)
          .expectExact(FocusSelector.make({ selector: `[data-wb-tab="${to}"]` }))
          .resolve(FocusSelector, LayoutMessage.FocusedElement())
          .expect(tab(to))
          .toHaveAttribute('aria-selected', 'true')
          // One tab stop for the whole strip: the shown tab.
          .expect(tab(to))
          .toHaveAttribute('tabindex', '0')
          .expect(tab(from))
          .toHaveAttribute('tabindex', '-1')
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: threeThreads(), states: {} }, notice: '' }))
      press('p3', 'ArrowLeft', 'p2')
      press('p2', 'ArrowRight', 'p3')
      press('p3', 'Home', 'p0')
      press('p0', 'End', 'p3')
      s.click(Locator.attr('data-wb-close', 'p3'))
        .expectExact(FocusSelector.make({ selector: '[data-wb-tab="p2"]' }))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(tab('p3'))
        .toBeAbsent()
        .expect(tab('p2'))
        .toHaveAttribute('aria-selected', 'true')
    }),
  )

  it.effect('lists a group’s tabs in its All tabs menu, the shown one current, and shows the picked one', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const s = yield* HtmlScene.make(host(), {})
      const row = (panel: string) => Locator.attr('data-wb-tab-list-item', panel)
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: threeThreads(), states: {} }, notice: '' }))
        .click(Locator.attr('data-wb-tabs-menu', 'g1'))
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(row('p0'))
        .toHaveAttribute('data-menu-item', 'data-wb-tab-list-item=p0')
        .expect(row('p0'))
        .toHaveAttribute('aria-current', 'false')
        .expect(row('p3'))
        .toHaveAttribute('aria-current', 'true')
        .childEmit(Menu, 'wb-tabs-g1', MenuEvents.Picked({ value: 'data-wb-tab-list-item=p0' }))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(Locator.attr('data-wb-tab', 'p0'))
        .toHaveAttribute('aria-selected', 'true')
        .expect(Locator.attr('data-wb-tabs-menu', 'g1'))
        .toHaveAttribute('aria-expanded', 'false')
    }),
  )
})
