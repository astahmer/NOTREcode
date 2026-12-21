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
import { layoutHost, emptyDocument } from './ui-host.ts'

/**
 * A panel whose plugin has not registered its kind yet (owner round D8 item 4): a page that restores its layout before
 * the plugins' UI arrives must draw the panel's loading state, never "No plugin provides … panels any more". Once the
 * registry is ready, a kind nobody registered is truly gone and the message (with its recovery) is right.
 */

const scene = (registryReady: boolean, knownKind?: (kind: string) => { readonly title: string } | undefined) => {
  const registry = createRegistry<IslandParams>()
  const { Host } = layoutHost({ registry, defaultDocument: emptyDocument }, { registryReady, knownKind })
  return Host
}

const missing = (Host: ReturnType<typeof scene>) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Host, {})

    const layout = Layouts.openPanel(emptyLayout, { kind: 'gone', params: {} })
    s.resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
    return s
  })

describe('a panel kind the registry does not know', () => {
  it.effect('loads while the plugins’ UI has not registered, then says it is gone once it has', () =>
    Effect.gen(function* () {
      const loading = yield* missing(scene(false))
      loading.expect(Locator.attr('data-wb-panel-loading', 'gone')).toExist()
      loading.expect(Locator.text('No plugin provides')).toBeAbsent()

      const ready = yield* missing(scene(true))
      ready.expect(Locator.text('No plugin provides "gone" panels any more')).toExist()
    }),
  )

  it.effect('wears the title this device last saw while loading, else a quiet bar, never its raw kind id', () =>
    Effect.gen(function* () {
      const known = yield* missing(scene(false, kind => (kind === 'gone' ? { title: 'Gone view' } : undefined)))
      known.expect(Locator.text('Gone view')).toExist()
      known.expect(Locator.attr('data-wb-title-pending')).toBeAbsent()

      const unknown = yield* missing(scene(false))
      unknown.expect(Locator.attr('data-wb-title-pending')).toExist()
      unknown.expect(Locator.text('gone')).toBeAbsent()

      // Once the registry loaded, a kind nobody registers says it is gone, still under the name the person knew.
      const ready = yield* missing(scene(true, () => ({ title: 'Gone view' })))
      ready.expect(Locator.text('Gone view')).toExist()
      ready.expect(Locator.text('No plugin provides "gone" panels any more')).toExist()
    }),
  )
})
