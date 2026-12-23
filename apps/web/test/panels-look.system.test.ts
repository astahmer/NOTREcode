import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { desktop, notreCli, openSession, pageCaller, paletteRow, phone, platform, pressKey, seeAttached, seeVisible } from '@notrecode/web-testing'

/**
 * A view opens from the new tab's launcher: one a plugin adds and one the shell draws, on a desktop and on a phone. That
 * every view draws the shared header is `panels-look.effect.test.ts`, which mounts each of them without a browser; this
 * file proves its list misses no kind the page is served.
 *
 * `NOTRECODE_SCREENSHOTS=1` also turns every plugin on, opens every view the launcher then offers and keeps one desktop
 * screenshot of each under `artifacts/panels-look/`, and a phone one of the views the owner's round-9 screenshots showed.
 */
const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'
const phoneKinds = ['access-requests', 'server-clients.clients', 'compositions', 'processes', 'prompts']

/** The repository's `tsconfig` has no `vite/client` types, so the one Vitest feature this test reads declares itself. */
declare global {
  interface ImportMeta {
    readonly glob: (pattern: string) => Record<string, () => Promise<object>>
  }
}

const Contributions = Schema.Array(Schema.Struct({ _tag: Schema.String, id: Schema.optionalKey(Schema.String) }))
const decodeContributions = Schema.decodeUnknownEffect(Contributions)
const panelKinds = (entries: typeof Contributions.Type) => entries.flatMap(entry => (entry._tag === 'PanelKind' && entry.id !== undefined ? [entry.id] : []))

const Plugins = Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })))

/** The plugins a fresh installation leaves off, and `federation`, which the Team view needs: on, the launcher lists every view. */
const everyPlugin = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-panels-look-' })
  const listed = yield* Schema.decodeUnknownEffect(Plugins)(yield* notreCli(home, ['plugins', 'list', '--json']))
  const off = listed.flatMap(plugin => (plugin.status === 'disabled' ? [plugin.id] : []))

  return { NOTRECODE_WEB_ENABLE: [...off, 'federation'].join(',') }
})

const view = (kind: string) => `[data-launcher-view="${kind}"]:visible`

const openLauncher = Effect.fn('launcher open')(function* (page: Page) {
  yield* paletteRow({ page, query: 'Open New tab', value: 'action:panel.open:launcher' })
  yield* seeVisible(page, view('processes'), 20_000)
})

const pick = Effect.fn('launcher view pick')(function* (page: Page, kind: string) {
  yield* openLauncher(page)
  yield* Effect.promise(() => page.locator(view(kind)).first().click())
})

/** For a screenshot only: nothing on screen still says it is busy, or 15 seconds passed and the picture shows it busy. */
const settled = (page: Page) =>
  Effect.promise(() =>
    page
      .waitForFunction(() => [...document.querySelectorAll('[data-wb-loading], [aria-busy="true"]')].every(node => !node.checkVisibility()), undefined, {
        timeout: 15_000,
      })
      .then(
        () => undefined,
        () => undefined,
      ),
  )

describe('panels look', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a plugin’s view and the shell’s own open from the launcher, on a desktop and on a phone',
      () =>
        Effect.gen(function* () {
          const { paths, open } = yield* openSession('[]', { env: screenshots ? yield* everyPlugin : {} })

          for (const viewport of [desktop, phone]) {
            const page = yield* open(viewport)
            yield* seeAttached(page, '#connection[data-status="connected"]')
            yield* openLauncher(page)
            yield* paths.shoot(page, `panels-look/launcher-after-${viewport.name}.png`)
            yield* Effect.promise(() => page.locator(view('processes')).first().click())
            yield* seeVisible(page, '#processes-panel [data-panel-header]', 20_000)
            yield* pick(page, 'settings')
            yield* seeVisible(page, '[data-settings-panel]', 20_000)

            if (viewport === desktop) {
              const call = yield* pageCaller(page)
              const served = panelKinds(yield* decodeContributions((yield* call('ui.contributions', {})).body))
              const modules = yield* Effect.promise(() => Promise.all(Object.values(import.meta.glob('/plugins/*/src/ui-metadata.ts')).map(load => load())))
              const checked = new Set(modules.flatMap(module => Object.values(module).flat()).map(entry => entry?.id))
              assert.isAbove(served.length, 10)
              assert.deepStrictEqual(
                served.filter(kind => !checked.has(kind)),
                [],
                'panels-look.effect.test.ts checks every kind the page is served',
              )
            }
            if (!screenshots) continue
            yield* openLauncher(page)
            const offered = yield* Effect.promise(() =>
              page.locator('[data-launcher-view]:visible').evaluateAll(buttons => buttons.map(button => button.getAttribute('data-launcher-view') ?? '')),
            )
            yield* pressKey(page, 'Escape')
            for (const kind of viewport === desktop ? offered : phoneKinds.filter(each => offered.includes(each))) {
              yield* pick(page, kind)
              yield* settled(page)
              yield* paths.shoot(page, `panels-look/${kind}-after-${viewport.name}.png`)
            }
          }
        }).pipe(Effect.scoped),
      // Two page loads and four views; a run that keeps the screenshots opens some seventy.
      screenshots ? 600_000 : 120_000,
    )
  })
})
