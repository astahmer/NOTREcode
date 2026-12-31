// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, Layouts, type Layout } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { LoadLayout, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView, ShowBody } from '../src/ui/view.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * A kind the person renamed (`web.panelNames`: Discover named Plugins) shows that name on the panel's own page too: the
 * plugin writes its declared title in the page header, so the body names the person's word for the page's rule to draw
 * instead. A panel with a title of its own carries nothing.
 */
const scene = (layout: Layout) =>
  Effect.gen(function* () {
    const registry = createRegistry<IslandParams>()
    registerDemoKinds(registry)
    registry.rename({ notes: 'Jottings' })
    const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
    const view = makeLayoutView(registry)
    const Host = Html.component({ name: 'RenamedKindHost', model: LayoutModel, message: LayoutMessage }).make({
      init: $ => {
        const started = part.layoutInit()
        return $.set(started.model).run(...started.commands)
      },
      update: ($, message) => {
        const next = part.layoutUpdate($.model, message)
        return $.set(next.model).run(...next.commands)
      },
      view: (h, model) => view(h, model, { wrap: message => message }),
    })
    const s = yield* HtmlScene.make(Host, {})
    s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
    s.expectMount(ShowBody({ key: 'notes' }))

    return { s, panel: Layouts.panelOrder(layout)[0]?.id ?? '' }
  })

describe('a renamed kind on its panel page', () => {
  it.effect('names the person’s word on the body of an untitled panel of that kind', () =>
    Effect.gen(function* () {
      const { s, panel } = yield* scene(Layouts.openPanel(emptyLayout, { kind: 'notes', params: {} }))
      s.expect(Locator.attr('data-wb-body', panel)).toHaveAttribute('data-wb-kind-name', 'Jottings')
    }),
  )

  it.effect('names nothing on a panel with a title of its own', () =>
    Effect.gen(function* () {
      const { s, panel } = yield* scene(Layouts.openPanel(emptyLayout, { kind: 'notes', params: {}, title: 'Mine' }))
      s.expect(Locator.attr('data-wb-body', panel)).toHaveAttribute('data-wb-kind-name', false)
    }),
  )
})
