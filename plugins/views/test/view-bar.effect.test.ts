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
import { Effect, Layer } from 'effect'
import type { View, Workspace } from '../src/contracts.ts'
import { viewsPlugin } from '../src/plugin.ts'
import { SelectName, ViewBarMessage, ViewBarNoDeps } from '../src/ui/view-bar.ts'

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

const watched = (workspace: Workspace) => ViewBarMessage.Watched({ workspace })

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
      ])
    }).pipe(Effect.provide(Layer.provideMerge(temporaryDatabase('views-ui.db'), NodeServices.layer))),
  )

  it.effect('draws nothing before the watch answers, nor with views off', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ViewBarNoDeps, {})
      s.expect(bar).toBeAbsent()
      s.subscription('views', watched(off))
      s.expect(bar).toBeAbsent()
      s.subscription('views', ViewBarMessage.Unavailable())
      s.expect(bar).toBeAbsent()
    }),
  )

  it.effect('fills the active tab with its colour over a stripe of it; the others show a dot', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ViewBarNoDeps, {})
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

  it.effect('a press on another view switches through page.layout.reload; the watch that follows reloads nothing more', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ViewBarNoDeps, {})
      s.subscription('views', watched(on('main')))
      s.click(tab('review')).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: { operation: 'views.switch', input: { id: 'review' } } }))
      s.expect(tab('review')).toHaveAttribute('aria-selected', 'true')
      s.subscription('views', watched(on('review'))).check(nothingEmitted)
      // A press on the view shown does nothing.
      s.click(tab('review')).check(nothingEmitted)
    }),
  )

  it.effect('a switch made elsewhere (the CLI, the palette) asks the page to show the new view’s layout', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ViewBarNoDeps, {})
      s.subscription('views', watched(on('main'))).check(nothingEmitted)
      s.subscription('views', watched(on('review'))).emitted(IslandEvents.RunCommand({ command: 'layout.reload', input: {} }))
      s.expect(tab('review')).toHaveAttribute('aria-selected', 'true')
    }),
  )

  it.effect('+ adds a view and shows it, saving the arrangement shown first', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ViewBarNoDeps, {})
      s.subscription('views', watched(on('main')))
      s.click(Locator.attr('data-view-add')).emitted(
        IslandEvents.RunCommand({ command: 'layout.reload', input: { operation: 'views.create', input: { name: 'View 3', activate: true } } }),
      )
    }),
  )

  it.effect('a right click offers Rename, the colours and Delete, each a page command', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ViewBarNoDeps, {})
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
})
