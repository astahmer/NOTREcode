import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { layoutGet, layoutSet } from '@notrecode/docklayout/contracts'
import { layoutPlugin } from '@notrecode/docklayout/plugin'
import { emptyLayout, type LayoutDocument, Layouts } from '@notrecode/docklayout/tree'
import { makeKernel } from '@notrecode/kernel/kernel'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect, Layer } from 'effect'
import {
  viewsCreate,
  viewsEnable,
  viewsList,
  viewsPresetsApply,
  viewsPresetsExport,
  viewsPresetsGet,
  viewsPresetsImport,
  viewsPresetsList,
  viewsPresetsRemove,
  viewsPresetsSave,
  viewsRemove,
  WorkspacePresets,
} from '../src/contracts.ts'
import { viewsPlugin } from '../src/plugin.ts'

/**
 * Workspace presets (views-and-projects V5, VP5/VP6): a whole screen saved under a name (views on or off, each view with
 * its layout and scope), applied, undone, exported and imported.
 */

const services = Layer.provideMerge(temporaryDatabase('views-presets.db'), NodeServices.layer)

const layoutOf = (kind: string): LayoutDocument => ({ version: 2, layout: Layouts.openPanel(emptyLayout, { kind }), states: {} })

const boot = makeKernel([layoutPlugin(), viewsPlugin()])

/** Views on with two views, `main` (notes) and `review` (diff, shown). */
const twoViews = Effect.gen(function* () {
  const kernel = yield* boot
  yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('notes') })
  yield* kernel.invoke(viewsEnable, {})
  yield* kernel.invoke(layoutGet, { device: 'laptop' })
  yield* kernel.invoke(viewsCreate, { name: 'Review', activate: true, projectScope: true, projects: ['/home/me/app'] })
  yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('diff') })

  return kernel
})

