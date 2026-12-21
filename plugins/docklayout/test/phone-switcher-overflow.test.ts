// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { emptyLayout, type Layout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage } from '../src/ui/model.ts'
import { FocusSelector } from '../src/ui/update.ts'
import { RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, layoutHost, registerDemoKinds } from './ui-host.ts'

/** A phone switcher offers access to every open panel beyond its strip. */
/** The titles the four panels carry: the ids are the layout's own (`p0`, `p2`, …). */
const titles = ['Traces', 'Threads', 'Usage', 'Review'] as const

/** Four open panels, the last one shown: the case a phone cannot show without a way past the strip's edge. */
const fourPanels = (): Layout => {
  const opened = titles.reduce((layout, title) => Layouts.openPanel(layout, { kind: 'notes', params: {}, title }), emptyLayout)
  const last = Layouts.panelOrder(opened).at(-1)
  return last === undefined ? opened : Layouts.activatePanel(opened, { panel: last.id })
}

const switcher = (panel: string) => Locator.attr('data-wb-switch', panel)
const more = Locator.attr('data-wb-panels-more')

const phoneScene = () =>
  Effect.gen(function* () {
    const registry = createRegistry<IslandParams>()
    registerDemoKinds(registry)
    yield* Effect.promise(() => registry.load('notes'))
    yield* Effect.promise(RailPopoversChunk.fetch)
    const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument })
    const s = yield* HtmlScene.make(Host, {})

    const layout = fourPanels()
    const ids = Layouts.panelOrder(layout).map(panel => panel.id)
    return { s: s.given({ ...part.layoutInit().model, phone: true, restored: true, layout, loaded: ['notes'] }), ids }
  })

describe('phone switcher overflow', () => {
  it.effect('offers every open panel past the strip edge behind a 44 px More panels button', () =>
    Effect.gen(function* () {
      const { s, ids } = yield* phoneScene()
      const last = ids.at(-1) ?? ''
      s.expect(switcher(last))
        .toHaveAttribute('aria-selected', 'true')
        .expect(more)
        .toHaveAttribute('aria-expanded', 'false')
        .expect(more)
        .toHaveAttribute('aria-haspopup', 'menu')
        .expect(more)
        .toHaveAttribute('aria-label', 'More panels (4)')
        .click(more)
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(more)
        .toHaveAttribute('aria-expanded', 'true')
        .click(more)
        .expect(more)
        .toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('shows the panel picked from the list and closes it', () =>
    Effect.gen(function* () {
      const { s, ids } = yield* phoneScene()
      const [, second = ''] = ids
      s.click(more)
        .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
        .expect(Locator.attr('data-wb-tab-list-item', second))
        .toHaveAttribute('data-menu-item', `data-wb-tab-list-item=${second}`)
        .childEmit(Menu, 'wb-panels-more', MenuEvents.Picked({ value: `data-wb-tab-list-item=${second}` }))
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(switcher(second))
        .toHaveAttribute('aria-selected', 'true')
        .expect(more)
        .toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('draws no More panels button for a single panel', () =>
    Effect.gen(function* () {
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      yield* Effect.promise(() => registry.load('notes'))
      yield* Effect.promise(RailPopoversChunk.fetch)
      const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument })
      const s = yield* HtmlScene.make(Host, {})
      const layout = Layouts.openPanel(emptyLayout, { kind: 'notes', params: {}, title: 'Traces' })
      s.given({ ...part.layoutInit().model, phone: true, restored: true, layout, loaded: ['notes'] })
        .expect(more)
        .toBeAbsent()
    }),
  )
})
