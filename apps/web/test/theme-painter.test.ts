// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { uiModule } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { pageThemeDecorations } from '@notrecode/web-plugin/page-sources'
import { ThemePart } from '@notrecode/web-plugin/theme-part'
import { themeCatalog } from '@notrecode/themes'
import { toasts } from '@notrecode/web-plugin/toast'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'

/**
 * A theme an installed plugin contributes draws its own decoration (themes-v2 T6): the page reads the plugin's module with
 * `ui.module` when the bundled table has none for it. Red-first: before, the painter returned "no decoration" for any
 * module the page did not bundle.
 */

const source = `export default { _tag: 'ThemeDecoration', decorate: ({ host, name }) => { host.dataset.fixture = name; return () => { delete host.dataset.fixture } } }`

/** The colours of a real contributed theme: the roles are the contract's, not this test's. */
const base = (() => {
  const found = themeCatalog.find(entry => entry._tag === 'Theme' && entry.id === 'dracula')
  if (found?._tag !== 'Theme' || found.dark === undefined) throw new Error('the catalog lost its dracula theme')
  return found.dark
})()

/** What a decoration reference carries on the wire. */
type Decoration = { readonly [key: string]: string }

const theme = (decoration: Decoration) => ({
  _tag: 'Theme',
  plugin: 'fixture-theme',
  id: 'fixture-night',
  title: 'Fixture night',
  provenance: { source: 'a test fixture', license: 'MIT' },
  dark: { colors: base.colors, decoration },
})

/** The notices raised while `run` goes: what the person would read. */
const noticesDuring = Effect.fn('theme painter test notices')(function* <A, E, R>(run: Effect.Effect<A, E, R>) {
  const told: string[] = []
  const stop = toasts.subscribe(input => told.push(input.message))
  yield* run.pipe(Effect.ensuring(Effect.sync(stop)))

  return told
})

const paintMissing = Effect.fn('theme painter test paint missing')(function* (name: string) {
  const kernel = yield* SceneKernel.make({ scene: 'themes', fixtures: [{ operation: uiContributions.id, reply: { ok: true, output: [] } }] })
  return yield* Effect.provideService(ThemePart.paint({ mode: 'dark', name }), KernelClient, KernelClient.of(kernel.client))
})

const paint = Effect.fn('theme painter test paint')(function* (decoration: Decoration, module: { readonly ok: boolean }) {
  const kernel = yield* SceneKernel.make({
    scene: 'themes',
    fixtures: [
      { operation: uiContributions.id, reply: { ok: true, output: [theme(decoration)] } },
      {
        operation: uiModule.id,
        reply: module.ok ? { ok: true, output: { source, sha256: 'x', contentType: 'text/javascript' } } : { ok: false, error: 'UiModuleUnavailable: gone' },
      },
    ],
  })
  return yield* Effect.provideService(ThemePart.paint({ mode: 'dark', name: 'fixture-night' }), KernelClient, KernelClient.of(kernel.client))
})

pageThemeDecorations.provide(() => Promise.resolve({}))

describe('A contributed theme whose decoration the page does not bundle', () => {
  it.effect('draws the decoration from the plugin’s own module', () =>
    Effect.gen(function* () {
      yield* paint({ module: '@fixture/theme/night', name: 'night', path: 'ui/night.js' }, { ok: true })
      assert.equal(document.getElementById('notre-theme-decoration')?.dataset['fixture'], 'night')
    }),
  )

  it.effect('keeps the colours and draws nothing when the plugin’s module is gone', () =>
    Effect.gen(function* () {
      yield* paint({ module: '@fixture/theme/dusk', name: 'dusk', path: 'ui/dusk.js' }, { ok: false })
      assert.isUndefined(document.getElementById('notre-theme-decoration')?.dataset['fixture'])
    }),
  )
})

describe('A picked theme that cannot paint says so once', () => {
  it.effect('paints the default colours and tells how to recover when no plugin contributes the theme', () =>
    Effect.gen(function* () {
      const told = yield* noticesDuring(paintMissing('ghost-theme').pipe(Effect.andThen(paintMissing('ghost-theme'))))
      assert.equal(told.length, 1)
      assert.include(told[0], 'ghost-theme')
      assert.include(told[0], 'Pick another theme')
      assert.include(told[0], 'notre plugins')
      assert.isUndefined(document.documentElement.dataset['theme'])
    }),
  )

  it.effect('keeps the colours and tells once when the decoration’s module is gone, also on a repaint', () =>
    Effect.gen(function* () {
      const told = yield* noticesDuring(
        Effect.gen(function* () {
          const decoration = { module: '@fixture/theme/gone', name: 'gone', path: 'ui/gone.js' }
          yield* paint(decoration, { ok: false })
          yield* paint(decoration, { ok: false })
        }),
      )
      assert.equal(told.length, 1)
      assert.include(told[0], 'Fixture night')
      assert.include(told[0], 'Pick another theme')
      assert.isUndefined(document.getElementById('notre-theme-decoration')?.dataset['fixture'])
      assert.isDefined(document.getElementById('notre-theme-contributed'))
    }),
  )
})