describe('workspace presets', () => {
  it.effect('save then apply puts the whole screen back: views, layouts, projects, scope and the view shown', () =>
    Effect.gen(function* () {
      const kernel = yield* twoViews
      const before = yield* kernel.invoke(viewsList, {})
      const saved = yield* kernel.invoke(viewsPresetsSave, { name: 'Two views' })
      assert.deepInclude(saved, { name: 'Two views', enabled: true, views: 2 })
      assert.deepStrictEqual(
        (yield* kernel.invoke(viewsPresetsList, {})).presets.map(preset => preset.name),
        ['Two views'],
      )
      assert.deepStrictEqual((yield* kernel.invoke(viewsPresetsGet, { name: 'Two views' })).workspace, {
        enabled: true,
        active: 'review',
        views: before.list,
      })

      yield* kernel.invoke(viewsRemove, { id: 'review', confirm: true })
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('board') })
      const applied = yield* kernel.invoke(viewsPresetsApply, { name: 'Two views' })
      assert.deepStrictEqual(applied, before, 'the preset’s views replace the listed ones')
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('diff'), 'the device shows the preset’s active view')

      const unknown = yield* Effect.flip(kernel.invoke(viewsPresetsApply, { name: 'Nope' }))
      assert.strictEqual(unknown._tag, 'WorkspacePresetMissing')
      assert.include(unknown.hint, 'notre views presets list')
    }).pipe(Effect.provide(services)),
  )

  it.effect('a preset saved with views off turns views off as views.disable does: one layout, the other views parked', () =>
    Effect.gen(function* () {
      const kernel = yield* twoViews
      const views = (yield* kernel.invoke(viewsList, {})).list
      yield* kernel.invoke(viewsPresetsSave, { name: 'Focus', workspace: { enabled: false, active: 'main', views } })
      assert.isFalse((yield* kernel.invoke(viewsPresetsGet, { name: 'Focus' })).workspace.enabled)

      const off = yield* kernel.invoke(viewsPresetsApply, { name: 'Focus' })
      assert.isFalse(off.enabled)
      assert.deepStrictEqual(
        off.list.map(view => view.id),
        ['main'],
      )
      assert.deepStrictEqual(
        off.parked.map(view => view.id),
        ['review'],
        'set aside, not deleted',
      )
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('notes'), 'the active view’s layout is the device’s')

      const on = yield* kernel.invoke(viewsEnable, {})
      assert.deepStrictEqual(
        on.list.map(view => view.id),
        ['main', 'review'],
        'views.enable brings the parked view back',
      )
    }).pipe(Effect.provide(services)),
  )

  it.effect('apply keeps the screen it replaced as the preset <previous>: applying that undoes it, and again redoes it', () =>
    Effect.gen(function* () {
      const kernel = yield* twoViews
      const before = yield* kernel.invoke(viewsList, {})
      yield* kernel.invoke(viewsPresetsSave, {
        name: 'Blank',
        workspace: { enabled: true, active: 'solo', views: [{ id: 'solo', name: 'Solo', color: '#10b981', projects: [], layout: null, projectScope: false }] },
      })
      const applied = yield* kernel.invoke(viewsPresetsApply, { name: 'Blank' })
      assert.deepStrictEqual(
        applied.list.map(view => view.id),
        ['solo'],
      )
      assert.include(
        (yield* kernel.invoke(viewsPresetsList, {})).presets.map(preset => preset.name),
        WorkspacePresets.previous,
      )

      const undone = yield* kernel.invoke(viewsPresetsApply, { name: WorkspacePresets.previous })
      assert.deepStrictEqual(undone, before, 'the screen before the apply, unchanged')
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('diff'))
      const redone = yield* kernel.invoke(viewsPresetsApply, { name: WorkspacePresets.previous })
      assert.deepStrictEqual(redone, applied)
    }).pipe(Effect.provide(services)),
  )

  it.effect('export then import saves an equal preset; a bad file is refused with what to do', () =>
    Effect.gen(function* () {
      const kernel = yield* twoViews
      yield* kernel.invoke(viewsPresetsSave, { name: 'Two views' })
      const { file } = yield* kernel.invoke(viewsPresetsExport, { name: 'Two views' })
      assert.deepInclude(file, { format: 'notrecode.views.preset', version: 1, name: 'Two views' })

      const imported = yield* kernel.invoke(viewsPresetsImport, { file: JSON.parse(JSON.stringify(file)), name: 'Copy' })
      assert.deepInclude(imported, { name: 'Copy', enabled: true, views: 2 })
      assert.deepStrictEqual((yield* kernel.invoke(viewsPresetsExport, { name: 'Copy' })).file, { ...file, name: 'Copy' })
      assert.deepStrictEqual(
        (yield* kernel.invoke(viewsPresetsGet, { name: 'Copy' })).workspace,
        (yield* kernel.invoke(viewsPresetsGet, { name: 'Two views' })).workspace,
      )

      const bad = yield* Effect.flip(kernel.invoke(viewsPresetsImport, { file: { ...JSON.parse(JSON.stringify(file)), format: 'notrecode.layout' } }))
      assert.strictEqual(bad._tag, 'WorkspacePresetInvalid')
      assert.include(bad.hint, 'notre views presets export')
      assert.notInclude(
        (yield* kernel.invoke(viewsPresetsList, {})).presets.map(preset => preset.name),
        'notrecode.layout',
        'nothing saved',
      )
    }).pipe(Effect.provide(services)),
  )

  it.effect('remove previews without confirm and deletes with it', () =>
    Effect.gen(function* () {
      const kernel = yield* twoViews
      yield* kernel.invoke(viewsPresetsSave, { name: 'Two views' })
      const preview = yield* kernel.invoke(viewsPresetsRemove, { name: 'Two views' })
      assert.isFalse(preview.removed)
      assert.deepInclude(preview.preset, { name: 'Two views', views: 2 })
      assert.lengthOf((yield* kernel.invoke(viewsPresetsList, {})).presets, 1, 'a preview changes nothing')

      const removed = yield* kernel.invoke(viewsPresetsRemove, { name: 'Two views', confirm: true })
      assert.isTrue(removed.removed)
      assert.lengthOf((yield* kernel.invoke(viewsPresetsList, {})).presets, 0)
      assert.strictEqual((yield* Effect.flip(kernel.invoke(viewsPresetsRemove, { name: 'Two views', confirm: true })))._tag, 'WorkspacePresetMissing')
    }).pipe(Effect.provide(services)),
  )
})
