import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { layoutGet, layoutPresetsApply, layoutPresetsGet, layoutPresetsSave, layoutSet } from '@notrecode/runtime-contracts/layout-operations'
import { Documents, emptyLayout, LayoutDocument, Layouts } from '@notrecode/runtime-contracts/layout'
import { layoutPlugin } from '../src/plugin.ts'
import { services } from './harness.ts'

/**
 * Project scope is part of a layout (views-and-projects VP4): `projectScope` on the layout, absent meaning off. It
 * crosses the checked document boundary and travels with a layout preset unchanged.
 */

const scoped = (projectScope: boolean): LayoutDocument => ({
  version: 2,
  layout: { ...Layouts.openPanel(emptyLayout, { kind: 'threads' }), projectScope },
  states: {},
})

describe('a layout with project scope', () => {
  it('decodes and encodes through the checked document, absent staying absent', () => {
    const document = scoped(true)
    const encoded = Schema.encodeSync(LayoutDocument)(document)
    assert.deepStrictEqual(Schema.decodeUnknownSync(LayoutDocument)(JSON.parse(JSON.stringify(encoded))), document)
    const plain: LayoutDocument = { version: 2, layout: Layouts.openPanel(emptyLayout, { kind: 'threads' }), states: {} }
    assert.isFalse('projectScope' in Schema.decodeUnknownSync(LayoutDocument)(plain).layout, 'absent means off and is not filled in')
    assert.strictEqual(Schema.decodeUnknownExit(LayoutDocument)({ ...document, layout: { ...document.layout, projectScope: 'yes' } })._tag, 'Failure')
  })

  it.effect('survives the stored document read', () =>
    Effect.gen(function* () {
      const document = yield* Documents.decodeDocument(Schema.encodeSync(LayoutDocument)(scoped(false)))
      assert.strictEqual(document.layout.projectScope, false)
    }),
  )

  it.effect('is kept by docklayout.set and by a layout preset saved and applied', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* makeKernel([layoutPlugin()])
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: scoped(true) })
      assert.strictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document?.layout.projectScope, true)
      yield* kernel.invoke(layoutPresetsSave, { name: 'Scoped', device: 'laptop' })
      assert.strictEqual((yield* kernel.invoke(layoutPresetsGet, { name: 'Scoped' })).document.layout.projectScope, true)
      yield* kernel.invoke(layoutSet, { device: 'phone', document: scoped(false) })
      yield* kernel.invoke(layoutPresetsApply, { name: 'Scoped', device: 'phone' })
      assert.strictEqual((yield* kernel.invoke(layoutGet, { device: 'phone' })).document?.layout.projectScope, true)
    }).pipe(Effect.provide(services)),
  )

  // VP18 (owner, 2026-12-18): a view is a saved layout, so a saved layout keeps which projects its bubbles show and their
  // order, and applying it brings them back.
  it.effect('keeps the bubbles’ projects in order through a preset saved, changed and applied again', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* makeKernel([layoutPlugin()])
      const withBubbles = (projects: ReadonlyArray<string>): LayoutDocument => ({ ...scoped(true), layout: { ...scoped(true).layout, projects } })
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: withBubbles(['/x', '/y']) })
      yield* kernel.invoke(layoutPresetsSave, { name: 'A', device: 'laptop' })
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: withBubbles(['/y', '/z']) })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document?.layout.projects, ['/y', '/z'])
      yield* kernel.invoke(layoutPresetsApply, { name: 'A', device: 'laptop' })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document?.layout.projects, ['/x', '/y'])
    }).pipe(Effect.provide(services)),
  )

  const withOrder = (apps: ReadonlyArray<string>): LayoutDocument => ({ ...scoped(true), layout: { ...scoped(true).layout, apps } })

  // VP26 (owner, 2026-12-22): the project apps' order is the layout's too, so a saved layout brings it back.
  it.effect('keeps the project apps’ order through a preset saved and applied', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* makeKernel([layoutPlugin()])
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: withOrder(['workspace.history', 'threads']) })
      yield* kernel.invoke(layoutPresetsSave, { name: 'A', device: 'laptop' })
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: withOrder(['threads']) })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document?.layout.apps, ['threads'])
      yield* kernel.invoke(layoutPresetsApply, { name: 'A', device: 'laptop' })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document?.layout.apps, ['workspace.history', 'threads'])
    }).pipe(Effect.provide(services)),
  )

  it('refuses a project apps order that is not panel kinds', () => {
    const document = scoped(true)
    assert.strictEqual(Schema.decodeUnknownExit(LayoutDocument)({ ...document, layout: { ...document.layout, apps: [1] } })._tag, 'Failure')
  })

  it('refuses an empty project path, and absent stays absent', () => {
    const document = scoped(true)
    assert.strictEqual(Schema.decodeUnknownExit(LayoutDocument)({ ...document, layout: { ...document.layout, projects: [''] } })._tag, 'Failure')
    assert.isFalse('projects' in Schema.decodeUnknownSync(LayoutDocument)(Schema.encodeSync(LayoutDocument)(document)).layout)
  })
})
