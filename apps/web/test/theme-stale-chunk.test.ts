// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { themeCatalog } from '@notrecode/themes'
import { Effect, Exit } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { spentTries } from './fixtures/spent-tries.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { paintTheme } from '@notrecode/web-plugin/theme-painter'

/**
 * A build replaced under an open page: the decorations table or a decoration's chunk answers 404 (owner round 35: Koi Pond
 * picked on a page older than the server's build left a white page, `Failed to fetch dynamically imported module …
 * theme-decorations.gen-ChVSyTgj.js`). The theme's colours still paint and the page goes on without its decoration.
 *
 * Red-first: the rejected import was read through `Effect.promise`, a defect no caller catches, which killed the shell.
 */

const koi = { mode: 'dark', name: 'koi-pond' } as const
const stale = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:7340/assets/theme-decorations.gen-ChVSyTgj.js'))

const kernel = Effect.fn('stale chunk kernel')(function* () {
  const scene = yield* SceneKernel.make({
    scene: 'themes',
    fixtures: [{ operation: uiContributions.id, reply: { ok: true, output: JSON.parse(JSON.stringify(themeCatalog)) } }],
  })

  return KernelClient.of(scene.client)
})

const paintWith = (decorations: Parameters<typeof paintTheme>[0]['decorations']) =>
  Effect.gen(function* () {
    const client = yield* kernel()
    return yield* spentTries(Effect.exit(Effect.provideService(paintTheme({ theme: koi, current: () => true, decorations }), KernelClient, client)))
  })

describe('A theme whose decoration chunk is gone after a rebuild', () => {
  it.effect('paints its colours and draws no decoration when the decorations table answers 404', () =>
    Effect.gen(function* () {
      const exit = yield* paintWith(stale)
      assert.deepStrictEqual(exit, Exit.succeed(false))
      assert.strictEqual(document.documentElement.dataset['theme'], 'koi-pond')
      assert.isNull(document.getElementById('notre-theme-decoration'))
      assert.isUndefined(document.documentElement.dataset['decorated'])
    }),
  )

  it.effect('paints its colours and draws no decoration when the decoration module answers 404', () =>
    Effect.gen(function* () {
      const exit = yield* paintWith(() => Promise.resolve({ '@notrecode/themes/theme/koi-pond': stale }))
      assert.deepStrictEqual(exit, Exit.succeed(false))
      assert.strictEqual(document.documentElement.dataset['theme'], 'koi-pond')
      assert.isNull(document.getElementById('notre-theme-decoration'))
    }),
  )
})
