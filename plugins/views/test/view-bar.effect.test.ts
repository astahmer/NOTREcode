import { Component } from '@effect/ui'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui'
import { IslandEvents } from '@notrecode/web-plugin'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { css } from '@notrecode/design/css'
import { Effect, Layer } from 'effect'
import type { View, Workspace } from '../src/contracts.ts'
import { viewsPlugin } from '../src/plugin.ts'
import { SelectName, ViewBarMessage, ViewBarNoDeps, viewDrag, WriteViewProjects } from '../src/ui/view-bar.ts'

/**
 * The view bar (VP8, B4): one tab per view, the active one filled with its colour over a stripe of it, the others a
 * dot; a press switches through `page.layout.reload` (which saves the arrangement shown first), a switch made elsewhere
 * reloads the page's layout, and every other action is a `page.views.*` command. Views off: nothing at all.
 */

const view = (id: string, name: string, color: string): View => ({ id, name, color, projects: [], layout: null, projectScope: false })
const main = view('main', 'Main', '#3b82f6')
const review = view('review', 'Review', '#f59e0b')

const on = (active: string): Workspace => ({ enabled: true, active, list: [main, review], parked: [] })
const off: Workspace = { enabled: false, active: 'main', list: [main], parked: [review] }

const bar = Locator.attr('data-view-bar')
const tab = (id: string) => Locator.attr('data-view-tab', id)
const stripe = Locator.attr('data-view-stripe')

/** The step emitted no event to the page. */
const nothingEmitted = (current: { readonly emitted: ReadonlyArray<unknown> }) => assert.lengthOf(current.emitted, 0)

/**
 * One `views.watch` frame. The revision follows the active view unless given, as a switch moves it; `shown` follows the
 * installation's switch unless given.
 */
const watched = (workspace: Workspace, revision = workspace.active === 'main' ? 1 : 2, shown = workspace.enabled) =>
  ViewBarMessage.Watched({ workspace, revision, shown })

/** The bar over the work area (`placement: 'bar'`), or the views as the phone drawer's buttons (`'drawer'`). */
const mounted = (placement: 'bar' | 'drawer' = 'bar') =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ViewBarNoDeps, {})
    s.subscription('placement', ViewBarMessage.Configured({ placement }))
    // The bar names the shown view's projects on the page at each step (`WriteViewProjects`, a `switch` Command the tests
    // below check by name); the write left last settles when the test ends. Added after the scene, so it runs before its
    // end check.
    yield* Effect.addFinalizer(() => Effect.sync(() => (s.pending.length > 0 ? s.resolve(WriteViewProjects, Component.noop) : s)))

    return s
  })

