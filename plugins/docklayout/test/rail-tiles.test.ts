// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { Effect } from 'effect'
import { emptyLayout, type Layout, Layouts, Rail, Rails } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { type RailPopoverInputs, RailPopovers, tileMenuKey, type RailLook } from '../src/ui/rail-popovers.ts'
import { FocusSelector, makeLayoutPart } from '../src/ui/update.ts'
import { RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, layoutHost, registerDemoKinds } from './ui-host.ts'

const testKinds = [
  { id: 'notes', title: 'Notes', plugin: 'notes', description: 'Write notes.', category: 'work' },
  { id: 'counter', title: 'Counter', plugin: 'counter', description: 'Count things.', category: 'code' },
  { id: 'usage', title: 'Usage', plugin: 'usage', description: 'Cost and limits.', category: 'system' },
  { id: 'inbox', title: 'Inbox', plugin: 'inbox', description: 'Waiting items.', category: 'people' },
] as const

const icons = {
  notes: iconMasks.clock,
  counter: iconMasks.calendar,
  usage: iconMasks.settings,
  inbox: iconMasks.settings,
}
const iconOfKind = (kind: string | undefined) =>
  kind === 'counter' ? icons.counter : kind === 'usage' ? icons.usage : kind === 'inbox' ? icons.inbox : icons.notes

const layout: Layout = Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'main' } }), {
  kind: 'notes',
  params: {},
  to: { _tag: 'Dock', side: 'left', index: 0 },
})

const host = (options: { readonly look?: RailLook; readonly layout?: Layout } = {}) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const initial: LayoutModel = { ...part.layoutInit().model, restored: true, phone: true, layout: options.layout ?? layout }
  return Html.component({ name: 'RailTilesHost', model: LayoutModel, message: LayoutMessage }).make({
    init: () => initial,
    update: ($, message) => {
      const next = part.layoutUpdate($.model, message)
      return $.set(next.model).run(...next.commands)
    },
    view: (h, model) => {
      const inputs: RailPopoverInputs<LayoutMessage, never> = {
        h,
        model,
        wrap: message => message,
        messages: LayoutMessage,
        kinds: testKinds,
        iconOf: kind => iconOfKind(kind),
        folderIcons: [],
        titleOf: panel => panel.title ?? testKinds.find(kind => kind.id === panel.kind)?.title ?? panel.kind,
        badgeOf: (panel, placement) =>
          panel.kind === 'notes' ? h.span.attr('data-test-badge', panel.id).attr('data-wb-badge-placement', placement).children('3') : null,
        tabPreview: undefined,
        menuItem: item =>
          h.button.attr('type', 'button').attr('role', 'menuitem').attr(item.data[0], item.data[1]).on('click', item.message).children(item.label),
        classes: {
          menuItem: 'menu-item',
          icon: 'icon',
          grow: 'grow',
          railIcon: 'rail-icon',
          railLabel: 'rail-label',
          heading: 'heading',
          chevron: 'chevron',
          folderStack: 'folder-stack',
          folderMini: 'folder-mini',
          iconButton: 'icon-button',
          close: 'close',
        },
      }
      return h.div.children(RailPopovers.phoneMore(inputs, { only: 'head', newTab: true, tiles: options.look === 'rows' ? undefined : {} }))
    },
  })
}

