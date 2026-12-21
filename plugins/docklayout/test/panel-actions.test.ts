// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, type Layout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { FocusSelector, LoadLayout, LoadPresets, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView, type PanelHeaderAction, RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * A view's own actions in the frame round it (owner round 29, a mix of both layouts): the host names them per panel and
 * where the panel sits picks the bar. In the main area and on a phone the view's own title row (three primaries at most,
 * two on a phone, Linear's view header); in a sidebar, whose bar replaces the view's header, that bar (two at most, VS
 * Code's view title actions). Every other one folds into that bar's ⋯ menu. A disabled one stays drawn with its reason
 * as its tip, so the bar never jumps. A panel naming none draws none.
 */

/** `p0` (thread t1) in the centre and `p2` (thread t3) in the left sidebar; t2 names no actions. */
const arranged = (): Layout => {
  const first = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } })
  const docked = Layouts.openPanel(first, { kind: 'thread', params: { threadId: 't3' }, to: { _tag: 'Dock', side: 'left', index: 0 } })
  return Layouts.focusGroup(docked, { group: 'g1' })
}

const host = (options: { readonly phone?: boolean } = {}) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(registry)
  return Html.component({ name: 'PanelActionsHost', model: LayoutModel, message: LayoutMessage }).make({
    init: $ => {
      const started = part.layoutInit()
      const model = options.phone === true ? part.layoutUpdate(started.model, LayoutMessage.ChangedViewport({ phone: true })).model : started.model
      return $.set(model).run(...started.commands)
    },
    update: ($, message) => {
      const next = part.layoutUpdate($.model, message)
      return $.set(next.model).run(...next.commands)
    },
    view: (h, model) =>
      view(h, model, {
        wrap: message => message,
        panelActions: (panel): ReadonlyArray<PanelHeaderAction<LayoutMessage>> =>
          panel.params['threadId'] === 't2'
            ? []
            : [
                {
                  id: 'start',
                  title: 'Start a process',
                  icon: 'start-icon',
                  primary: true,
                  disabled: undefined,
                  message: LayoutMessage.ClosedTab({ panel: panel.id }),
                },
                {
                  id: 'preview',
                  title: 'Open preview',
                  icon: 'preview-icon',
                  primary: true,
                  disabled: 'Focus a thread first',
                  message: LayoutMessage.ClosedTab({ panel: panel.id }),
                },
                {
                  id: 'extra',
                  title: 'Restart a process',
                  icon: undefined,
                  primary: true,
                  disabled: undefined,
                  message: LayoutMessage.ClosedTab({ panel: panel.id }),
                },
                {
                  id: 'restart',
                  title: 'Stop every process',
                  icon: undefined,
                  primary: false,
                  disabled: undefined,
                  message: LayoutMessage.ClosedTab({ panel: panel.id }),
                },
              ],
      }),
  })
}

const inline = (scope: Locator.Locator, id?: string) => Locator.inside(scope, Locator.attr('data-wb-panel-action', id))
const strip = Locator.inside(Locator.attr('data-wb-group', 'g1'), Locator.attr('data-wb-strip', 'g1'))
const title = Locator.attr('data-wb-title-actions', 'p0')
const dock = Locator.attr('data-wb-dock', 'left')

describe('panel header actions', () => {
  it.effect('draws a panel’s primary actions in its title row in the main area and in its sidebar bar, and folds the rest into ⋯', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const s = yield* HtmlScene.make(host(), {})
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: arranged(), states: {} }, notice: '' }))
        // The main area's title row fits three primaries, the strip draws none; the sidebar's bar two.
        .expect(inline(title))
        .toHaveCount(3)
        .expect(inline(strip))
        .toHaveCount(0)
        .expect(Locator.attr('data-wb-body', 'p0'))
        .toHaveAttribute('data-wb-title-room', '4')
        .expect(inline(dock))
        .toHaveCount(2)
        .expect(inline(title, 'start'))
        .toHaveAttribute('aria-label', 'Start a process')
        .expect(inline(title, 'start'))
        .toHaveAttribute('data-tip', 'Start a process')
        // Disabled, it stays in its place and says why.
        .expect(inline(title, 'preview'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(inline(title, 'preview'))
        .toHaveAttribute('data-tip', 'Focus a thread first')
        .expect(inline(title, 'restart'))
        .toBeAbsent()
        .expect(Locator.inside(dock, Locator.attr('data-wb-title-actions')))
        .toBeAbsent()
        .expect(inline(dock, 'extra'))
        .toBeAbsent()
        // The sidebar's ⋯ lists what its bar has no room for, before its own entries.
        .click(Locator.inside(dock, Locator.attr('data-wb-menu', 'g3')))
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .resolve(LoadPresets, LayoutMessage.LoadedPresets({ presets: [] }))
        .expect(Locator.inside(dock, Locator.attr('data-wb-panel-action-item', 'extra')))
        .toHaveAttribute('data-menu-item', 'data-wb-panel-action-item=extra')
        .expect(Locator.inside(dock, Locator.attr('data-wb-panel-action-item', 'restart')))
        .toExist()
        .click(Locator.inside(title, Locator.attr('data-wb-menu', 'panel-actions')))
        .expect(Locator.inside(title, Locator.attr('data-wb-panel-action-item', 'restart')))
        .toHaveAttribute('data-menu-item', 'data-wb-panel-action-item=restart')
        .expect(Locator.inside(title, Locator.attr('data-wb-panel-action-item', 'start')))
        .toBeAbsent()
    }),
  )

  it.effect('runs an action’s message on a press, none for a disabled one, and draws none for a panel naming none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(host(), {})
      const withPlain = Layouts.openPanel(arranged(), { kind: 'thread', params: { threadId: 't2' }, to: { _tag: 'Root', edge: 'right' } })
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: withPlain, states: {} }, notice: '' }))
        .expect(inline(Locator.attr('data-wb-group', 'g5')))
        .toHaveCount(0)
        .click(inline(title, 'preview'))
        .expect(Locator.attr('data-wb-tab', 'p0'))
        .toExist()
        .click(inline(title, 'start'))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(Locator.attr('data-wb-tab', 'p0'))
        .toBeAbsent()
    }),
  )

  it.effect('on a phone, draws the shown view’s first two primaries in its title row and the rest behind its ⋯', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const s = yield* HtmlScene.make(host({ phone: true }), {})
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: arranged(), states: {} }, notice: '' }))
        .expect(inline(title))
        .toHaveCount(2)
        .expect(Locator.inside(Locator.attr('data-wb-switcher'), Locator.attr('data-wb-panel-action')))
        .toBeAbsent()
        .click(Locator.inside(title, Locator.attr('data-wb-menu', 'panel-actions')))
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(Locator.inside(title, Locator.attr('data-wb-panel-action-item', 'restart')))
        .toHaveAttribute('data-menu-item', 'data-wb-panel-action-item=restart')
        .expect(Locator.inside(title, Locator.attr('data-wb-panel-action-item', 'extra')))
        .toExist()
    }),
  )
})
