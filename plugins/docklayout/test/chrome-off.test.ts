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
 * A layout can leave out the docks' rail (`Dock.rail: false`) and the stage's tab strips (`tabs: false`): t3code's one
 * thread sidebar beside one main column, set by a layout preset rather than a fork of the layout.
 */

/** A thread in the stage, two views in the left dock, folded or open. */
const layoutOf = (options: { readonly collapsed: boolean; readonly rail?: boolean; readonly header?: boolean; readonly tabs?: boolean }): Layout => {
  const center = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } })
  const first = Layouts.openPanel(center, { kind: 'thread', params: { threadId: 't2' }, to: { _tag: 'Dock', side: 'left', index: 0 } })
  const second = Layouts.openPanel(first, { kind: 'thread', params: { threadId: 't3' }, to: { _tag: 'Dock', side: 'left', index: 1 } })
  const folded = Layouts.toggleDock(second, { side: 'left', collapsed: options.collapsed })
  const docks = Layouts.docksOf(folded)
  return {
    ...folded,
    ...(options.tabs === undefined ? {} : { tabs: options.tabs }),
    docks: {
      ...docks,
      left: {
        ...docks.left,
        ...(options.rail === undefined ? {} : { rail: options.rail }),
        ...(options.header === undefined ? {} : { header: options.header }),
      },
    },
  }
}

const host = (options: { readonly foot?: boolean } = {}) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(part.registry)
  return Html.component({ name: 'ChromeOffHost', model: LayoutModel, message: LayoutMessage }).make({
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
        ...(options.foot === true ? { railFoot: () => h.span.attr('data-host-foot', '').children('Settings') } : {}),
      }),
  })
}

const resolve = (layout: Layout, options: { readonly foot?: boolean } = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(host(options), {})

    return s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
  })

describe('a layout without rail or tab strips', () => {
  it.effect('by default the left dock draws its rail and the stage group its tab strip', () =>
    Effect.gen(function* () {
      const s = yield* resolve(layoutOf({ collapsed: false }))
      s.expect(Locator.attr('data-wb-rail', 'left')).toExist()
      s.expect(Locator.attr('data-wb-tabs')).toExist()
      s.expect(Locator.attr('data-wb-stripless')).toBeAbsent()
    }),
  )

  it.effect('`rail: false` keeps the open dock’s list and draws no rail', () =>
    Effect.gen(function* () {
      const s = yield* resolve(layoutOf({ collapsed: false, rail: false }))
      s.expect(Locator.attr('data-wb-rail', 'left')).toBeAbsent()
      s.expect(Locator.attr('data-wb-dock-stack', 'left')).toExist()
    }),
  )

  it.effect('`rail: false` keeps the host’s rail foot as a row under the open dock’s list, and the rail draws it otherwise', () =>
    Effect.gen(function* () {
      const flat = yield* resolve(layoutOf({ collapsed: false, rail: false }), { foot: true })
      flat.expect(Locator.inside(Locator.attr('data-wb-dock-foot', 'left'), Locator.attr('data-host-foot'))).toExist()
      const railed = yield* resolve(layoutOf({ collapsed: false }), { foot: true })
      railed.expect(Locator.inside(Locator.attr('data-wb-rail', 'left'), Locator.attr('data-host-foot'))).toExist()
      railed.expect(Locator.attr('data-wb-dock-foot')).toBeAbsent()
    }),
  )

  it.effect('`rail: false` on a folded dock draws nothing of it', () =>
    Effect.gen(function* () {
      const s = yield* resolve(layoutOf({ collapsed: true, rail: false }))
      s.expect(Locator.attr('data-wb-rail', 'left')).toBeAbsent()
      s.expect(Locator.attr('data-wb-dock-stack', 'left')).toBeAbsent()
    }),
  )

  it.effect('`header: false` draws the dock’s panels without their group header, and the header shows by default', () =>
    Effect.gen(function* () {
      const bare = yield* resolve(layoutOf({ collapsed: false, rail: false, header: false }))
      bare.expect(Locator.attr('data-wb-dock-stack', 'left')).toExist()
      bare.expect(Locator.attr('data-wb-dock-header', 'left')).toBeAbsent()
      bare.expect(Locator.inside(Locator.attr('data-wb-dock', 'left'), Locator.attr('data-wb-body'))).toExist()
      const headed = yield* resolve(layoutOf({ collapsed: false, rail: false }))
      headed.expect(Locator.attr('data-wb-dock-header', 'left')).toExist()
    }),
  )

  it.effect('`tabs: false` draws the stage group’s panel without a tab strip, named after its panel', () =>
    Effect.gen(function* () {
      const s = yield* resolve(layoutOf({ collapsed: false, tabs: false }))
      s.expect(Locator.attr('data-wb-stripless')).toExist()
      s.expect(Locator.inside(Locator.attr('data-wb-stripless'), Locator.attr('data-wb-tabs'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-wb-stripless'), Locator.attr('data-wb-body'))).toExist()
    }),
  )
})
