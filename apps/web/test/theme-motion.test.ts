// @vitest-environment happy-dom
import { afterEach, assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { themeCatalog } from '@notrecode/themes'
import { defineThemeDecoration } from '@notrecode/web-plugin/theme-decoration'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'
import { paintTheme } from '@notrecode/web-plugin/theme-painter'
import type { WebTheme } from '@notrecode/web-plugin/theme'

/**
 * Whether a theme's picture moves (owner round 37: Koi Pond showed a still picture because `web.theme.motion` was off
 * unless set, while DSH animates a backdrop by default). Picking an animated theme is the opt-in: it moves unless the
 * person turned Motion off or the system asks for reduced motion.
 */

const drawn: Array<{ readonly moving: boolean; readonly frameRate: number | undefined }> = []
const recorder = defineThemeDecoration(options => {
  drawn.push({ moving: options.moving, frameRate: options.frameRate })
  return () => undefined
})
const decorations = () =>
  Promise.resolve({
    '@notrecode/themes/theme/koi-pond': () => Promise.resolve({ default: recorder }),
    '@notrecode/themes/theme/scene': () => Promise.resolve({ default: recorder }),
  })

const paint = (theme: WebTheme) =>
  Effect.gen(function* () {
    const scene = yield* SceneKernel.make({
      scene: 'themes',
      fixtures: [{ operation: uiContributions.id, reply: { ok: true, output: JSON.parse(JSON.stringify(themeCatalog)) } }],
    })
    const painted = (next: WebTheme) =>
      Effect.provideService(paintTheme({ theme: next, current: () => true, decorations }), KernelClient, KernelClient.of(scene.client))
    // A built-in theme first takes the last decoration down, so the same request again draws anew.
    yield* painted({ mode: 'light', name: 'default' })
    yield* painted(theme)

    return drawn.at(-1)
  })

/** happy-dom's own browser settings (`matchMedia` reads `prefers-reduced-motion`); every test that declares it, alike. */
declare global {
  var happyDOM: { readonly settings: { readonly device: { prefersReducedMotion: string }; handleDisabledFileLoadingAsSuccess: boolean } }
}

const reduceMotion = (value: 'reduce' | 'no-preference') => {
  globalThis.happyDOM.settings.device.prefersReducedMotion = value
}

afterEach(() => {
  drawn.length = 0
  reduceMotion('no-preference')
})

describe('An animated theme', () => {
  it.effect('moves once picked, with no Motion choice saved', () =>
    Effect.gen(function* () {
      const shown = yield* paint({ mode: 'light', name: 'koi-pond' })
      assert.strictEqual(shown?.moving, true)
    }),
  )

  it.effect("draws at its declared frame budget, which the person's frame rate lowers but never raises", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* paint({ mode: 'light', name: 'koi-pond' }))?.frameRate, 60)
      assert.strictEqual((yield* paint({ mode: 'light', name: 'koi-pond', fps: 15 }))?.frameRate, 15)
      assert.strictEqual((yield* paint({ mode: 'dark', name: 'night-reef' }))?.frameRate, 60, 'a gallery scene draws at 60 too')
      assert.strictEqual((yield* paint({ mode: 'dark', name: 'night-reef', fps: 24 }))?.frameRate, 24)
    }),
  )

  it.effect('holds still when the person turned Motion off', () =>
    Effect.gen(function* () {
      const shown = yield* paint({ mode: 'dark', name: 'koi-pond', motion: false })
      assert.strictEqual(shown?.moving, false)
    }),
  )

  it.effect('holds still when the system asks for reduced motion', () =>
    Effect.gen(function* () {
      reduceMotion('reduce')
      const shown = yield* paint({ mode: 'light', name: 'koi-pond', motion: true })
      assert.strictEqual(shown?.moving, false)
    }),
  )
})
