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
 * A rail view whose plugin is gone (owner round 31, r31-img3): the host names why it cannot open, and the rail stops
 * drawing it, as VS Code drops a view whose extension was uninstalled from its activity bar. Organize rail keeps the row,
 * greyed with the reason and a Remove (`apps/web/test/rail-unavailable.test.ts`).
 */
const host = (gone: ReadonlyArray<string>) => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  const view = makeLayoutView(registry)
  return Html.component({ name: 'RailUnavailableHost', model: LayoutModel, message: LayoutMessage }).make({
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
        unavailable: panel => (gone.includes(String(panel.params['threadId'])) ? 'Its plugin is off' : undefined),
      }),
  })
}

describe('a rail view that cannot open', () => {
  it.effect('is not drawn on the rail; the others are', () =>
    Effect.gen(function* () {
      const main = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 'main' } })
      const layout = ['t1', 't2'].reduce(
        (current: Layout, threadId, index) => Layouts.openPanel(current, { kind: 'thread', params: { threadId }, to: { _tag: 'Dock', side: 'left', index } }),
        main,
      )
      const panelOf = (thread: string) => Object.values(layout.panels).find(panel => panel.params['threadId'] === thread)?.id ?? ''
      const s = yield* HtmlScene.make(host(['t2']), {})
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
        .expect(Locator.attr('data-wb-rail-item', panelOf('t1')))
        .toExist()
        .expect(Locator.attr('data-wb-rail-item', panelOf('t2')))
        .toBeAbsent()
    }),
  )
})
