import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { layoutGet, layoutPresetsApply, layoutPresetsGet, layoutPresetsSave, layoutSet } from '@notrecode/runtime-contracts/layout-operations'
import { emptyLayout, type LayoutDocument, Layouts } from '@notrecode/runtime-contracts/layout'
import { layoutPlugin } from '../src/plugin.ts'
import { exposureBase, services } from './harness.ts'

/**
 * Owner round 33 #19: named layouts saved and switched from every channel, not only from the web page's menu. Saving
 * with no document takes the arrangement a device last saved (the person's own, the CLI does not hold one), and applying
 * writes the preset as a device's layout, the device that saved last when none is named.
 */
const one = (kind: string): LayoutDocument => ({ version: 2, layout: Layouts.openPanel(emptyLayout, { kind }), states: {} })

describe('switching named layouts through the kernel', () => {
  it.effect('saves the arrangement a device last saved, or the named device’s, when no document is given', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, layoutPlugin()])
      yield* TestClock.setTime(5)
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: one('usage') })
      yield* TestClock.setTime(7)
      yield* kernel.invoke(layoutSet, { device: 'phone', document: one('traces') })
      yield* kernel.invoke(layoutPresetsSave, { name: 'Latest' })
      assert.deepStrictEqual((yield* kernel.invoke(layoutPresetsGet, { name: 'Latest' })).document, one('traces'))
      yield* kernel.invoke(layoutPresetsSave, { name: 'Laptop', device: 'laptop' })
      assert.deepStrictEqual((yield* kernel.invoke(layoutPresetsGet, { name: 'Laptop' })).document, one('usage'))
    }).pipe(Effect.provide(services)),
  )

  it.effect('refuses to save nothing, naming the way to arrange a layout first', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, layoutPlugin()])
      const refused = yield* Effect.flip(kernel.invoke(layoutPresetsSave, { name: 'Empty' }))
      assert.strictEqual(refused._tag, 'LayoutDocumentMissing')
      assert.include('hint' in refused ? refused.hint : '', 'web')
    }).pipe(Effect.provide(services)),
  )

  it.effect('applies a preset as a device’s layout: the named one, else the one that saved last', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, layoutPlugin()])
      yield* TestClock.setTime(5)
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: one('usage') })
      yield* kernel.invoke(layoutPresetsSave, { name: 'Review', document: one('traces') })
      yield* TestClock.setTime(9)
      assert.deepStrictEqual(yield* kernel.invoke(layoutPresetsApply, { name: 'Review' }), { device: 'laptop', updatedAt: 9 })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, { ...one('traces'), preset: 'Review' })
      yield* kernel.invoke(layoutPresetsApply, { name: 'Review', device: 'desk' })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'desk' })).document, { ...one('traces'), preset: 'Review' })
      const missing = yield* Effect.flip(kernel.invoke(layoutPresetsApply, { name: 'Nope' }))
      assert.strictEqual(missing._tag, 'LayoutPresetMissing')
    }).pipe(Effect.provide(services)),
  )
})
