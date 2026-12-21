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
import { makeLayoutView } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * The rail's two sections (owner round 31, r31-img7; VS Code's activity bar keeps Accounts and Manage at its foot, the
 * macOS Dock splits apps from folders): a view dragged to the foot stays there, under the rail's +, and comes back to the
 * top the same way; a host's foot launcher (Notifications, Board) lifted to the top is drawn there by the host.
 */
const railed = () => {
  const main = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'main' } })
  const layout = ['t1', 't2', 't3'].reduce(
    (current: Layout, threadId, index) => Layouts.openPanel(current, { kind: 'thread', params: { threadId }, to: { _tag: 'Dock', side: 'left', index } }),
    main,
  )
  const panelOf = (thread: string) => Object.values(layout.panels).find(panel => panel.params['threadId'] === thread)?.id ?? ''
  return { layout, panelOf }
}

const topOf = (layout: Layout) => Rails.entries(layout, { side: 'left', hidden: 'skip' }).flatMap(entry => (entry._tag === 'Panel' ? [entry.panel] : []))

describe('the rail’s top and foot sections', () => {
  it('SetSection moves a view to the foot and back; the top no longer draws it', () => {
    const { layout, panelOf } = railed()
    const down = Rails.apply(layout, { _tag: 'SetSection', item: panelOf('t2'), section: 'foot' })
    expect(layoutProblem(down)).toBeUndefined()
    expect(Layouts.docksOf(down).left.foot).toEqual([panelOf('t2')])
    expect(topOf(down)).toEqual([panelOf('t1'), panelOf('t3')])
    const up = Rails.apply(down, { _tag: 'SetSection', item: panelOf('t2'), section: 'top' })
    expect(Layouts.docksOf(up).left).not.toHaveProperty('foot')
    expect(topOf(up)).toContain(panelOf('t2'))
    expect(Rails.apply(up, { _tag: 'SetSection', item: panelOf('t2'), section: 'top' })).toBe(up)
  })

  it('SetSection lifts a host launcher to the top section, at its place, and puts it back', () => {
    const { layout } = railed()
    const lifted = Rails.apply(Rails.apply(layout, { _tag: 'SetSection', item: 'inbox:open-notifications', section: 'top', side: 'left' }), {
      _tag: 'SetSection',
      item: 'backlog:open-board',
      section: 'top',
      side: 'left',
      index: 0,
    })
    expect(Layouts.docksOf(lifted).left.lifted).toEqual(['backlog:open-board', 'inbox:open-notifications'])
    const back = Rails.apply(lifted, { _tag: 'SetSection', item: 'backlog:open-board', section: 'foot', side: 'left' })
    expect(Layouts.docksOf(back).left.lifted).toEqual(['inbox:open-notifications'])
  })

  it('a view dragged onto the foot zone joins the foot; dragged back to the rail it leaves it', () => {
    const registry = createRegistry<IslandParams>()
    registerDemoKinds(registry)
    const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
    const { layout, panelOf } = railed()
    let model: LayoutModel = { ...part.layoutInit().model, restored: true, layout }
    const drag = (panel: string, target: Parameters<typeof LayoutMessage.PointerMoved>[0]['target']) => {
      model = part.layoutUpdate(model, LayoutMessage.PressedTab({ panel, x: 20, y: 80, button: 0 })).model
      model = part.layoutUpdate(model, LayoutMessage.PointerMoved({ x: 20, y: 600, target, extent: 0, width: 1000, height: 800 })).model
      model = part.layoutUpdate(model, LayoutMessage.PointerReleased()).model
      expect(layoutProblem(model.layout)).toBeUndefined()
    }
    drag(panelOf('t1'), { _tag: 'Dock', side: 'left', index: 0, section: 'foot' })
    expect(Layouts.docksOf(model.layout).left.foot).toEqual([panelOf('t1')])
    drag(panelOf('t1'), { _tag: 'Dock', side: 'left', index: 0 })
    expect(Layouts.docksOf(model.layout).left.foot ?? []).toEqual([])
    expect(topOf(model.layout)[0]).toBe(panelOf('t1'))
  })

  it.effect('the view draws a foot view in the foot zone and a lifted launcher where the host draws the top section', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
      const view = makeLayoutView(registry)
      const host = Html.component({ name: 'RailSectionsHost', model: LayoutModel, message: LayoutMessage }).make({
        init: $ => {
          const started = part.layoutInit()
          return $.set(started.model).run(...started.commands)
        },
        update: ($, message) => {
          const next = part.layoutUpdate($.model, message)
          return $.set(next.model).run(...next.commands)
        },
        view: (h, model) =>
          view(h, model, {
            wrap: message => message,
            railFoot: () => h.span.attr('data-host-foot', '').children('foot'),
            railTop: (_side, lifted) => (lifted.length === 0 ? null : h.span.attr('data-host-top', lifted.join(','))),
          }),
      })
      const { layout, panelOf } = railed()
      const arranged = Rails.apply(Rails.apply(layout, { _tag: 'SetSection', item: panelOf('t3'), section: 'foot' }), {
        _tag: 'SetSection',
        item: 'inbox:open-notifications',
        section: 'top',
        side: 'left',
      })
      const s = yield* HtmlScene.make(host, {})
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: arranged, states: {} }, notice: '' }))
        .expect(Locator.inside(Locator.attr('data-wb-rail-foot-zone', 'left'), Locator.attr('data-wb-rail-item', panelOf('t3'))))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-wb-rail-group'), Locator.attr('data-wb-rail-item', panelOf('t3'))))
        .toBeAbsent()
        .expect(Locator.attr('data-host-top', 'inbox:open-notifications'))
        .toExist()
    }),
  )
})
