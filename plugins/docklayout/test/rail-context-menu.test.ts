// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { emptyLayout, type Layout, Layouts, Rails } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, type LayoutModel } from '../src/ui/model.ts'
import { LoadPresets } from '../src/ui/update.ts'
import { LayoutMenus, RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, layoutHost, registerDemoKinds } from './ui-host.ts'

/**
 * Owner round 33 item 9: a right click on a sidebar's chrome never shows the browser's menu. On its header it opens the
 * sidebar's own menu, whose Hide folds the sidebar (JetBrains' tool-window Hide; a rail icon's own menu still hides that
 * view from the rail); on
 * the rail's free space or its + it opens the rail's list: the views on the strip checked, and a view removed from it
 * listed again under Add to the rail, one click from coming back (VS Code's activity-bar checklist).
 */

const railed = () => {
  const opened = [
    { kind: 'notes', params: {} },
    { kind: 'counter', params: {} },
  ].reduce(
    (layout: Layout, panel, index) => Layouts.openPanel(layout, { ...panel, to: { _tag: 'Dock', side: 'left', index } }),
    Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } }),
  )
  const idOf = (kind: string) => Object.values(opened.panels).find(panel => panel.kind === kind)?.id ?? ''
  const notes = idOf('notes')
  const counter = idOf('counter')
  const shown = Layouts.activatePanel(opened, { panel: counter })
  return { layout: Rails.apply(shown, { _tag: 'SetHidden', panel: notes, hidden: true }), notes, counter }
}

const scene = Effect.gen(function* () {
  yield* Effect.promise(RailPopoversChunk.fetch)
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  yield* Effect.promise(() => Promise.all([registry.load('notes'), registry.load('counter')]))
  const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument })
  const s = yield* HtmlScene.make(Host, {})

  const { layout, notes, counter } = railed()
  const model: LayoutModel = { ...part.layoutInit().model, restored: true, layout, loaded: ['notes', 'counter'] }
  return { s: s.given(model), notes, counter }
})

