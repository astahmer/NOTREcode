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
 * Where an open side area draws its rail (`LayoutViewInputs.railPlace`): `sidebar` puts the rail's views as rows across
 * the top of the list and its foot under the list, as the Codex app's one sidebar of rows; `column` and a folded area keep
 * the icon column beside the list.
 */

/** A left dock holding two views, folded or open, with a thread in the stage. */
const withLeftDock = (collapsed: boolean): Layout => {
  const center = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' } })
  const first = Layouts.openPanel(center, { kind: 'thread', params: { threadId: 't2' }, to: { _tag: 'Dock', side: 'left', index: 0 } })
  const second = Layouts.openPanel(first, { kind: 'thread', params: { threadId: 't3' }, to: { _tag: 'Dock', side: 'left', index: 1 } })
  return Layouts.toggleDock(second, { side: 'left', collapsed })
}

const host = (place: 'column' | 'sidebar' | undefined) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(part.registry)
  return Html.component({ name: 'RailPlaceHost', model: LayoutModel, message: LayoutMessage }).make({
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
        railFoot: side => (side === 'left' ? h.div.attr('data-test-foot', '').children('Settings') : null),
        ...(place === undefined ? {} : { railPlace: () => place }),
      }),
  })
}

const resolve = (options: { readonly layout: Layout; readonly place: 'column' | 'sidebar' | undefined }) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(host(options.place), {})

    return s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout: options.layout, states: {} }, notice: '' }))
  })

const list = Locator.attr('data-wb-dock-stack', 'left')

describe('where the rail draws', () => {
  it.effect('sidebar, open: the rail is the list’s top rows and its foot sits under the list', () =>
    Effect.gen(function* () {
      const s = yield* resolve({ layout: withLeftDock(false), place: 'sidebar' })
      s.expect(Locator.inside(list, Locator.attr('data-wb-rail', 'left'))).toExist()
      s.expect(Locator.inside(list, Locator.attr('data-rail-place', 'sidebar'))).toHaveCount(2)
      s.expect(Locator.inside(Locator.attr('data-wb-rail', 'left'), Locator.attr('data-wb-rail-item'))).toHaveCount(2)
      s.expect(Locator.inside(Locator.attr('data-wb-rail-foot-zone', 'left'), Locator.attr('data-test-foot'))).toExist()
      // The rail's own foot is not drawn twice, and the + of the column stays out of the rows.
      s.expect(Locator.attr('data-test-foot')).toHaveCount(1)
      s.expect(Locator.attr('data-wb-rail-add', 'left')).toBeAbsent()
    }),
  )

  it.effect('sidebar, folded: the rail stays the column, all that stands of the area', () =>
    Effect.gen(function* () {
      const s = yield* resolve({ layout: withLeftDock(true), place: 'sidebar' })
      s.expect(Locator.attr('data-wb-rail', 'left')).toExist()
      s.expect(Locator.attr('data-rail-place')).toBeAbsent()
      s.expect(Locator.attr('data-wb-rail-add', 'left')).toExist()
    }),
  )

  it.effect('column, and a host that says nothing, keep the rail beside the list', () =>
    Effect.gen(function* () {
      for (const place of ['column', undefined] as const) {
        const s = yield* resolve({ layout: withLeftDock(false), place })
        s.expect(Locator.attr('data-wb-rail', 'left')).toExist()
        s.expect(Locator.inside(list, Locator.attr('data-wb-rail', 'left'))).toBeAbsent()
        s.expect(Locator.attr('data-rail-place')).toBeAbsent()
      }
    }),
  )
})
