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
import { LoadLayout, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * The side area's head folded (owner r-y3): the rail keeps its toggle, and the rest of the head — Back, Forward, the
 * places walked, New thread and the palette — opens the stage's top-left tab strip, so the tabs start right after a
 * compact group and take the width the open sidebar used to reserve. Open, the whole head sits across the rail and the
 * thread column, the group aligned with the sidebar's edge.
 */

/** A thread tab in the stage and a thread column docked left: `g1` and the dock's group. */
const withLeftDock = (collapsed: boolean): Layout => {
  const center = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } })
  const docked = Layouts.openPanel(center, { kind: 'thread', params: { threadId: 't2' }, to: { _tag: 'Dock', side: 'left', index: 0 } })
  return Layouts.toggleDock(docked, { side: 'left', collapsed })
}

const registry = () => {
  const created = createRegistry<IslandParams>()
  registerDemoKinds(created)
  return created
}

const host = () => {
  const part = makeLayoutPart({ registry: registry(), defaultDocument: emptyDocument })
  const view = makeLayoutView(part.registry)
  return Html.component({ name: 'SidebarHeadHost', model: LayoutModel, message: LayoutMessage }).make({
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
        dockTop: (side, state) =>
          side === 'left'
            ? {
                bar: h.div.attr('data-head-bar', state.collapsed ? 'rail' : 'open').children('toggle'),
                lead: state.collapsed ? h.div.attr('data-head-lead', '').children('back forward places new palette') : null,
              }
            : null,
      }),
  })
}

const resolve = (layout: Layout) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(host(), {})

    return s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
  })

describe('the side area’s head', () => {
  it.effect('folded, keeps the toggle over the rail and opens the top-left strip with the compact group, no overhang', () =>
    Effect.gen(function* () {
      const layout = withLeftDock(true)
      const group = Layouts.mainGroups(layout)[0] ?? ''
      const s = yield* resolve(layout)
      // The rail's cell holds the toggle alone; the stage header carries the rest, before its tabs.
      s.expect(Locator.inside(Locator.attr('data-wb-dock-top', 'left'), Locator.attr('data-head-bar', 'rail'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-wb-dock-top', 'left'), Locator.attr('data-head-lead'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-wb-group', group), Locator.attr('data-head-lead'))).toExist()
      // Folded, the bar is the rail's width: the tabs no longer start a thread column to its right.
      s.expect(Locator.attr('data-wb-dock-top', 'left')).toHaveAttribute('data-folded', '')
      s.expect(Locator.attr('data-wb-dock-top', 'left')).toHaveAttribute('style', 'width:60px')
    }),
  )

  it.effect('open, draws the whole head across the rail and the column, with no lead in the strip', () =>
    Effect.gen(function* () {
      const s = yield* resolve(withLeftDock(false))
      s.expect(Locator.inside(Locator.attr('data-wb-dock-top', 'left'), Locator.attr('data-head-bar', 'open'))).toExist()
      s.expect(Locator.attr('data-head-lead')).toBeAbsent()
      s.expect(Locator.attr('data-head-bar', 'open')).toHaveText('toggle')
    }),
  )
})