describe('rail tiles', () => {
  it.effect('tiles look draws the rail views and addable views as tiles with the row icon, title, badge and press menu', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(host(), {})
      s.expect(Locator.attr('data-wb-tile', 'notes'))
        .toExist()
        .expect(Locator.attr('data-wb-tile', 'notes'))
        .toHaveAttribute('data-press-menu', '')
        .expect(Locator.attr('data-wb-tile', 'counter'))
        .toExist()
        .expect(Locator.attr('data-wb-tile', 'usage'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-wb-tile', 'notes'), Locator.attr('data-test-badge')))
        .toHaveText('3')
        .expect(Locator.inside(Locator.attr('data-wb-tile', 'notes'), Locator.attr('data-test-badge')))
        .toHaveAttribute('data-wb-badge-placement', 'rail')
        .expect(Locator.attr('data-wb-tile', 'notes'))
        .toHaveText(/Notes/)
        .expect(Locator.attr('data-wb-tile', 'counter'))
        .toHaveText(/Counter/)
      s.expect(Locator.inside(Locator.attr('data-wb-tile', 'notes'), Locator.attr('class', icons.notes))).toExist()
    }),
  )

  it.effect('the phone-more part draws tiles from its tiles input and leaves out its search field when search is false', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const registry = createRegistry<IslandParams>()
      for (const kind of testKinds) registry.registerKind({ ...kind, icon: iconOfKind(kind.id) })
      const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument }, { part: 'phone-more', tiles: { search: false } })
      const s = yield* HtmlScene.make(Host, {})
      const model: LayoutModel = { ...part.layoutInit().model, restored: true, phone: true, layout }
      s.given(model)
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(Locator.attr('data-wb-tile', 'counter'))
        .toExist()
        .expect(Locator.attr('data-wb-rail-add-search', 'left'))
        .toBeAbsent()
    }),
  )

  it.effect('the fold names what is open in pages', () => {
    const opened = Layouts.openPanel(Layouts.openPanel(layout, { kind: 'counter', params: {}, to: { _tag: 'Dock', side: 'right', index: 0 } }), {
      kind: 'usage',
      params: {},
      to: { _tag: 'Dock', side: 'right', index: 1 },
    })
    return Effect.gen(function* () {
      const s = yield* HtmlScene.make(host({ layout: opened }), {})
      s.expect(Locator.inside(Locator.attr('data-wb-open-fold'), Locator.tag('summary'))).toHaveText('3 open pages')
    })
  })

  it.effect('a right click or the context-menu key opens the view’s sheet with its name, description, Pin, Open and Settings when it has settings', () =>
    Effect.gen(function* () {
      const release = pageRegistry.provide({
        ...pageRegistry.of(),
        settingsSections: () => [{ id: 'usage', title: 'Usage', group: 'plugins', plugin: 'usage' }],
      })
      yield* Effect.addFinalizer(() => Effect.sync(release))
      const s = yield* HtmlScene.make(host(), {})
      s.fire(Locator.attr('data-wb-tile', 'counter'), 'contextmenu', { x: 12, y: 18 })
        .expect(Locator.attr('data-wb-tile-sheet', 'counter'))
        .toExist()
        .expect(Locator.attr('data-wb-tile-name'))
        .toHaveText('Counter')
        .expect(Locator.attr('data-wb-tile-description'))
        .toHaveText('Count things.')
        .expect(Locator.attr('data-wb-tile-pin'))
        .toHaveText('Pin to the top')
        .expect(Locator.attr('data-wb-tile-open'))
        .toHaveText('Open')
        .expect(Locator.attr('data-wb-tile-settings'))
        .toBeAbsent()
        .fire(Locator.attr('data-wb-tile', 'usage'), 'contextmenu', { x: 1, y: 2 })
        .expect(Locator.attr('data-wb-tile-sheet', 'usage'))
        .toExist()
        .expect(Locator.attr('data-wb-tile-settings'))
        .toHaveText('Settings')
        .fire(Locator.attr('data-wb-tile', 'notes'), 'contextmenu', { x: 1, y: 2 })
        .expect(Locator.attr('data-wb-tile-sheet', 'notes'))
        .toExist()
        .expect(Locator.attr('data-wb-tile-pin'))
        .toHaveText('Unpin')
        .keydown(Locator.attr('data-wb-tile', 'counter'), 'ContextMenu')
        .expect(Locator.attr('data-wb-tile-sheet', 'counter'))
        .toExist()
    }),
  )

  it.effect('Selecting Open in the sheet opens the view', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(host(), {})
      s.fire(Locator.attr('data-wb-tile', 'counter'), 'contextmenu', { x: 1, y: 2 })
        .click(Locator.attr('data-wb-tile-open'))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(Locator.attr('data-wb-tile-sheet'))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-wb-tile-group', 'pinned'), Locator.attr('data-wb-tile', 'counter')))
        .toExist()
    }),
  )

  it.effect('Selecting Pin in the sheet pins the view and closes the sheet', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(host(), {})
      s.fire(Locator.attr('data-wb-tile', 'counter'), 'contextmenu', { x: 1, y: 2 })
        .expect(Locator.attr('data-wb-tile-sheet', 'counter'))
        .toExist()
        .click(Locator.attr('data-wb-tile-pin'))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(Locator.attr('data-wb-tile-sheet'))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-wb-tile-group', 'pinned'), Locator.attr('data-wb-tile', 'counter')))
        .toExist()
    }),
  )
})

