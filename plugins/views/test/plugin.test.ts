import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { layoutGet, layoutSet } from '@notrecode/docklayout/contracts'
import { layoutPlugin } from '@notrecode/docklayout/plugin'
import { emptyLayout, type LayoutDocument, Layouts } from '@notrecode/docklayout/tree'
import { makeKernel } from '@notrecode/kernel/kernel'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect, Fiber, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import {
  viewsCreate,
  viewsDevicesList,
  viewsDevicesSet,
  viewsDisable,
  viewsEnable,
  viewsList,
  viewsMove,
  viewsPresetsApply,
  viewsPresetsSave,
  viewsRemove,
  viewsSwitch,
  viewsUpdate,
  viewsWatch,
} from '../src/contracts.ts'
import { viewsPlugin } from '../src/plugin.ts'

/**
 * The views plugin over SQLite (views-and-projects V4): one workspace per installation, a layout per view, and
 * `docklayout.get`/`set` mapped onto the active view while views are on, untouched while they are off.
 */

const services = Layer.provideMerge(temporaryDatabase('views.db'), NodeServices.layer)

/** A layout with one panel of `kind`: two of them tell which view's layout a read answered. */
const layoutOf = (kind: string): LayoutDocument => ({ version: 2, layout: Layouts.openPanel(emptyLayout, { kind }), states: {} })

const boot = makeKernel([layoutPlugin(), viewsPlugin()])

