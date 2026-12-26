// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, type Layout, type Panel, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel, type TabPreview } from '../src/ui/model.ts'
import { LoadLayout, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView, RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * The owner's tab switcher request (`ask00091`): the All tabs switcher's highlighted row shows what that tab holds — its
 * name, its project, what it is doing and the last lines its thread said — once the pointer or the arrows rest on it (VS
 * Code's Quick Open list, Raycast's row detail). The preview reads what the page already has, so a row whose thread is
 * gone lists without one, and a phone (390 px) draws no preview: its sheet leaves the room to the rows.
 */

/** Four thread tabs in one strip (`t0`–`t3`), the last one's thread gone by the time the switcher opens. */
const fourThreads = (): Layout =>
  ['t1', 't2', 't3'].reduce(
    (layout: Layout, threadId) => Layouts.openPanel(layout, { kind: 'thread', params: { threadId } }),
    Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't0' } }),
  )

const panelOf = (layout: Layout, thread: string): string => Object.values(layout.panels).find(panel => panel.params['threadId'] === thread)?.id ?? ''

const restored = (layout: Layout) => LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' })

/** What the host knows of a tab, by thread: its project, what it is doing, and what it last said. */
const previews = new Map([
  ['t0', { project: 'notrecode', state: 'Working', lines: ['Ran the checks.', 'All green.'] }],
  ['t1', { project: 'dshfiles', state: 'Needs your answer', lines: ['Which profile?'] }],
])

const previewOf = (panel: Panel): TabPreview | undefined => previews.get(String(panel.params['threadId']))

/**
 * The layout part with its view, drawn from the Model the given messages leave (a rested row previews), with the host's
 * reads of a tab's preview and project.
 */
const host = (options: { readonly messages?: ReadonlyArray<LayoutMessage>; readonly previewOf?: (panel: Panel) => TabPreview | undefined } = {}) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(registry)
  return Html.component({ name: 'TabPreviewHost', model: LayoutModel, message: LayoutMessage }).make({
    init: $ => {
      const started = part.layoutInit()
      const model = (options.messages ?? []).reduce((current, message) => part.layoutUpdate(current, message).model, started.model)
      return $.set(model).run(...started.commands)
    },
    update: ($, message) => {
      const next = part.layoutUpdate($.model, message)
      return $.set(next.model).run(...next.commands)
    },
    view: (h, model) => view(h, model, { wrap: message => message, ...(options.previewOf === undefined ? {} : { tabPreview: options.previewOf }) }),
  })
}

describe('the All tabs switcher’s preview', () => {
  it('waits for a rest on the row, and moving on clears it before a late rest could show it', () => {
    const registry = createRegistry<IslandParams>()
    registerDemoKinds(registry)
    const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
    const send = (model: LayoutModel, message: LayoutMessage) => part.layoutUpdate(model, message).model
    // The arrows move to a row: it holds the highlight and shows nothing yet.
    let model = send(part.layoutInit().model, LayoutMessage.HighlightedTabRow({ row: 'p0' }))
    assert.strictEqual(model.tabHighlight, 'p0')
    assert.strictEqual(model.tabPreview, null)
    // It rested: now it previews.
    model = send(model, LayoutMessage.PreviewSettled({ row: 'p0' }))
    assert.strictEqual(model.tabPreview, 'p0')
    // Moving on drops the preview at once, and the rest that ends later shows nothing.
    model = send(model, LayoutMessage.HighlightedTabRow({ row: 'p3' }))
    assert.strictEqual(model.tabPreview, null)
    model = send(model, LayoutMessage.PreviewSettled({ row: 'p0' }))
    assert.strictEqual(model.tabPreview, null)
    // Closing the switcher drops the highlight, so the next open starts with nothing to preview.
    model = send(model, LayoutMessage.ToggledMenu({ menu: 'tabs:g1' }))
    assert.strictEqual(model.tabHighlight, 'p3')
    model = send(model, LayoutMessage.ToggledMenu({ menu: null }))
    assert.strictEqual(model.tabHighlight, null)
  })

  it.effect('draws the rested row’s name, project, state and last lines, lists a row whose thread is gone without one, and draws none on a phone', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const arranged = fourThreads()
      const rested = panelOf(arranged, 't0')
      const gone = panelOf(arranged, 't3')
      const s = yield* HtmlScene.make(
        host({
          // The fourth tab's thread is gone: the host knows nothing of it any more.
          previewOf: panel => (panel.id === gone ? undefined : previewOf(panel)),
          messages: [LayoutMessage.HighlightedTabRow({ row: rested }), LayoutMessage.PreviewSettled({ row: rested })],
        }),
        {},
      )
      s.resolve(LoadLayout, restored(arranged))
        .click(Locator.attr('data-wb-tabs-menu', 'g1'))
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        // The rested row shows what the tab holds: its name, its project and what it is doing, then what it last said.
        .expect(Locator.attr('data-wb-tab-preview', rested))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-wb-tab-preview', rested), Locator.attr('data-wb-tab-preview-meta', rested)))
        .toHaveText('notrecode · Working')
        .expect(Locator.attr('data-wb-tab-preview', rested))
        .toHaveText(/All green\.$/)
      // A row whose thread is gone is listed all the same, with no preview for it.
      s.expect(Locator.attr('data-wb-tab-list-item', gone)).toExist()
      s.expect(Locator.attr('data-wb-tab-preview', gone)).toBeAbsent()

      // At 390 px a phone draws no strip and no switcher, so nothing rests and nothing previews.
      const phone = yield* HtmlScene.make(host({ previewOf, messages: [LayoutMessage.ChangedViewport({ phone: true })] }), {})
      phone.resolve(LoadLayout, restored(arranged))
      phone.expect(Locator.attr('data-wb-tabs-menu', 'g1')).toBeAbsent()
      phone.expect(Locator.attr('data-wb-tab-preview')).toBeAbsent()
    }),
  )
})