describe('pinned views', () => {
  const update = (model: LayoutModel, kind: string, pinned: boolean) =>
    makeLayoutPart({ registry: createRegistry<IslandParams>(), defaultDocument: emptyDocument }).layoutUpdate(model, LayoutMessage.PinnedView({ kind, pinned }))
      .model

  const visibleLeft = (model: LayoutModel): ReadonlyArray<string> => {
    const left = Layouts.docksOf(model.layout).left
    const hidden = Rail.hiddenOf(left)
    const group = left.group === null ? undefined : model.layout.groups[left.group]
    return (group?.panels ?? []).filter(id => !hidden.includes(id)).map(id => model.layout.panels[id]?.kind ?? '')
  }

  it('pins an absent, an open and a hidden view, and the hidden one ends up first on the rail; unpin hides it', () => {
    const registry = createRegistry<IslandParams>()
    registerDemoKinds(registry)
    const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
    const mainGroup = Layouts.mainGroups(
      Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'main' } }), {
        kind: 'notes',
        params: {},
        to: { _tag: 'Dock', side: 'left', index: 0 },
      }),
    )[0]
    const withCounter = Layouts.openPanel(
      Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'main' } }), {
        kind: 'notes',
        params: {},
        to: { _tag: 'Dock', side: 'left', index: 0 },
      }),
      { kind: 'counter', params: {}, to: { _tag: 'Dock', side: 'left', index: 1 } },
    )
    const counter = Object.values(withCounter.panels).find(panel => panel.kind === 'counter')
    if (counter === undefined) throw new Error('the layout opened counter')
    const hidden = Rails.apply(withCounter, { _tag: 'SetHidden', panel: counter.id, hidden: true })
    const opened = mainGroup === undefined ? hidden : Layouts.openPanel(hidden, { kind: 'usage', params: {}, to: { _tag: 'Center', group: mainGroup } })
    let model: LayoutModel = { ...part.layoutInit().model, restored: true, layout: opened }

    model = update(model, 'inbox', true)
    assert.deepEqual(visibleLeft(model)[0], 'inbox', 'an absent view opens at the top of the rail')
    model = update(model, 'usage', true)
    assert.deepEqual(visibleLeft(model)[0], 'usage', 'an open view moves to the top of the rail')
    assert.strictEqual(Object.values(model.layout.panels).filter(panel => panel.kind === 'usage').length, 1)
    model = update(model, 'counter', true)
    assert.deepEqual(visibleLeft(model)[0], 'counter', 'a hidden view shows again and ends first on the rail')
    assert.notInclude(Rail.hiddenOf(Layouts.docksOf(model.layout).left), counter.id)
    model = update(model, 'counter', false)
    assert.include(Rail.hiddenOf(Layouts.docksOf(model.layout).left), counter.id)
  })
})

describe('tile menu key', () => {
  it('names the sheet of a view', () => {
    expect(tileMenuKey('notes')).toBe('tile:notes')
  })
})