describe('the views plugin', () => {
  it.effect('with views off, docklayout.get and set behave exactly as without the plugin', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* boot
      assert.deepStrictEqual(yield* kernel.invoke(layoutGet, { device: 'laptop' }), { document: null, updatedAt: null })
      assert.deepStrictEqual(yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('notes') }), { updatedAt: 1_000 })
      assert.deepStrictEqual(yield* kernel.invoke(layoutGet, { device: 'laptop' }), { document: layoutOf('notes'), updatedAt: 1_000 })
      assert.deepStrictEqual(yield* kernel.invoke(layoutGet, { device: 'phone' }), { document: null, updatedAt: null }, 'still per device')
      const workspace = yield* kernel.invoke(viewsList, {})
      assert.isFalse(workspace.enabled)
      assert.deepStrictEqual(
        workspace.list.map(view => view.id),
        ['main'],
        'one implicit view',
      )
      assert.isNull(workspace.list[0]?.layout ?? null, 'views off never copies a layout into a view')
    }).pipe(Effect.provide(services)),
  )

  it.effect('two views keep independent layouts: a change in one leaves the other untouched', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('notes') })
      yield* kernel.invoke(viewsEnable, {})
      // The view shown when views come on keeps the layout the device had.
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('notes'))

      const work = yield* kernel.invoke(viewsCreate, { name: 'Client work', activate: true })
      assert.strictEqual(work.id, 'client-work')
      assert.deepStrictEqual(work.layout, layoutOf('notes'), 'a new view starts on a copy of the active layout')
      assert.notStrictEqual(work.color, '#3b82f6', 'it takes the next colour no view uses')
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('terminal') })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('terminal'))

      const views = yield* kernel.invoke(viewsList, {})
      assert.deepStrictEqual(
        views.list.map(view => [view.id, view.layout?.layout.panels]),
        [
          ['main', layoutOf('notes').layout.panels],
          ['client-work', layoutOf('terminal').layout.panels],
        ],
        'the save went into the active view only',
      )

      const switched = yield* kernel.invoke(viewsSwitch, { id: 'main' })
      assert.strictEqual(switched.active, 'main')
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('notes'), 'switching shows that view’s own')
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('files') })
      yield* kernel.invoke(viewsSwitch, { id: 'client-work' })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('terminal'), 'the other view is untouched')
      const unknown = yield* Effect.flip(kernel.invoke(viewsSwitch, { id: 'gone' }))
      assert.strictEqual(unknown._tag, 'ViewMissing')
    }).pipe(Effect.provide(services)),
  )

  it.effect('renames and recolours a view, keeping what it does not name', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      yield* kernel.invoke(viewsEnable, {})
      const updated = yield* kernel.invoke(viewsUpdate, { id: 'main', name: 'Home', color: '#ef4444' })
      assert.deepInclude(updated, { id: 'main', name: 'Home', color: '#ef4444', projects: [], projectScope: false })
      const missing = yield* Effect.flip(kernel.invoke(viewsUpdate, { id: 'gone', name: 'X' }))
      assert.strictEqual(missing._tag, 'ViewMissing')
      assert.include('hint' in missing ? missing.hint : '', 'notre views list')
    }).pipe(Effect.provide(services)),
  )

  it.effect('a view’s project scope is its layout’s: set on the view, the layout carries it; switched on the page, the view reports it', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      yield* kernel.invoke(layoutSet, { device: 'desk', document: layoutOf('threads') })
      yield* kernel.invoke(viewsEnable, {})
      // Scoped before the view was ever arranged: the layout it takes from the device on first read carries it.
      yield* kernel.invoke(viewsUpdate, { id: 'main', projectScope: true })
      const shown = yield* kernel.invoke(layoutGet, { device: 'desk' })
      assert.strictEqual(shown.document?.layout.projectScope, true)
      // A new view copies the active one's layout, its project scope with it.
      const copied = yield* kernel.invoke(viewsCreate, { name: 'Copy' })
      assert.strictEqual(copied.projectScope, true)
      assert.strictEqual(copied.layout?.layout.projectScope, true)
      const rescoped = yield* kernel.invoke(viewsUpdate, { id: 'main', projectScope: false })
      assert.strictEqual(rescoped.layout?.layout.projectScope, false)
      const created = yield* kernel.invoke(viewsCreate, { name: 'Client', projectScope: true })
      assert.strictEqual(created.layout?.layout.projectScope, true)
      const page = layoutOf('threads')
      yield* kernel.invoke(layoutSet, { device: 'desk', document: { ...page, layout: { ...page.layout, projectScope: false } } })
      const workspace = yield* kernel.invoke(viewsList, {})
      assert.strictEqual(workspace.list.find(view => view.id === 'main')?.projectScope, false)
    }).pipe(Effect.provide(services)),
  )

  it.effect('a device layout scoped before views were on keeps its scope when the view first takes it', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      const page = layoutOf('threads')
      yield* kernel.invoke(layoutSet, { device: 'desk', document: { ...page, layout: { ...page.layout, projectScope: true } } })
      yield* kernel.invoke(viewsEnable, {})
      const shown = yield* kernel.invoke(layoutGet, { device: 'desk' })
      assert.strictEqual(shown.document?.layout.projectScope, true)
      const workspace = yield* kernel.invoke(viewsList, {})
      assert.strictEqual(workspace.list.find(view => view.id === 'main')?.projectScope, true)
    }).pipe(Effect.provide(services)),
  )

  it.effect('turning views off parks every view but the active one, whose layout becomes the device’s; on brings them back unchanged', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      yield* kernel.invoke(viewsEnable, {})
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('notes') })
      yield* kernel.invoke(viewsCreate, { name: 'Review', activate: true })
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('diff') })
      yield* kernel.invoke(viewsCreate, { name: 'Ops' })
      const before = yield* kernel.invoke(viewsList, {})

      const off = yield* kernel.invoke(viewsDisable, {})
      assert.isFalse(off.enabled)
      assert.deepStrictEqual(
        off.list.map(view => view.id),
        ['review'],
        'the active view is the single layout',
      )
      assert.deepStrictEqual(
        off.parked.map(view => view.id),
        ['main', 'ops'],
        'the others are set aside, not deleted',
      )
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('diff'), 'the device shows the active view’s')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(viewsSwitch, { id: 'main' })))._tag, 'ViewMissing', 'a parked view is not shown')
      assert.deepStrictEqual(yield* kernel.invoke(viewsDisable, {}), off, 'turning off twice changes nothing')

      const on = yield* kernel.invoke(viewsEnable, {})
      assert.deepStrictEqual(on, before, 'every view comes back unchanged, in its order')
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('diff'))
      yield* kernel.invoke(viewsSwitch, { id: 'main' })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('notes'))
      assert.strictEqual(
        (yield* Effect.flip(
          kernel
            .invoke(viewsCreate, { name: 'X' })
            .pipe(Effect.andThen(kernel.invoke(viewsDisable, {})), Effect.andThen(kernel.invoke(viewsCreate, { name: 'Y' }))),
        ))._tag,
        'ViewRefused',
        'with views off there is no other view to add',
      )
    }).pipe(Effect.provide(services)),
  )

  it.effect('the single layout arranged while views were off is the active view’s once they are back on', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      yield* kernel.invoke(viewsEnable, {})
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('notes') })
      yield* kernel.invoke(viewsDisable, {})
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('board') })
      yield* kernel.invoke(viewsEnable, {})
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('board'))
      assert.deepStrictEqual((yield* kernel.invoke(viewsList, {})).list[0]?.layout, layoutOf('board'))
    }).pipe(Effect.provide(services)),
  )

  it.effect('remove previews without confirm, deletes with it, and never removes the last view', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      yield* kernel.invoke(viewsEnable, {})
      yield* kernel.invoke(viewsCreate, { name: 'Scratch', activate: true })
      const preview = yield* kernel.invoke(viewsRemove, { id: 'scratch' })
      assert.isFalse(preview.removed)
      assert.strictEqual(preview.view.name, 'Scratch')
      assert.deepStrictEqual(
        (yield* kernel.invoke(viewsList, {})).list.map(view => view.id),
        ['main', 'scratch'],
        'a preview changes nothing',
      )

      const removed = yield* kernel.invoke(viewsRemove, { id: 'scratch', confirm: true })
      assert.isTrue(removed.removed)
      const after = yield* kernel.invoke(viewsList, {})
      assert.deepStrictEqual(
        after.list.map(view => view.id),
        ['main'],
      )
      assert.strictEqual(after.active, 'main', 'removing the view shown shows the one before it')
      const last = yield* Effect.flip(kernel.invoke(viewsRemove, { id: 'main', confirm: true }))
      assert.strictEqual(last._tag, 'ViewRefused')
    }).pipe(Effect.provide(services)),
  )

  it.effect('views.move reorders the view bar, clamps an index past either end and leaves the view shown alone', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      yield* kernel.invoke(viewsEnable, {})
      yield* kernel.invoke(viewsCreate, { name: 'Review' })
      yield* kernel.invoke(viewsCreate, { name: 'Ops' })
      const ids = (workspace: { readonly list: ReadonlyArray<{ readonly id: string }> }) => workspace.list.map(view => view.id)

      const moved = yield* kernel.invoke(viewsMove, { id: 'ops', to: 0 })
      assert.deepStrictEqual(ids(moved), ['ops', 'main', 'review'])
      assert.strictEqual(moved.active, 'main', 'only the order changes')
      assert.deepStrictEqual(ids(yield* kernel.invoke(viewsList, {})), ['ops', 'main', 'review'], 'and it is stored')
      assert.deepStrictEqual(ids(yield* kernel.invoke(viewsMove, { id: 'ops', to: 1 })), ['main', 'ops', 'review'])
      assert.deepStrictEqual(ids(yield* kernel.invoke(viewsMove, { id: 'main', to: 99 })), ['ops', 'review', 'main'], 'past the end: last')
      assert.deepStrictEqual(ids(yield* kernel.invoke(viewsMove, { id: 'main', to: -3 })), ['main', 'ops', 'review'], 'before the start: first')

      const missing = yield* Effect.flip(kernel.invoke(viewsMove, { id: 'gone', to: 0 }))
      assert.strictEqual(missing._tag, 'ViewMissing')
      assert.include('hint' in missing ? missing.hint : '', 'notre views list')
      yield* kernel.invoke(viewsDisable, {})
      const parked = yield* Effect.flip(kernel.invoke(viewsMove, { id: 'ops', to: 0 }))
      assert.strictEqual(parked._tag, 'ViewMissing', 'a parked view has no place in the bar')
      assert.include('hint' in parked ? parked.hint : '', 'notre views enable')
    }).pipe(Effect.provide(services)),
  )

  it.effect('views.watch answers the workspace now, then after each change from any channel', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      const fiber = yield* kernel.stream(viewsWatch, {}).pipe(Stream.take(3), Stream.runCollect, Effect.forkChild)
      yield* Effect.yieldNow
      yield* kernel.invoke(viewsEnable, {})
      yield* kernel.invoke(viewsCreate, { name: 'Ops', activate: true })
      const seen = yield* Fiber.join(fiber)
      assert.deepStrictEqual(
        [...seen].map(frame => [frame.workspace.enabled, frame.shown, frame.workspace.active]),
        [
          [false, false, 'main'],
          [true, true, 'main'],
          [true, true, 'ops'],
        ],
      )
    }).pipe(Effect.provide(services)),
  )

  it.effect('the watch revision moves when a preset replaces the layout shown under the same view id, and not on a layout save', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      yield* kernel.invoke(viewsEnable, {})
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('notes') })
      yield* kernel.invoke(viewsPresetsSave, { name: 'Notes' })
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('terminal') })
      const fiber = yield* kernel.stream(viewsWatch, { device: 'laptop' }).pipe(Stream.take(3), Stream.runCollect, Effect.forkChild)
      yield* Effect.yieldNow
      // A layout save is the page's own: the revision stays, so no page reloads what it just saved.
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('files') })
      // The preset keeps the active view `main` but replaces its layout: the revision moves.
      yield* kernel.invoke(viewsPresetsApply, { name: 'Notes' })
      const [now, saved, applied] = [...(yield* Fiber.join(fiber))]
      assert.strictEqual(saved?.workspace.active, 'main')
      assert.strictEqual(saved?.revision, now?.revision, 'a layout save does not move the revision')
      assert.strictEqual(applied?.workspace.active, 'main', 'the same view id')
      assert.notStrictEqual(applied?.revision, saved?.revision, 'the preset moved the revision')
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('notes'))
    }).pipe(Effect.provide(services)),
  )

  it.effect('a device that turned views off reads and writes its own layout; the other devices keep following the views (VP3)', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      yield* kernel.invoke(layoutSet, { device: 'tablet', document: layoutOf('board') })
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('notes') })
      yield* kernel.invoke(viewsEnable, {})
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('notes'))
      yield* kernel.invoke(viewsCreate, { name: 'Ops', activate: true })
      yield* kernel.invoke(layoutSet, { device: 'laptop', document: layoutOf('terminal') })

      const tablet = yield* kernel.invoke(viewsDevicesSet, { device: 'tablet', views: 'off' })
      assert.deepStrictEqual(tablet, { device: 'tablet', views: 'off', shown: false })
      assert.deepStrictEqual(yield* kernel.invoke(viewsDevicesList, {}), { enabled: true, devices: [tablet] })
      // The tablet behaves as without the plugin: its own layout, read and written in place.
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'tablet' })).document, layoutOf('board'))
      yield* kernel.invoke(layoutSet, { device: 'tablet', document: layoutOf('files') })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'tablet' })).document, layoutOf('files'))
      // The laptop still follows the views, and the tablet's save went into no view.
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('terminal'))
      assert.deepStrictEqual(
        (yield* kernel.invoke(viewsList, {})).list.map(view => [view.id, view.layout?.layout.panels]),
        [
          ['main', layoutOf('notes').layout.panels],
          ['ops', layoutOf('terminal').layout.panels],
        ],
      )
      const frames = (device: string) => kernel.stream(viewsWatch, { device }).pipe(Stream.take(1), Stream.runCollect)
      assert.isFalse([...(yield* frames('tablet'))][0]?.shown, 'no view bar on the tablet')
      assert.isTrue([...(yield* frames('laptop'))][0]?.shown, 'the laptop keeps its bar')

      // Turning views off for everyone hands the active view's layout to the devices it served, not to the tablet.
      yield* kernel.invoke(viewsDisable, {})
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'tablet' })).document, layoutOf('files'), 'the tablet keeps its own')
      yield* kernel.invoke(viewsEnable, {})
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'laptop' })).document, layoutOf('terminal'), 'views back on the laptop')

      // Back to the installation's switch: the tablet shows the active view again.
      assert.deepStrictEqual(yield* kernel.invoke(viewsDevicesSet, { device: 'tablet', views: 'installation' }), {
        device: 'tablet',
        views: 'installation',
        shown: true,
      })
      assert.deepStrictEqual(yield* kernel.invoke(viewsDevicesList, {}), { enabled: true, devices: [] })
      assert.deepStrictEqual((yield* kernel.invoke(layoutGet, { device: 'tablet' })).document, layoutOf('terminal'))
    }).pipe(Effect.provide(services)),
  )
})