describe('the view bar', () => {
  it.effect('is contributed to shell.view-bar by the plugin, with the page commands every action runs', () =>
    Effect.gen(function* () {
      const base = definePlugin({
        id: 'layout',
        version: '1.0.0',
        operations: [uiContributions],
        setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
      })
      const kernel = yield* makeKernel([base, viewsPlugin()])
      const items = yield* kernel.invoke(uiContributions, { slot: 'shell.view-bar' })
      assert.deepInclude(
        items.map(entry => ({ id: entry.id, slot: entry._tag === 'SlotItem' ? entry.slot : undefined })),
        { id: 'views.bar', slot: 'shell.view-bar' },
      )
      const commands = (yield* kernel.invoke(uiContributions, {})).flatMap(entry => (entry._tag === 'PageCommand' ? [entry.id] : []))
      assert.includeMembers(commands, [
        'page.views.switch',
        'page.views.create',
        'page.views.rename',
        'page.views.color',
        'page.views.remove',
        'page.views.enable',
        'page.views.disable',
        'page.views.move',
        'page.views.projects',
      ])
    }).pipe(Effect.provide(Layer.provideMerge(temporaryDatabase('views-ui.db'), NodeServices.layer))),
  )

  it.effect('draws nothing before the watch answers, nor with views off', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.expect(bar).toBeAbsent()
      s.subscription('views', watched(off))
      s.expect(bar).toBeAbsent()
      s.subscription('views', ViewBarMessage.Unavailable())
      s.expect(bar).toBeAbsent()
    }),
  )

  it.effect('fills the active tab with its colour over a stripe of it; the others show a dot', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(on('review')))
      s.expect(bar).toExist()
      s.expect(tab('review')).toHaveAttribute('aria-selected', 'true')
      s.expect(tab('review')).toHaveAttribute('style', 'background-color:#f59e0b;color:#111111')
      s.expect(tab('main')).toHaveAttribute('aria-selected', 'false')
      s.expect(tab('main')).toHaveText('Main')
      s.expect(stripe).toHaveAttribute('data-view-stripe', 'review')
      s.expect(stripe).toHaveAttribute('style', 'background-color:#f59e0b')
    }),
  )

  // B4, VP8: the bar wears the app's chrome tone in either scheme (owner, 2026-12-18: not black); the inactive tabs the
  // muted ink.
  it.effect('is the app’s chrome tone, its inactive tabs in the muted ink', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(on('review')))
      const atoms = (locator: Locator.Locator) => (s.current.get(locator).attrs?.['class'] ?? '').split(' ')
      assert.include(atoms(bar), css.class({ backgroundColor: 'bg-sidebar' }))
      assert.notInclude(atoms(bar), css.class({ backgroundColor: 'bg-inverse' }), 'never the black inverse surface')
      assert.include(atoms(tab('main')), css.class({ color: 'fg-muted' }))
    }),
  )

  it.effect('a press on another view switches through page.layout.reload; the watch that follows reloads nothing more', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(on('main')))
      s.click(tab('review')).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: { operation: 'views.switch', input: { id: 'review' } } }))
      s.expect(tab('review')).toHaveAttribute('aria-selected', 'true')
      s.subscription('views', watched(on('review'))).check(nothingEmitted)
      // A press on the view shown does nothing.
      s.click(tab('review')).check(nothingEmitted)
    }),
  )

  // The rail's launchers reorder by dragging (owner, 2026-12-18): the view tabs do the same, as Chrome's tab strip.
  it.effect('a tab dragged onto another moves the view through page.views.move, before or after by the half it lands on', () =>
    Effect.gen(function* () {
      const ops = view('ops', 'Ops', '#10b981')
      const three: Workspace = { enabled: true, active: 'main', list: [main, review, ops], parked: [] }
      const s = yield* mounted()
      s.subscription('views', watched(three))
      const order = () => s.current.all(Locator.attr('data-view-tab')).map(node => node.attrs?.['data-view-tab'])
      s.expect(tab('review')).toHaveAttribute('draggable', 'true')
      s.drop(tab('main'), { data: { [viewDrag]: 'ops' }, x: 4, width: 60 }).emitted(
        IslandEvents.RunCommand({ command: 'views.move', input: { id: 'ops', to: 0 } }),
      )
      assert.deepStrictEqual(order(), ['ops', 'main', 'review'], 'drawn in the new order at once')
      s.drop(tab('review'), { data: { [viewDrag]: 'ops' }, x: 50, width: 60 }).emitted(
        IslandEvents.RunCommand({ command: 'views.move', input: { id: 'ops', to: 2 } }),
      )
      assert.deepStrictEqual(order(), ['main', 'review', 'ops'])
      // Onto itself, or onto the place it already has: nothing to run.
      s.drop(tab('review'), { data: { [viewDrag]: 'ops' }, x: 50, width: 60 }).check(nothingEmitted)
    }),
  )

  it.effect('the tab’s menu moves its view left or right through the same command, and offers neither past an end', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(on('main')))
      s.fire(tab('main'), 'contextmenu')
      s.expect(Locator.attr('data-view-action', 'views:move-left')).toHaveAttribute('data-disabled', '')
      s.childEmit(Menu, 'view-menu', MenuEvents.Picked({ value: 'views:move-right' })).emitted(
        IslandEvents.RunCommand({ command: 'views.move', input: { id: 'main', to: 1 } }),
      )
      s.fire(tab('main'), 'contextmenu')
      s.expect(Locator.attr('data-view-action', 'views:move-right')).toHaveAttribute('data-disabled', '')
      s.childEmit(Menu, 'view-menu', MenuEvents.Picked({ value: 'views:move-left' })).emitted(
        IslandEvents.RunCommand({ command: 'views.move', input: { id: 'main', to: 0 } }),
      )
    }),
  )

  it.effect('a switch made elsewhere (the CLI, the palette) asks the page to show the new view’s layout', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(on('main'))).check(nothingEmitted)
      s.subscription('views', watched(on('review'))).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: {} }))
      s.expect(tab('review')).toHaveAttribute('aria-selected', 'true')
    }),
  )

  it.effect('a preset applied elsewhere that keeps the active view id still reloads the page’s layout (the revision moved)', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(on('main'), 1)).check(nothingEmitted)
      // A layout save leaves the revision: nothing reloads.
      s.subscription('views', watched(on('main'), 1)).check(nothingEmitted)
      s.subscription('views', watched(on('main'), 2)).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: {} }))
    }),
  )

  it.effect('a device that turned views off draws no bar, and turning them off reloads its layout', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(on('main'), 1))
      s.expect(bar).toExist()
      s.subscription('views', watched(on('main'), 2, false)).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: {} }))
      s.expect(bar).toBeAbsent()
    }),
  )

  it.effect('+ adds a view and shows it, saving the arrangement shown first', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(on('main')))
      s.click(Locator.attr('data-view-add')).emitted(
        IslandEvents.RunCommand({ command: 'layout.reload', input: { operation: 'views.create', input: { name: 'View 3', activate: true } } }),
      )
    }),
  )

  it.effect('a right click offers Rename, the colours and Delete, each a page command', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(on('main')))
      s.fire(tab('review'), 'contextmenu')
      s.expect(tab('review')).toHaveAttribute('aria-expanded', 'true')
      s.childEmit(Menu, 'view-menu', MenuEvents.Picked({ value: 'views:color:#10b981' })).emitted(
        IslandEvents.RunCommand({ command: 'views.color', input: { id: 'review', color: '#10b981' } }),
      )
      s.fire(tab('review'), 'contextmenu')
      s.childEmit(Menu, 'view-menu', MenuEvents.Picked({ value: 'views:remove' })).emitted(
        IslandEvents.RunCommand({ command: 'views.remove', input: { id: 'review' } }),
      )
      s.fire(tab('review'), 'contextmenu')
      s.childEmit(Menu, 'view-menu', MenuEvents.Picked({ value: 'views:rename' }))
      const field = Locator.attr('data-view-rename', 'review')
      s.expect(field).toHaveValue('Review')
      // The field opens with the name selected, so typing replaces it.
      s.expectMount(SelectName({}))
      s.type(field, 'Code review')
      s.keydown(field, 'Enter').emitted(IslandEvents.RunCommand({ command: 'views.rename', input: { id: 'review', name: 'Code review' } }))
      s.expect(field).toBeAbsent()
    }),
  )

  it.effect('the stripe follows the active view: its colour changes with a switch made anywhere', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(on('main')))
      s.expect(stripe).toHaveAttribute('style', 'background-color:#3b82f6')
      s.subscription('views', watched(on('review'))).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: {} }))
      s.expect(stripe).toHaveAttribute('data-view-stripe', 'review')
      s.expect(stripe).toHaveAttribute('style', 'background-color:#f59e0b')
    }),
  )

  it.effect('reads where it sits first, from its region’s input', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ViewBarNoDeps, {})
      s.subscription('views', watched(on('main')))
      s.expect(bar).toBeAbsent()
      s.subscription('placement', ViewBarMessage.Configured({ placement: 'bar' }))
      s.expect(bar).toExist()
      s.expectHas(WriteViewProjects.make({ shown: null, withLayout: false })).resolve(WriteViewProjects, Component.noop)
    }),
  )
})