describe('rail and sidebar right click', () => {
  it.effect("a right click on the rail's free space opens its list, whose Add to the rail brings a removed view back in one click", () =>
    Effect.gen(function* () {
      const { s, notes } = yield* scene
      s.fire(Locator.attr('data-wb-rail', 'left'), 'contextmenu')
        .expect(Locator.attr('data-wb-rail-add', 'left'))
        .toHaveAttribute('aria-expanded', 'true')
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(Locator.attr('data-wb-rail-add-kind', 'notes'))
        .toHaveAccessibleName('Notes')
        .click(Locator.attr('data-wb-rail-add-kind', 'notes'))
        .expect(Locator.attr('data-wb-rail-item', notes))
        .toExist()
        .expect(Locator.attr('data-wb-rail-add-kind', 'notes'))
        .toBeAbsent()
    }),
  )

  /**
   * The lead's review: the strip's right click is a checklist of every tool (VS Code's activity-bar menu): the views on
   * the rail checked; unchecking one removes it from the strip and lists it under Add to the rail, never in a Hidden
   * section of its own (owner 2026-12-17).
   */
  it.effect('the list is a checklist: unchecking a view on the strip makes it addable again', () =>
    Effect.gen(function* () {
      const { s, counter } = yield* scene
      s.fire(Locator.attr('data-wb-rail', 'left'), 'contextmenu')
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(Locator.attr('data-wb-rail-check', counter))
        .toHaveAttribute('aria-checked', 'true')
        .expect(Locator.attr('data-wb-rail-check', counter))
        .toHaveAttribute('role', 'menuitemcheckbox')
        .expect(Locator.attr('data-wb-rail-add-kind', 'notes'))
        .toHaveAttribute('role', 'menuitem')
        .click(Locator.attr('data-wb-rail-check', counter))
        .expect(Locator.attr('data-wb-rail-item', counter))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-rail-check', counter))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-rail-add-kind', 'counter'))
        .toHaveAccessibleName('Counter')
    }),
  )

  it.effect('Shift+F10 on the strip’s + opens the same checklist, for a keyboard', () =>
    Effect.gen(function* () {
      const { s } = yield* scene
      s.keydown(Locator.attr('data-wb-rail-add', 'left'), 'F10', { shift: true })
        .expect(Locator.attr('data-wb-rail-add', 'left'))
        .toHaveAttribute('aria-expanded', 'true')
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(Locator.attr('role', 'menuitemcheckbox'))
        .toHaveCount(1)
    }),
  )

  it.effect('the right sidebar’s rail menu hides it and closes its shown view', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      yield* Effect.promise(() => registry.load('notes'))
      const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument })
      const s = yield* HtmlScene.make(Host, {})
      const opened = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } })
      const layout = Layouts.openPanel(opened, { kind: 'notes', params: {}, to: { _tag: 'Dock', side: 'right', index: 0 } })
      const model: LayoutModel = { ...part.layoutInit().model, restored: true, layout, loaded: ['notes'] }
      s.given(model)
        .fire(Locator.attr('data-wb-rail', 'right'), 'contextmenu')
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(Locator.attr('data-wb-rail-hide', 'right'))
        .toExist()
        .expect(Locator.attr('data-wb-rail-close', 'right'))
        .toExist()
        .click(Locator.attr('data-wb-rail-hide', 'right'))
        .expect(Locator.attr('data-wb-dock-pane'))
        .toBeAbsent()
    }),
  )

  it.effect("a right click on the sidebar's header opens its menu, whose Hide folds the sidebar until its rail icon opens it", () =>
    Effect.gen(function* () {
      const { s, counter } = yield* scene
      s.fire(Locator.attr('data-wb-dock-header', 'left'), 'contextmenu')
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .resolve(LoadPresets, LayoutMessage.LoadedPresets({ presets: [] }))
        .expect(Locator.inside(Locator.attr('role', 'menu'), Locator.attr('data-wb-dock-toggle', 'left')))
        .toHaveText('Collapse')
        .childEmit(Menu, 'wb-menu-g3', MenuEvents.Picked({ value: 'data-wb-dock-toggle=left' }))
        .expect(Locator.attr('data-wb-dock-pane'))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-rail-item', counter))
        .toHaveAttribute('aria-selected', 'false')
        .click(Locator.attr('data-wb-rail-item', counter))
        .expect(Locator.attr('data-wb-dock-pane', 'top'))
        .toExist()
    }),
  )

  /**
   * Owner 2026-12-18: a right click on the sidebar opens its menu at the mouse, not beside the element (a desktop context
   * menu). The context-menu key, whose `contextmenu` reports no pointer (0, 0), still hangs it off the element.
   */
  it.effect("a right click on the rail's free space opens its list at the pointer, the context-menu key beside the rail", () =>
    Effect.gen(function* () {
      const { s } = yield* scene
      const rail = Locator.attr('data-wb-rail', 'left')
      s.fire(rail, 'contextmenu', { x: 30, y: 420 })
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(rail)
        .toHaveAttribute('data-menu-point', '30,420')
        .fire(rail, 'contextmenu', { x: 30, y: 420 })
        .expect(Locator.attr('data-wb-rail-add', 'left'))
        .toHaveAttribute('aria-expanded', 'false')
        .fire(rail, 'contextmenu', { x: 0, y: 0 })
        .expect(Locator.attr('data-wb-rail-add', 'left'))
        .toHaveAttribute('aria-expanded', 'true')
      assert.isUndefined(s.current.get(rail).attrs?.['data-menu-point'], 'no pointer: beside the rail')
    }),
  )

  it.effect('a right click on a rail view opens its menu at the pointer, the context-menu key on the view', () =>
    Effect.gen(function* () {
      const { s, counter } = yield* scene
      const item = Locator.attr('data-wb-rail-item', counter)
      s.fire(item, 'contextmenu', { x: 24, y: 96 })
        .expect(item)
        .toHaveAttribute('aria-expanded', 'true')
        .expect(item)
        .toHaveAttribute('data-menu-point', '24,96')
        .fire(item, 'contextmenu', { x: 24, y: 96 })
        .expect(item)
        .toHaveAttribute('aria-expanded', 'false')
        .fire(item, 'contextmenu', { x: 0, y: 0 })
        .expect(item)
        .toHaveAttribute('aria-expanded', 'true')
      assert.isUndefined(s.current.get(item).attrs?.['data-menu-point'], 'no pointer: on the view')
    }),
  )

  it.effect("a right click on the sidebar's header opens its menu at the pointer, the context-menu key under its ⋯", () =>
    Effect.gen(function* () {
      const { s } = yield* scene
      const header = Locator.attr('data-wb-dock-header', 'left')
      s.fire(header, 'contextmenu', { x: 140, y: 18 })
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .resolve(LoadPresets, LayoutMessage.LoadedPresets({ presets: [] }))
        .expect(header)
        .toHaveAttribute('data-menu-point', '140,18')
        .fire(header, 'contextmenu', { x: 140, y: 18 })
        .fire(header, 'contextmenu', { x: 0, y: 0 })
        .resolve(LoadPresets, LayoutMessage.LoadedPresets({ presets: [] }))
        .expect(Locator.inside(Locator.attr('role', 'menu'), Locator.attr('data-wb-dock-toggle', 'left')))
        .toExist()
      assert.isUndefined(s.current.get(header).attrs?.['data-menu-point'], 'no pointer: under its ⋯')
    }),
  )

  it.effect("a right click on a group's empty tab strip opens the group's menu, not the browser's", () =>
    Effect.gen(function* () {
      const { s } = yield* scene
      s.fire(Locator.attr('data-wb-strip'), 'contextmenu')
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .mounted(LayoutMenus.keys)
        .resolve(LoadPresets, LayoutMessage.LoadedPresets({ presets: [] }))
        .expect(Locator.attr('data-wb-action', 'splitRight'))
        .toExist()
    }),
  )
})
