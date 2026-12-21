// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, type Layout, layoutProblem, Layouts, Rails } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { LoadLayout, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView, RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * A folder's own icon (owner round 31, r31-img6; Arc's and Notion's icon pickers): the host declares the icons a folder
 * may wear, the folder keeps the one picked as data, its tile draws it instead of the preview of its views, and Auto
 * goes back to the preview.
 */
const icons = [
  { name: 'book', icon: 'icon-book' },
  { name: 'target', icon: 'icon-target' },
]

const host = () => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(registry)
  return Html.component({ name: 'RailFolderIconHost', model: LayoutModel, message: LayoutMessage }).make({
    init: $ => {
      const started = part.layoutInit()
      return $.set(started.model).run(...started.commands)
    },
    update: ($, message) => {
      const next = part.layoutUpdate($.model, message)
      return $.set(next.model).run(...next.commands)
    },
    view: (h, model) => view(h, model, { wrap: message => message, folderIcons: icons }),
  })
}

const folded = () => {
  const main = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'main' } })
  const railed = ['t1', 't2'].reduce(
    (current: Layout, threadId, index) => Layouts.openPanel(current, { kind: 'thread', params: { threadId }, to: { _tag: 'Dock', side: 'left', index } }),
    main,
  )
  const panelOf = (thread: string) => Object.values(railed.panels).find(panel => panel.params['threadId'] === thread)?.id ?? ''
  const folder = `f${railed.seq}`
  return { layout: Rails.apply(railed, { _tag: 'Fold', panel: panelOf('t2'), onto: panelOf('t1') }), folder }
}

describe('a rail folder’s icon', () => {
  it('SetFolderIcon keeps the picked icon on the folder; without one it goes back to none', () => {
    const { layout, folder } = folded()
    const picked = Rails.apply(layout, { _tag: 'SetFolderIcon', folder, icon: 'book' })
    expect(layoutProblem(picked)).toBeUndefined()
    expect(Layouts.docksOf(picked).left.folders?.[0]?.icon).toBe('book')
    const auto = Rails.apply(picked, { _tag: 'SetFolderIcon', folder })
    expect(Layouts.docksOf(auto).left.folders?.[0]).not.toHaveProperty('icon')
    expect(Rails.apply(auto, { _tag: 'SetFolderIcon', folder })).toBe(auto)
  })

  it.effect('the tile draws the picked icon instead of its views’ preview; the popover picks it', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const { layout, folder } = folded()
      const tile = Locator.attr('data-wb-rail-folder', folder)
      const s = yield* HtmlScene.make(host(), {})
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
        .expect(Locator.inside(tile, Locator.attr('data-wb-folder-preview', folder)))
        .toExist()
        .click(tile)
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .click(Locator.attr('data-wb-folder-icon', 'target'))
        .expect(Locator.inside(tile, Locator.attr('data-wb-folder-glyph', 'target')))
        .toExist()
        .expect(Locator.inside(tile, Locator.attr('data-wb-folder-preview', folder)))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-folder-icon', 'target'))
        .toHaveAttribute('aria-pressed', 'true')
        .click(Locator.attr('data-wb-folder-icon', ''))
        .expect(Locator.inside(tile, Locator.attr('data-wb-folder-preview', folder)))
        .toExist()
    }),
  )
})