const choice = (id: string) => Locator.attr('data-view-choice', id)

describe('the views in the phone’s drawer (VP11)', () => {
  it.effect('are one button per view, the active one filled with its colour, and no bar, stripe or tab', () =>
    Effect.gen(function* () {
      const s = yield* mounted('drawer')
      s.subscription('views', watched(on('review')))
      s.expect(Locator.attr('data-view-drawer')).toExist()
      s.expect(bar).toBeAbsent()
      s.expect(stripe).toBeAbsent()
      s.expect(choice('review')).toHaveAttribute('aria-pressed', 'true')
      s.expect(choice('review')).toHaveAttribute('style', 'background-color:#f59e0b;color:#111111')
      s.expect(choice('main')).toHaveAttribute('aria-pressed', 'false')
      s.expect(choice('main')).toHaveText('Main')
    }),
  )

  it.effect('a press switches as the bar does; a switch made elsewhere reloads nothing from the drawer (the bar does)', () =>
    Effect.gen(function* () {
      const s = yield* mounted('drawer')
      s.subscription('views', watched(on('main'))).check(nothingEmitted)
      s.click(choice('review')).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: { operation: 'views.switch', input: { id: 'review' } } }))
      s.subscription('views', watched(on('main'))).check(nothingEmitted)
      s.expect(choice('main')).toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('draw nothing with views off', () =>
    Effect.gen(function* () {
      const s = yield* mounted('drawer')
      s.subscription('views', watched(off))
      s.expect(Locator.attr('data-view-drawer')).toBeAbsent()
    }),
  )
})

