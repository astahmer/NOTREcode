// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { emptyLayout, type Layout, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { emptyDocument, layoutHost, registerDemoKinds } from './ui-host.ts'

/**
 * A phone's tab switcher opens a tab's own menu the way iOS's and Android's tab switchers do: a long press (the page's
 * gesture, `apps/web/src/web/shell/row-press.ts`, which Android also reports as a context menu), a right click, or
 * Shift+F10 / the Menu key. The menu hangs from the switcher item (`tab:<panel>|wb-switch-<panel>`), so the shell's tab
 * menu (Rename, Pin, Close…) draws against it.
 */

const titles = ['Traces', 'Threads', 'Usage'] as const

const threePanels = (): Layout => titles.reduce((layout, title) => Layouts.openPanel(layout, { kind: 'notes', params: {}, title }), emptyLayout)

const switcher = (panel: string) => Locator.attr('data-wb-switch', panel)

const phoneScene = () =>
  Effect.gen(function* () {
    const registry = createRegistry<IslandParams>()
    registerDemoKinds(registry)
    yield* Effect.promise(() => registry.load('notes'))
    const { part, Host } = layoutHost({ registry, defaultDocument: emptyDocument })
    const s = yield* HtmlScene.make(Host, {})

    const layout = threePanels()
    const ids = Layouts.panelOrder(layout).map(panel => panel.id)
    return { s: s.given({ ...part.layoutInit().model, phone: true, restored: true, layout, loaded: ['notes'] }), ids }
  })

describe('phone switcher tab menu', () => {
  it.effect('a switcher item carries the id its menu hangs from and says it has one', () =>
    Effect.gen(function* () {
      const { s, ids } = yield* phoneScene()
      const [first = ''] = ids
      s.expect(switcher(first))
        .toHaveAttribute('id', `wb-switch-${first}`)
        .expect(switcher(first))
        .toHaveAttribute('aria-haspopup', 'menu')
        .expect(switcher(first))
        .toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('a long press (Android reports it as a context menu) opens that tab’s menu, a second one closes it', () =>
    Effect.gen(function* () {
      const { s, ids } = yield* phoneScene()
      const [first = '', second = ''] = ids
      s.fire(switcher(first), 'contextmenu')
        .expect(switcher(first))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(switcher(second))
        .toHaveAttribute('aria-expanded', 'false')
        .fire(switcher(first), 'contextmenu')
        .expect(switcher(first))
        .toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('Shift+F10 and the Menu key open it from the keyboard', () =>
    Effect.gen(function* () {
      const { s, ids } = yield* phoneScene()
      const last = ids.at(-1) ?? ''
      s.keydown(switcher(last), 'F10', { shift: true })
        .expect(switcher(last))
        .toHaveAttribute('aria-expanded', 'true')
        .keydown(switcher(last), 'ContextMenu')
        .expect(switcher(last))
        .toHaveAttribute('aria-expanded', 'false')
    }),
  )
})
