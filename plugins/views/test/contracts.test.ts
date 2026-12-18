import { assert, describe, it } from '@effect/vitest'
import { emptyLayout, type LayoutDocument, Layouts } from '@notrecode/docklayout/tree'
import { Schema } from 'effect'
import { View, ViewColor, ViewId, viewsOperations, viewsPresetsRemove, viewsRemove, Workspace, WorkspacePresetFile } from '../src/contracts.ts'

/** The views contracts (views-and-projects V1): what a view and the workspace are, and the operations every channel gets. */

const layout: LayoutDocument = { version: 2, layout: { ...Layouts.openPanel(emptyLayout, { kind: 'threads' }), projectScope: true }, states: {} }

const work: View = { id: 'work', name: 'Work', color: '#3b82f6', projects: ['/home/me/app', '/home/me/lib'], layout, projectScope: true }
const play: View = { id: 'play', name: 'Play', color: '#f59e0b', projects: [], layout, projectScope: false }

const roundTrip = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S['Type']) =>
  Schema.decodeUnknownSync(schema)(JSON.parse(JSON.stringify(Schema.encodeSync(schema)(value))))

describe('views contracts', () => {
  it('a view round-trips with its layout, its projects and its scope; a bad id, colour or project is refused', () => {
    assert.deepStrictEqual(roundTrip(View, work), work)
    assert.strictEqual(Schema.decodeUnknownExit(View)({ ...work, id: '' })._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownExit(View)({ ...work, color: 'blue' })._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownExit(View)({ ...work, projects: [''] })._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownExit(View)({ ...work, name: '   ' })._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownExit(ViewId)('has space')._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownSync(ViewColor)('#A1b2C3'), '#A1b2C3')
    assert.strictEqual(
      Schema.decodeUnknownExit(View)({ ...work, layout: { ...layout, layout: { ...layout.layout, active: 'g9' } } })._tag,
      'Failure',
      'the layout is the checked docklayout document',
    )
  })

  it('a workspace round-trips; its active view is one of its list, its ids unique, its list never empty', () => {
    const workspace: Workspace = { enabled: true, active: 'work', list: [work, play], parked: [] }
    assert.deepStrictEqual(roundTrip(Workspace, workspace), workspace)
    const off: Workspace = { enabled: false, active: 'work', list: [work], parked: [play] }
    assert.deepStrictEqual(roundTrip(Workspace, off), off, 'views off: one implicit view, the others parked')
    assert.strictEqual(Schema.decodeUnknownExit(Workspace)({ ...workspace, active: 'gone' })._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownExit(Workspace)({ ...workspace, active: 'play', list: [work], parked: [play] })._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownExit(Workspace)({ ...workspace, list: [] })._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownExit(Workspace)({ ...workspace, parked: [work] })._tag, 'Failure', 'an id is listed once')
  })

  it('a workspace preset file round-trips and names its format', () => {
    const file: WorkspacePresetFile = {
      format: 'notrecode.views.preset',
      version: 1,
      name: 'Two views',
      workspace: { enabled: true, active: 'play', views: [work, play] },
    }
    assert.deepStrictEqual(roundTrip(WorkspacePresetFile, file), file)
    assert.strictEqual(Schema.decodeUnknownExit(WorkspacePresetFile)({ ...file, format: 'other' })._tag, 'Failure')
    assert.strictEqual(Schema.decodeUnknownExit(WorkspacePresetFile)({ ...file, workspace: { ...file.workspace, active: 'gone' } })._tag, 'Failure')
  })

  it('the destructive operations preview without confirm and refuse any confirm but true', () => {
    for (const operation of [viewsRemove, viewsPresetsRemove]) {
      const named = operation === viewsRemove ? { id: 'work' } : { name: 'Two views' }
      assert.deepStrictEqual(Schema.decodeUnknownSync(operation.input)(named), named, `${operation.id}: no confirm is a preview`)
      assert.strictEqual(Schema.decodeUnknownExit(operation.input)({ ...named, confirm: true })._tag, 'Success')
      assert.strictEqual(Schema.decodeUnknownExit(operation.input)({ ...named, confirm: false })._tag, 'Failure')
    }
  })

  it('declares the views and workspace preset families, every write saying it runs only when the user asked', () => {
    assert.deepStrictEqual(
      viewsOperations.map(operation => operation.id),
      [
        'views.list',
        'views.watch',
        'views.create',
        'views.update',
        'views.switch',
        'views.move',
        'views.remove',
        'views.enable',
        'views.disable',
        'views.devices.list',
        'views.devices.set',
        'views.presets.list',
        'views.presets.get',
        'views.presets.save',
        'views.presets.apply',
        'views.presets.remove',
        'views.presets.export',
        'views.presets.import',
      ],
    )
    for (const operation of viewsOperations) {
      if (operation.kind === 'mutation') assert.include(operation.description, 'Runs only when the user asked', operation.id)
      else assert.include(operation.description, 'Read-only', operation.id)
    }
  })
})
