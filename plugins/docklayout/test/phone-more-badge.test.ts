// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage } from '../src/ui/model.ts'
import { LoadLayout } from '../src/ui/update.ts'
import { RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, layoutHost, registerDemoKinds } from './ui-host.ts'

/**
 * Owner 2026-12-18, on a phone: a lone blue "3" floated at the very top of the More sheet, beside its title. It was the
 * Notifications row's count, drawn with the rail tile's placement (absolute, over the tile's corner); a sheet row is no
 * positioned box, so the pill hung off the sheet itself. A row's count now sits inline after its label, as a tab's does.
 */
const layout = ['Notifications', 'Usage'].reduce((opened, title) => Layouts.openPanel(opened, { kind: 'notes', params: {}, title }), emptyLayout)

describe('the phone More sheet’s counts', () => {
  it.effect('draws an open panel’s count inline in its row, never pinned to the sheet’s corner', () =>
    Effect.gen(function* () {
      yield* Effect.promise(RailPopoversChunk.fetch)
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const counted = Layouts.panelOrder(layout)[0]?.id ?? ''
      const { Host } = layoutHost(
        { registry, defaultDocument: emptyDocument },
        { part: 'phone-more', badge: panel => (panel.id === counted ? { count: 3, tone: 'accent' } : undefined) },
      )
      const s = yield* HtmlScene.make(Host, {})
      s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(Locator.inside(Locator.attr('data-wb-tab-list-item', counted), Locator.attr('data-wb-badge', counted)))
        .toHaveAttribute('data-wb-badge-placement', 'tab')
    }),
  )
})
