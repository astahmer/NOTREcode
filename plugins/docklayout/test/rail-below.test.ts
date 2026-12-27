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
 * The rail's section under its views (`LayoutViewInputs.railBelow`): a folded sidebar keeps its thread list out of sight,
 * so the host draws what still runs or waits there — in a box the rail bounds itself, so a long list scrolls inside it
 * and never pushes the rail's views or its foot away.
 */

/** A left dock holding two views, folded or open, with a thread in the stage. */
const withLeftDock = (collapsed: boolean): Layout => {
  const center = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } })
  const first = Layouts.openPanel(center, { kind: 'thread', params: { threadId: 't2' }, to: { _tag: 'Dock', side: 'left', index: 0 } })
  const second = Layouts.openPanel(first, { kind: 'thread', params: { threadId: 't3' }, to: { _tag: 'Dock', side: 'left', index: 1 } })
  return Layouts.toggleDock(second, { side: 'left', collapsed })
}

const host = (options: { readonly drawBelow: boolean }) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(part.registry)
  return Html.component({ name: 'RailBelowHost', model: LayoutModel, message: LayoutMessage }).make({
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
        ...(options.drawBelow
          ? {
              railBelow: (side, state) =>
                side === 'left' && state.collapsed
                  ? h.div.children(...['T1', 'T2', 'T3'].map(title => h.div.attr('data-test-thread', title).children(title)))
                  : null,
            }
          : {}),
      }),
  })
}

const resolve = (options: { readonly layout: Layout; readonly drawBelow: boolean }) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(host({ drawBelow: options.drawBelow }), {})

    return s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: options.layout, states: {} }, notice: '' }))
  })

describe('the rail’s section under its views', () => {
  it.effect('folded, draws what the host answers there, inside the rail and before the rail’s views', () =>
    Effect.gen(function* () {
      const s = yield* resolve({ layout: withLeftDock(true), drawBelow: true })
      s.expect(Locator.inside(Locator.attr('data-wb-rail', 'left'), Locator.attr('data-wb-rail-below', 'left'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-wb-rail-below', 'left'), Locator.attr('data-test-thread'))).toHaveCount(3)
      // The rail keeps every view it draws: the section takes none of their place.
      s.expect(Locator.attr('data-wb-rail-item')).toHaveCount(2)
    }),
  )

  it.effect('open, the section is not drawn and the rail is the one it is without one', () =>
    Effect.gen(function* () {
      const s = yield* resolve({ layout: withLeftDock(false), drawBelow: true })
      s.expect(Locator.attr('data-wb-rail-below')).toBeAbsent()
    }),
  )

  it.effect('a host that draws nothing there leaves the rail as it was', () =>
    Effect.gen(function* () {
      const s = yield* resolve({ layout: withLeftDock(true), drawBelow: false })
      s.expect(Locator.attr('data-wb-rail-below')).toBeAbsent()
      s.expect(Locator.attr('data-wb-rail-scroll', 'left')).toExist()
    }),
  )
})
