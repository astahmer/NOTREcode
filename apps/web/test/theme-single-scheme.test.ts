// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { pageThemeDecorations } from '@notrecode/web-plugin/page-sources'
import { themeDecorations } from '../src/web/theme-decorations.gen.ts'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { themeCatalog } from '@notrecode/themes'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'
import { ThemePart } from '@notrecode/web-plugin/theme-part'

/**
 * A theme made for one scheme paints that scheme whatever the page's mode: Night Reef, Snow Pines and the other dark
 * gallery themes picked on a light page showed the default light colours and no picture (owner round 40, img8), because
 * the painter read the light half they do not have. VS Code does the same with a dark-only colour theme: picking it
 * makes the window dark.
 *
 * Red-first: before the fix, `data-scheme` stayed `light` and no decoration came up.
 */

const root = () => document.documentElement

const clientOf = Effect.fn('single scheme kernel')(function* () {
  const kernel = yield* SceneKernel.make({
    scene: 'themes',
    fixtures: [{ operation: uiContributions.id, reply: { ok: true, output: JSON.parse(JSON.stringify(themeCatalog)) } }],
  })

  return KernelClient.of(kernel.client)
})

pageThemeDecorations.provide(() => Promise.resolve(themeDecorations))

describe('A theme made for one scheme', () => {
  it.effect('paints its own scheme and its picture on a page set to the other one', () =>
    Effect.gen(function* () {
      const client = yield* clientOf()
      const paint = (theme: { readonly mode: 'light' | 'dark' | 'system'; readonly name: string }) =>
        Effect.provideService(ThemePart.paint({ ...theme, motion: false }), KernelClient, client)

      yield* paint({ mode: 'light', name: 'night-reef' })
      assert.strictEqual(root().dataset['scheme'], 'dark', 'a dark-only theme paints dark on a light page')
      assert.strictEqual(root().style.colorScheme, 'dark')
      assert.isNotNull(document.getElementById('notre-theme-decoration'), 'and draws its picture')
      assert.strictEqual(root().dataset['schemeMode'], 'light', 'the person’s mode is kept for the switch')

      yield* paint({ mode: 'dark', name: 'honu-lagoon' })
      assert.strictEqual(root().dataset['scheme'], 'light', 'a light-only theme paints light on a dark page')
      assert.isNotNull(document.getElementById('notre-theme-decoration'))

      yield* paint({ mode: 'light', name: 'koi-pond' })
      assert.strictEqual(root().dataset['scheme'], 'light', 'a theme with both keeps the page’s mode')
    }),
  )
})