// VP1, VP8: the bubbles show the active view's projects without importing this plugin: the bar names them on the page
// (`data-view-projects`, `pageScope.viewProjects`), and removes the name with views off or a view naming no project.
describe('the active view’s projects on the page', () => {
  const client = { ...view('client', 'Client', '#10b981'), projects: ['/home/me/api-backend', '/home/me/mobile-app'] }
  const withClient = (active: string): Workspace => ({ enabled: true, active, list: [main, client], parked: [] })

  it.effect('the bar names the active view’s projects in its order, and none for a view without projects', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(withClient('client'), 1))
      s.expectHas(WriteViewProjects.make({ shown: { id: 'client', projects: ['/home/me/api-backend', '/home/me/mobile-app'] }, withLayout: false }))
      // A switch made elsewhere reloads the layout: the next view's projects come with it.
      s.subscription('views', watched(withClient('main'), 2)).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: {} }))
      s.expectHas(WriteViewProjects.make({ shown: null, withLayout: true }))
    }),
  )

  // Owner, 2026-12-18: from a view whose layout scopes the project to one that does not, the bubbles redrew with the next
  // view's projects over the old layout, then vanished with it. A press names them with the layout it reloads, never
  // over the layout still shown; the shell swaps them in with that layout (`ViewProjectsOnPage.promote`).
  it.effect('a press names the pressed view’s projects with the layout it reloads, not over the one still shown', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched(withClient('main'), 1))
      s.click(tab('client')).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: { operation: 'views.switch', input: { id: 'client' } } }))
      s.expectExact(WriteViewProjects.make({ shown: { id: 'client', projects: ['/home/me/api-backend', '/home/me/mobile-app'] }, withLayout: true }))
      // The watch frame of that switch, before or after the reload applied: still with the layout.
      s.subscription('views', watched(withClient('client'), 2)).check(nothingEmitted)
      s.expectExact(WriteViewProjects.make({ shown: { id: 'client', projects: ['/home/me/api-backend', '/home/me/mobile-app'] }, withLayout: true }))
    }),
  )

  it.effect('views off, or the watch unavailable, removes the name', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('views', watched({ ...withClient('client'), enabled: false }, 1))
      s.expectHas(WriteViewProjects.make({ shown: null, withLayout: false }))
      s.subscription('views', watched(withClient('client'), 2)).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: {} }))
      s.expectHas(WriteViewProjects.make({ shown: { id: 'client', projects: ['/home/me/api-backend', '/home/me/mobile-app'] }, withLayout: true }))
      s.subscription('views', ViewBarMessage.Unavailable())
      s.expectHas(WriteViewProjects.make({ shown: null, withLayout: false }))
    }),
  )

  it.effect('the drawer’s copy leaves the page to the bar', () =>
    Effect.gen(function* () {
      const s = yield* mounted('drawer')
      s.subscription('views', watched(withClient('client'), 1))
      s.expectNone()
    }),
  )
})
