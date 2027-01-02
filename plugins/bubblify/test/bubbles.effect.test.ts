// @vitest-environment happy-dom
import { Component, View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import {
  focusedDraftProjectAttribute,
  focusedThreadAttribute,
  layoutProjectScopeAttribute,
  scopedProjectAttribute,
  scopedTabProjectAttribute,
  layoutProjectsAttribute,
} from '@notrecode/web-plugin/page-focus'
import { pageScope } from '@notrecode/web-plugin/scoped-project'
import { css } from '@notrecode/design/css'
import { IslandEvents } from '@notrecode/web-plugin'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { ProjectPicker, ProjectPickerEvents } from '@notrecode/threads/project-picker'
import { ProjectImageSheet, ProjectImageSheetEvents } from '@notrecode/threads/project-image'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { projectDragData, projectTargetAttribute } from '@notrecode/web-plugin/project-drag'
import { Effect, Option, Stream } from 'effect'
import { bubblifyBuiltin } from '../src/builtin.ts'
import { bubblifyPlugin } from '../src/index.ts'
import { FocusBubble, LoadProjects, ProjectBubblesMessage, ProjectBubblesNoDeps, ResolveThread, WriteScope } from '../src/ui/bubbles.ts'
import { ChipMessage, ChipNoDeps, LoadChipProjects } from '../src/ui/chip.ts'

/**
 * The project bubbles (views-and-projects V2, V3): All and one bubble per project in the rail (a row in the phone's
 * drawer), and the page's scoped project written only while the layout turns scope on (VP4). Focusing
 * a tab moves the bubble to its project (VP9); a bubble press changes the side views and, on the rail, shows Threads
 * (owner, 2026-12-22), never a tab; the active tab's project keeps a ring until a press on it or the next tab change
 * (VP10). In the phone's sheet the press closes the sheet and opens no panel.
 */

const root = () => document.documentElement

/** The page as the shell leaves it: whether the layout turns scope on, and the focused tab. */
const page = (options: { readonly layout: boolean; readonly thread?: string; readonly draft?: string }) => {
  if (options.layout) root().setAttribute(layoutProjectScopeAttribute, '')
  else root().removeAttribute(layoutProjectScopeAttribute)
  root().setAttribute(focusedThreadAttribute, options.thread ?? '')
  root().setAttribute(focusedDraftProjectAttribute, options.draft ?? '')
}

beforeEach(() => {
  // The page serves the threads plugin's picture operations (its `projects.setImage`, `projects.detectedImage`).
  pageOperations.provide(new Set(['projects.list', 'projects.setImage', 'projects.detectedImage']))
})

afterEach(() => {
  pageOperations.provide(null)
  for (const attribute of [
    layoutProjectScopeAttribute,
    focusedThreadAttribute,
    focusedDraftProjectAttribute,
    scopedProjectAttribute,
    scopedTabProjectAttribute,
    layoutProjectsAttribute,
  ])
    root().removeAttribute(attribute)
})

const app = { path: '/home/me/app', name: 'app', position: null }
const lib = { path: '/home/me/lib', name: 'lib', position: null }
const web = { path: '/home/me/web', name: 'web', position: null }
const bubble = (path: string) => Locator.attr('data-project-bubble', path)

/** What a press on a rail bubble asks the page for: the Threads view (owner, 2026-12-22). */
const opensThreads = IslandEvents.OpenPanel({ kind: 'threads', params: {} })

/** The bubbles drawn, in order (`''` is All). */
const drawnBubbles = (s: HtmlScene.Steps<typeof ProjectBubblesNoDeps>) =>
  s.current.all(Locator.attr('data-project-bubble')).map(node => node.attrs?.['data-project-bubble'])

/** Mounts the bubbles with the reads answered: both projects, in the rail unless `compact: false` (the phone's drawer). */
const mounted = (options: Parameters<typeof page>[0] & { readonly compact?: boolean }) =>
  Effect.gen(function* () {
    page(options)
    const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
    s.subscription('placement', ProjectBubblesMessage.Configured({ compact: options.compact ?? true }))
    s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib] }))

    return s
  })

/** `ui.contributions` with no entries: the base every plugin's `contributeUi` adds to (the layout plugin's own). */
const layoutBase = definePlugin({
  id: 'layout',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('the bubblify plugin', () => {
  it('is off by default (VP2)', () => {
    assert.isFalse(bubblifyBuiltin.enabledByDefault)
    assert.strictEqual(bubblifyBuiltin.id, 'bubblify')
  })

  it.effect('contributes the bubbles to shell.rail-projects, drawn only while projects.list is served', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([layoutBase, bubblifyPlugin()], {})
      const entries = yield* kernel.invoke(uiContributions, { slot: 'shell.rail-projects' })
      const bubbles = entries.find(entry => entry.id === 'bubblify.bubbles')
      assert.isDefined(bubbles)
      assert.deepInclude(bubbles, { _tag: 'SlotItem', plugin: 'bubblify', slot: 'shell.rail-projects', requires: ['projects.list'] })
      // The reorder a drag and Alt with an arrow run, as a page command the palette and WebMCP reach too.
      const commands = (yield* kernel.invoke(uiContributions, {})).flatMap(entry => (entry._tag === 'PageCommand' ? [entry.id] : []))
      assert.include(commands, 'page.bubblify.move')
      // The picture sheet's command lives in the threads plugin (`page.threads.project.image`): bubblify declares none.
      assert.notInclude(commands, 'page.bubblify.image')
      // A drop of other plugins' projects, and the palette and WebMCP, add through one command too.
      assert.include(commands, 'page.bubblify.add')
    }).pipe(Effect.scoped),
  )
})

/** The entries of the open bubble menu, in order. */
const menuEntries = (s: HtmlScene.Steps<typeof ProjectBubblesNoDeps>) => s.current.all(Locator.attr('data-project-action')).map(node => Locator.textOf(node))

describe('the project bubbles', () => {
  it.effect('draw nothing and write no scoped project while the layout keeps scope off (VP4)', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: false })
      s.expectHas(WriteScope.make({ project: null, tab: null })).resolve(WriteScope, Component.noop)
      s.expect(Locator.attr('data-bubblify', 'rail')).toBeAbsent()
      s.expect(bubble('')).toBeAbsent()
    }),
  )

  it.effect('draw All and one bubble per project with the lit one pilled, as a column in the rail and no apps of their own', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.expectHas(WriteScope.make({ project: '', tab: null })).resolve(WriteScope, Component.noop)
      s.expect(Locator.attr('data-bubblify', 'rail')).toExist()
      s.expect(bubble('')).toHaveAttribute('data-lit', 'true')
      s.expect(bubble('')).toHaveText('All')
      s.expect(bubble(app.path)).toHaveText('AP')
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'false')
      s.expect(Locator.attr('data-part', 'pill')).toHaveCount(1)
      // The project's apps are their own column beside the rail (VP8, `apps.ts`), never stacked under the bubbles.
      s.expect(Locator.attr('data-project-apps')).toBeAbsent()
    }),
  )

  it.effect('in the phone’s drawer the bubbles are one row that scrolls sideways (VP11)', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true, compact: false })
      s.resolve(WriteScope, Component.noop)
      s.expect(Locator.attr('data-bubblify', 'row')).toExist()
      s.expect(Locator.attr('data-bubblify', 'rail')).toBeAbsent()
      s.expect(bubble(lib.path)).toExist()
    }),
  )

  // A row's pill is a bar under the lit bubble: its own class, never the rail's combined with an override. Two atomic
  // classes setting the same properties leave the winner to the stylesheet's order, which drew a 3 × 3 dot.
  it.effect('the drawer row’s pill lies under the lit bubble and never wears the rail pill’s upright bar', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true, compact: false })
      s.resolve(WriteScope, Component.noop)
      const atoms = (s.current.get(Locator.attr('data-part', 'pill')).attrs?.['class'] ?? '').split(' ')
      assert.include(atoms, css.class({ width: '18px' }), 'a bar as wide as the bubble’s middle')
      assert.include(atoms, css.class({ height: '3px' }), 'and 3 px tall')
      assert.notInclude(atoms, css.class({ height: '18px' }), 'not the rail pill’s height')
      assert.notInclude(atoms, css.class({ width: '3px' }), 'nor its width')
    }),
  )

  it.effect('write the active tab’s project beside the scoped one, for the ring', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true, draft: app.path })
      s.expectHas(WriteScope.make({ project: app.path, tab: app.path })).resolve(WriteScope, Component.noop)
      // Another bubbles island wrote the scope: these follow it without writing it again.
      s.click(bubble(lib.path)).emitted(opensThreads)
      s.resolve(WriteScope, Component.noop)
      s.subscription('scope', ProjectBubblesMessage.ScopeChanged({ project: app.path }))
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'false')
    }),
  )

  it.effect('write the scoped project when the layout turns scope on, and remove it when it turns it off', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: false })
      s.resolve(WriteScope, Component.noop)
      s.subscription('shown-layout', ProjectBubblesMessage.ShownLayout({ on: true, projects: null }))
      s.expectHas(WriteScope.make({ project: '', tab: null })).resolve(WriteScope, Component.noop)
      s.expect(bubble('')).toExist()
      s.subscription('shown-layout', ProjectBubblesMessage.ShownLayout({ on: false, projects: null }))
      s.expectHas(WriteScope.make({ project: null, tab: null })).resolve(WriteScope, Component.noop)
      s.expect(bubble('')).toBeAbsent()
    }),
  )

  it.effect('VP9: focusing a tab moves the bubble to its project; a new-thread tab uses its folder; a tab with none leaves it', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: 't1', draft: '' }))
      s.expectHas(ResolveThread.make({ threadId: 't1' }))
      s.resolve(ResolveThread, ProjectBubblesMessage.ResolvedThread({ threadId: 't1', project: lib.path }))
      s.expectHas(WriteScope.make({ project: lib.path, tab: lib.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')

      // A new-thread tab has no thread: its folder names the project.
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: '', draft: app.path }))
      s.expectHas(WriteScope.make({ project: app.path, tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')

      // A tab with no project (a terminal, a new thread with no folder) leaves the bubble where it is.
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: '', draft: '' }))
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')

      // A thread read once is not read again: its project is kept (a thread never changes project).
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: 't1', draft: '' }))
      s.expectHas(WriteScope.make({ project: lib.path, tab: lib.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')
    }),
  )

  it.effect('a tab focused between the mount and its subscription moves the bubble; the one the mount read is not asked again', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true, thread: 't1' })
      s.resolve(WriteScope, Component.noop)
      const now = () => pageScope.focusChanges.pipe(Stream.runHead, Effect.map(Option.getOrThrow))
      assert.deepStrictEqual(yield* now(), { thread: 't1', draft: '' })
      s.subscription('focus', ProjectBubblesMessage.Focused(yield* now()))
      s.expectExact(ResolveThread.make({ threadId: 't1' }))
      root().setAttribute(focusedThreadAttribute, 't2')
      s.subscription('focus', ProjectBubblesMessage.Focused(yield* now()))
      s.expectExact(ResolveThread.make({ threadId: 't2' }))
      s.resolve(ResolveThread, ProjectBubblesMessage.ResolvedThread({ threadId: 't2', project: lib.path }))
      s.resolve(WriteScope, Component.noop)
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')
    }),
  )

  it.effect('a thread whose project cannot be read leaves the bubble, and only the tab focused last moves it', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true, draft: app.path })
      s.resolve(WriteScope, Component.noop)
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: 't1', draft: '' }))
      s.resolve(ResolveThread, ProjectBubblesMessage.ResolveFailed({ threadId: 't1' }))
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      // t2 is left for t3 before its project is read: t3's read replaces it, and its answer moves the bubble.
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: 't2', draft: '' }))
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: 't3', draft: '' }))
      s.expectExact(ResolveThread.make({ threadId: 't3' }))
      s.resolve(ResolveThread, ProjectBubblesMessage.ResolvedThread({ threadId: 't3', project: lib.path }))
      s.resolve(WriteScope, Component.noop)
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')
    }),
  )

  it.effect('VP23: a project chosen in the phone sheet closes it; the rail and the long press do not', () =>
    Effect.gen(function* () {
      const close = IslandEvents.RunCommand({ command: 'palette.close', input: {} })
      const sheet = yield* mounted({ layout: true, draft: app.path, compact: false })
      sheet.resolve(WriteScope, Component.noop)
      sheet.click(bubble(lib.path))
      sheet.emitted(close)
      sheet.resolve(WriteScope, Component.noop)
      // The scoped project pressed again, and All, close it too: the press is the choice.
      sheet.click(bubble(lib.path))
      sheet.emitted(close)
      sheet.click(bubble(''))
      sheet.emitted(close)
      sheet.resolve(WriteScope, Component.noop)
      // A long press (the context menu) chooses nothing.
      sheet.fire(bubble(app.path), 'contextmenu')
      sheet.check(current => assert.lengthOf(current.emitted, 0, 'the bubble menu leaves the sheet open'))

      const rail = yield* mounted({ layout: true, draft: app.path })
      rail.resolve(WriteScope, Component.noop)
      rail.click(bubble(lib.path)).emitted(opensThreads)
      rail.check(current => assert.lengthOf(current.emitted, 0, 'the rail has no sheet to close'))
      rail.resolve(WriteScope, Component.noop)
    }),
  )

  it.effect('a bubble press on the rail shows Threads and scopes the side views; the active tab keeps a ring until it is pressed', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true, draft: app.path })
      s.resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'false')

      // The press scopes the side views to lib and shows Threads: no tab opens, moves or closes.
      s.click(bubble(lib.path)).emitted(opensThreads)
      s.check(current => assert.lengthOf(current.emitted, 0, 'only Threads is asked for'))
      s.expectHas(WriteScope.make({ project: lib.path, tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'true')
      s.expect(bubble(lib.path)).toHaveAttribute('data-ring', 'false')

      s.click(bubble(app.path)).emitted(opensThreads)
      s.expectHas(WriteScope.make({ project: app.path, tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'false')

      // The already lit bubble pressed again writes no scope, and shows Threads again too.
      s.click(bubble(app.path)).emitted(opensThreads)
      s.expectNone()
      s.check(current => assert.lengthOf(current.emitted, 0, 'only Threads is asked for'))

      // All is a bubble too, and shows Threads again; the next tab change realigns the ring away.
      s.click(bubble('')).emitted(opensThreads)
      s.expectHas(WriteScope.make({ project: '', tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'true')
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: '', draft: lib.path }))
      s.expectHas(WriteScope.make({ project: lib.path, tab: lib.path })).resolve(WriteScope, Component.noop)
      s.expect(Locator.attr('data-ring', 'true')).toBeAbsent()
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')
    }),
  )

  it.effect('in the phone sheet a bubble press closes the sheet and opens no panel', () =>
    Effect.gen(function* () {
      const close = IslandEvents.RunCommand({ command: 'palette.close', input: {} })
      const sheet = yield* mounted({ layout: true, draft: app.path, compact: false })
      sheet.resolve(WriteScope, Component.noop)
      sheet.click(bubble(lib.path)).emitted(close)
      sheet.check(current => assert.lengthOf(current.emitted, 0, 'no panel opens in the sheet'))
      sheet.expectHas(WriteScope.make({ project: lib.path, tab: app.path })).resolve(WriteScope, Component.noop)
    }),
  )

  it.effect('a read of the projects that fails keeps All and says why in its tip', () =>
    Effect.gen(function* () {
      page({ layout: true })
      const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
      s.subscription('placement', ProjectBubblesMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectBubblesMessage.ProjectsFailed({ message: 'projects.list is not served' }))
      s.resolve(WriteScope, Component.noop)
      s.expect(bubble('')).toHaveAttribute('data-tip', 'All projects · the projects could not be read: projects.list is not served')
    }),
  )

  // VP18: column 1 is All and the projects the layout shown names for its bubbles. The shell names them on the page
  // (`data-layout-projects`) from the layout; absent (the layout names none), every project shows.
  it.effect('show only the layout’s projects, in its order, while the page names them, and every project without', () =>
    Effect.gen(function* () {
      page({ layout: true })
      root().setAttribute(layoutProjectsAttribute, JSON.stringify([web.path, app.path]))
      const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
      s.subscription('placement', ProjectBubblesMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib, web] }))
      s.resolve(WriteScope, Component.noop)
      assert.deepStrictEqual(drawnBubbles(s), ['', web.path, app.path], 'All, then the layout’s projects in its order')

      // Another layout applied: its bubbles.
      s.subscription('shown-layout', ProjectBubblesMessage.ShownLayout({ on: true, projects: [lib.path] }))
      assert.deepStrictEqual(drawnBubbles(s), ['', lib.path])

      // A layout that names none: every project shows again.
      s.subscription('shown-layout', ProjectBubblesMessage.ShownLayout({ on: true, projects: null }))
      assert.deepStrictEqual(drawnBubbles(s), ['', app.path, lib.path, web.path])
    }),
  )

  it.effect('show every project when the layout names none', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      assert.deepStrictEqual(drawnBubbles(s), ['', app.path, lib.path])
    }),
  )

  // The rail's launchers reorder by dragging (owner, 2026-12-18): the bubbles do the same, with the same drop line.
  it.effect('a bubble dragged onto another moves the project through page.bubblify.move, before or after by the half it lands on', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      s.drop(bubble(app.path), { data: projectDragData({ paths: [lib.path] }), y: 4, height: 30 }).emitted(
        IslandEvents.RunCommand({ command: 'bubblify.move', input: { path: lib.path, before: app.path } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', lib.path, app.path], 'drawn in the new order at once')
      // The lower half of the last bubble: it goes last, which `projects.move` takes as no `before`.
      s.drop(bubble(app.path), { data: projectDragData({ paths: [lib.path] }), y: 26, height: 30 }).emitted(
        IslandEvents.RunCommand({ command: 'bubblify.move', input: { path: lib.path } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', app.path, lib.path])
    }),
  )

  it.effect('All stays first: it never drags, takes a copy drop last, and a drop where the project already is changes nothing', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('draggable', 'true')
      assert.isUndefined(s.current.get(bubble('')).attrs?.['draggable'], 'All is not draggable')
      assert.strictEqual(s.current.get(bubble('')).attrs?.[projectTargetAttribute], 'add')
      // A copy drop on All puts the project last, as the rail's reorder does.
      s.drop(bubble(''), { data: projectDragData({ paths: [app.path] }) }).emitted(
        IslandEvents.RunCommand({ command: 'bubblify.move', input: { path: app.path } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', lib.path, app.path])
      s.drop(bubble(lib.path), { data: projectDragData({ paths: [app.path] }), y: 26, height: 30 }).check(current => assert.lengthOf(current.emitted, 0))
    }),
  )

  it.effect('in the phone’s row the half is read across, not down', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true, compact: false })
      s.resolve(WriteScope, Component.noop)
      s.drop(bubble(app.path), { data: projectDragData({ paths: [lib.path] }), x: 4, width: 44, y: 40, height: 44 }).emitted(
        IslandEvents.RunCommand({ command: 'bubblify.move', input: { path: lib.path, before: app.path } }),
      )
    }),
  )

  it.effect('Alt with an arrow along the column moves the focused bubble one place, as the drag does', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      s.keydown(bubble(app.path), 'ArrowDown', { alt: true }).emitted(IslandEvents.RunCommand({ command: 'bubblify.move', input: { path: app.path } }))
      assert.deepStrictEqual(drawnBubbles(s), ['', lib.path, app.path])
      // The move drops the browser's focus from the bubble: it goes back on it, so the next Alt+arrow moves it again.
      s.expectHas(FocusBubble.make({ placement: 'rail', path: app.path })).resolve(FocusBubble, Component.noop)
      s.keydown(bubble(app.path), 'ArrowUp', { alt: true }).emitted(
        IslandEvents.RunCommand({ command: 'bubblify.move', input: { path: app.path, before: lib.path } }),
      )
      s.expectHas(FocusBubble.make({ placement: 'rail', path: app.path })).resolve(FocusBubble, Component.noop)
      // Already first: nothing to do. Without Alt the arrow is the page's.
      s.keydown(bubble(app.path), 'ArrowUp', { alt: true }).check(current => assert.lengthOf(current.emitted, 0))
      s.keydown(bubble(app.path), 'ArrowDown').expectIgnored()
    }),
  )

  // VP18: while the layout names its bubbles' projects, their order is the layout's: the shell keeps it in the layout
  // (`page.layout.projects`), so a saved layout keeps it too.
  it.effect('while the layout names its projects, a drag reorders them through page.layout.projects', () =>
    Effect.gen(function* () {
      page({ layout: true })
      root().setAttribute(layoutProjectsAttribute, JSON.stringify([web.path, app.path, '/gone']))
      const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
      s.subscription('placement', ProjectBubblesMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib, web] }))
      s.resolve(WriteScope, Component.noop)
      s.drop(bubble(web.path), { data: projectDragData({ paths: [app.path] }), y: 4, height: 30 }).emitted(
        IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [app.path, web.path, '/gone'] } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', app.path, web.path])
      s.keydown(bubble(app.path), 'ArrowDown', { alt: true }).emitted(
        IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [web.path, app.path, '/gone'] } }),
      )
      s.expectHas(FocusBubble.make({ placement: 'rail', path: app.path })).resolve(FocusBubble, Component.noop)
    }),
  )

  it.effect('leave 8 px between the rail’s bubbles', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      const atoms = (s.current.get(Locator.attr('data-bubblify', 'rail')).attrs?.['class'] ?? '').split(' ')
      assert.include(atoms, css.class({ gap: 1 }))
    }),
  )

  /** Mounted while the layout names `projects` for its bubbles (the shell writes them), with every known project read. */
  const named = (projects: ReadonlyArray<string>, options: { readonly compact?: boolean; readonly draft?: string } = {}) =>
    Effect.gen(function* () {
      page({ layout: true, ...(options.draft === undefined ? {} : { draft: options.draft }) })
      root().setAttribute(layoutProjectsAttribute, JSON.stringify(projects))
      const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
      s.subscription('placement', ProjectBubblesMessage.Configured({ compact: options.compact ?? true }))
      s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib, web] }))
      s.resolve(WriteScope, Component.noop)

      return s
    })

  const addButton = Locator.attr('data-project-add')

  it.effect('a bubble drags its project under the shared contract and names its add target', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      // The scene's locator tree holds attrs alone; the drag options live on the drawn view node.
      const node = [...View.nodes(s.current.view())].find(each => each._tag === 'Element' && each.attrs['data-project-bubble'] === app.path)
      assert.isDefined(node)
      if (node === undefined || node._tag !== 'Element') return
      assert.strictEqual(node.attrs[projectTargetAttribute], 'add')
      // SAFETY: `draggable(...)` stores an `Html.DragSourceOptions` under the element's `dragstart` options (Html.ts).
      const source = node.eventOptions.dragstart as Html.DragSourceOptions | undefined
      assert.deepStrictEqual(source?.data, projectDragData({ paths: [app.path] }))
      assert.strictEqual(source?.effectAllowed, 'copyMove')
    }),
  )

  // C2: any plugin's paths, not a bubble's own, may drop on a bubble; the hidden ones join where it lands.
  it.effect('a drop of hidden projects on a bubble inserts them after or before it through page.layout.projects', () =>
    Effect.gen(function* () {
      const s = yield* named([web.path, app.path])
      s.drop(bubble(app.path), { data: projectDragData({ paths: [lib.path] }), y: 26, height: 30 }).emitted(
        IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [web.path, app.path, lib.path] } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', web.path, app.path, lib.path])
      s.drop(bubble(app.path), { data: projectDragData({ paths: [lib.path] }), y: 4, height: 30 }).emitted(
        IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [web.path, lib.path, app.path] } }),
      )
      // Paths the projects list does not know are skipped silently; all unknown sends no message.
      s.drop(bubble(app.path), { data: projectDragData({ paths: ['/nowhere'] }), y: 4, height: 30 }).check(current => assert.lengthOf(current.emitted, 0))
    }),
  )

  it.effect('a copy drop on All, + or the column’s end adds the hidden projects last', () =>
    Effect.gen(function* () {
      const onAll = yield* named([web.path])
      onAll
        .drop(bubble(''), { data: projectDragData({ paths: [app.path] }) })
        .emitted(IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [web.path, app.path] } }))
      const onPlus = yield* named([web.path])
      onPlus
        .drop(addButton, { data: projectDragData({ paths: [app.path] }) })
        .emitted(IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [web.path, app.path] } }))
      const onEnd = yield* named([web.path])
      onEnd
        .drop(Locator.attr('data-bubblify', 'rail'), { data: projectDragData({ paths: [app.path] }) })
        .emitted(IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [web.path, app.path] } }))
    }),
  )

  it.effect('notre:bubblify-add adds the named projects before the project named, else last', () =>
    Effect.gen(function* () {
      const s = yield* named([web.path, app.path])
      s.fireCustomEvent('notre:bubblify-add', { detail: { paths: [lib.path], before: web.path } }).emitted(
        IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [lib.path, web.path, app.path] } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', lib.path, web.path, app.path])
      const last = yield* named([web.path])
      last
        .fireCustomEvent('notre:bubblify-add', { detail: { paths: [app.path, lib.path] } })
        .emitted(IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [web.path, app.path, lib.path] } }))
    }),
  )

  it.effect('the menu’s Move rows nudge the bubble one place, hidden at the ends, named across on the row', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      s.fire(bubble(app.path), 'contextmenu')
      assert.deepStrictEqual(menuEntries(s), ['Change image…', 'Move down', 'Remove from bubbles'])
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'bubblify:move-later' })).emitted(
        IslandEvents.RunCommand({ command: 'bubblify.move', input: { path: app.path } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', lib.path, app.path])
      s.expectHas(FocusBubble.make({ placement: 'rail', path: app.path })).resolve(FocusBubble, Component.noop)
      s.fire(bubble(app.path), 'contextmenu')
      assert.deepStrictEqual(menuEntries(s), ['Change image…', 'Move up', 'Remove from bubbles'])
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.RequestedClose({ reason: 'escape-key' }))
      const row = yield* mounted({ layout: true, compact: false })
      row.resolve(WriteScope, Component.noop)
      row.fire(bubble(app.path), 'contextmenu')
      assert.deepStrictEqual(menuEntries(row), ['Change image…', 'Move right', 'Remove from bubbles'])
    }),
  )

  // Owner, 2026-12-18: a `+` at the end of the bubbles adds a project, as Discord's Add a Server ends its column.
  it.effect('a + ends the column: its pick joins the layout’s bubbles, last, through page.layout.projects', () =>
    Effect.gen(function* () {
      const s = yield* named([web.path, app.path])
      s.expect(addButton).toHaveAttribute('data-project-add', 'rail')
      s.childEmit(ProjectPicker, 'project-add', ProjectPickerEvents.Added({ path: lib.path })).emitted(
        IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [web.path, app.path, lib.path] } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', web.path, app.path, lib.path], 'drawn last at once')
      // A folder just added to the known projects has a name only once they are read again.
      s.expectHas(LoadProjects.make())
      // One the bubbles already show changes nothing.
      s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib, web] }))
      s.childEmit(ProjectPicker, 'project-add', ProjectPickerEvents.Added({ path: app.path })).check(current => assert.lengthOf(current.emitted, 0))
    }),
  )

  it.effect('the drawer’s row ends with the same +', () =>
    Effect.gen(function* () {
      const s = yield* named([app.path], { compact: false })
      s.expect(addButton).toHaveAttribute('data-project-add', 'row')
    }),
  )

  it.effect('with no list (every project shows) the + only reads the projects again, and Remove from bubbles starts the list', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      s.expect(addButton).toHaveAttribute('data-project-add', 'rail')
      // A folder just added is a known project: with no list it shows on its own once the projects are read again.
      s.childEmit(ProjectPicker, 'project-add', ProjectPickerEvents.Added({ path: web.path })).check(current => assert.lengthOf(current.emitted, 0))
      s.expectHas(LoadProjects.make())
      s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib] }))
      s.fire(bubble(app.path), 'contextmenu')
      assert.deepStrictEqual(menuEntries(s), ['Change image…', 'Move down', 'Remove from bubbles'])
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'bubblify:remove-from-bubbles' })).emitted(
        IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [lib.path] } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', lib.path])
    }),
  )

  // A right click (or the context-menu key, or a long press) on a bubble: Remove from bubbles. The project and its threads stay.
  it.effect('a bubble’s menu removes its project from the layout’s bubbles through page.layout.projects; All has none', () =>
    Effect.gen(function* () {
      const s = yield* named([web.path, app.path, lib.path])
      s.fire(bubble(app.path), 'contextmenu')
      s.expect(bubble(app.path)).toHaveAttribute('aria-expanded', 'true')
      assert.deepStrictEqual(menuEntries(s), ['Change image…', 'Move up', 'Move down', 'Remove from bubbles'])
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'bubblify:remove-from-bubbles' })).emitted(
        IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [web.path, lib.path] } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', web.path, lib.path])
      s.expect(bubble(web.path)).toHaveAttribute('aria-expanded', 'false')
      assert.deepStrictEqual(menuEntries(s), [])
      // All is no project: it opens no menu.
      assert.throws(() => s.fire(bubble(''), 'contextmenu'))
    }),
  )

  // A right click opens the menu where the pointer is (a desktop context menu); the context-menu key, which reports no
  // pointer, hangs it off the bubble.
  it.effect('a right click anchors the menu at the pointer, the keyboard on the bubble', () =>
    Effect.gen(function* () {
      const s = yield* named([web.path, app.path])
      s.fire(bubble(app.path), 'contextmenu', { x: 120, y: 340 })
      s.expect(bubble(app.path)).toHaveAttribute('data-menu-point', '120,340')
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.RequestedClose({ reason: 'escape-key' }))
      s.fire(bubble(app.path), 'contextmenu', { x: 0, y: 0 })
      s.expect(bubble(app.path)).toHaveAttribute('aria-expanded', 'true')
      assert.isUndefined(s.current.get(bubble(app.path)).attrs?.['data-menu-point'], 'no pointer: anchored on the bubble')
    }),
  )

  // QA 2026-12-18: a layout applied whose bubbles leave out the project the side views followed kept listing that
  // project's threads, with no bubble lit.
  it.effect('a layout applied without the followed project brings the side views to the active tab’s project, else All', () =>
    Effect.gen(function* () {
      const s = yield* named([app.path, lib.path, web.path], { draft: app.path })
      s.click(bubble(lib.path))
        .emitted(opensThreads)
        .expectHas(WriteScope.make({ project: lib.path, tab: app.path }))
        .resolve(WriteScope, Component.noop)
      s.subscription('shown-layout', ProjectBubblesMessage.ShownLayout({ on: true, projects: [app.path, web.path] }))
      s.expectHas(WriteScope.make({ project: app.path, tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.click(bubble(web.path))
        .emitted(opensThreads)
        .expectHas(WriteScope.make({ project: web.path, tab: app.path }))
        .resolve(WriteScope, Component.noop)
      s.subscription('shown-layout', ProjectBubblesMessage.ShownLayout({ on: true, projects: [lib.path] }))
      s.expectHas(WriteScope.make({ project: '', tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble('')).toHaveAttribute('data-lit', 'true')
    }),
  )

  it.effect('removing the project the side views follow brings them back to All', () =>
    Effect.gen(function* () {
      const s = yield* named([app.path, lib.path], { draft: app.path })
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.fire(bubble(app.path), 'contextmenu')
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'bubblify:remove-from-bubbles' })).emitted(
        IslandEvents.RunCommand({ command: 'layout.projects', input: { projects: [lib.path] } }),
      )
      s.expectHas(WriteScope.make({ project: '', tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble('')).toHaveAttribute('data-lit', 'true')
    }),
  )
})

/**
 * A project's picture (owner, 2026-12-18; VP17): Discord's server icons. The bubble draws it in place of the initials, the
 * same size and shape, the pill and the ring unchanged, and falls back to the initials when it fails to load. A bubble's
 * menu opens the threads plugin's shared picture sheet (`page.threads.project.image`, T11) and removes a set picture.
 */
describe('a project bubble’s picture', () => {
  const logo = 'data:image/png;base64,iVBORw0KGgo='
  const picked = 'data:image/webp;base64,UklGRg=='
  const pictured = { ...app, image: logo, imageSource: 'set' as const }
  const detected = { ...lib, image: logo, imageSource: 'detected' as const }

  const withPictures = Effect.gen(function* () {
    page({ layout: true, draft: app.path })
    const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
    s.subscription('placement', ProjectBubblesMessage.Configured({ compact: true }))
    s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [pictured, detected, web] }))
    s.resolve(WriteScope, Component.noop)

    return s
  })

  /** The picture drawn in the bubble of `path`, if any. */
  const imageOf = (s: HtmlScene.Steps<typeof ProjectBubblesNoDeps>, path: string) =>
    s.current.all(Locator.inside(bubble(path), Locator.attr('data-project-image', path)))

  it.effect('draws the picture instead of the initials, with the lit bubble’s pill kept, and the initials without one', () =>
    Effect.gen(function* () {
      const s = yield* withPictures
      const drawn = imageOf(s, app.path)
      assert.lengthOf(drawn, 1)
      assert.strictEqual(drawn[0]?.attrs?.['src'], logo)
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.expect(Locator.attr('data-part', 'pill')).toHaveCount(1)
      assert.lengthOf(imageOf(s, lib.path), 1, 'a picture found in the folder is drawn too')
      assert.lengthOf(imageOf(s, web.path), 0)
      s.expect(bubble(web.path)).toHaveText('WE')
    }),
  )

  it.effect('falls back to the initials when the picture fails to load', () =>
    Effect.gen(function* () {
      const s = yield* withPictures
      s.fire(Locator.attr('data-project-image', app.path), 'error')
      assert.lengthOf(imageOf(s, app.path), 0)
      s.expect(bubble(app.path)).toHaveText('AP')
    }),
  )

  it.effect('its menu offers Change image… on every project, and Remove image only where a person set one', () =>
    Effect.gen(function* () {
      const s = yield* withPictures
      s.fire(bubble(app.path), 'contextmenu')
      assert.deepStrictEqual(menuEntries(s), ['Change image…', 'Remove image', 'Move down', 'Remove from bubbles'])
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.RequestedClose({ reason: 'escape-key' }))
      s.fire(bubble(lib.path), 'contextmenu')
      assert.deepStrictEqual(
        menuEntries(s),
        ['Change image…', 'Move up', 'Move down', 'Remove from bubbles'],
        'a found picture is not removed: detection is a setting',
      )
    }),
  )

  it.effect('Remove image clears it through page.threads.project.image and draws the picture read again', () =>
    Effect.gen(function* () {
      const s = yield* withPictures
      s.fire(bubble(app.path), 'contextmenu')
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'bubblify:remove-image' })).emitted(
        IslandEvents.RunCommand({ command: 'threads.project.image', input: { path: app.path, image: null } }),
      )
      s.expectHas(LoadProjects.make())
      s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [{ ...app, image: null, imageSource: null }, detected, web] }))
      assert.lengthOf(imageOf(s, app.path), 0)
      s.expect(bubble(app.path)).toHaveText('AP')
    }),
  )

  it.effect('Change image… opens the shared picture sheet; Chosen sets it through page.threads.project.image', () =>
    Effect.gen(function* () {
      const s = yield* withPictures
      s.fire(bubble(app.path), 'contextmenu')
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'bubblify:change-image' }))
      // The sheet is the sheet's own component (its view is the threads plugin's, pinned in `project-image`); its pick
      // comes back to the bubble as `Chosen`, which runs the page command and closes it.
      s.expectNone()
      s.childEmit(ProjectImageSheet, 'project-image-sheet', ProjectImageSheetEvents.Chosen({ path: app.path, image: picked })).emitted(
        IslandEvents.RunCommand({ command: 'threads.project.image', input: { path: app.path, image: picked } }),
      )
      assert.strictEqual(imageOf(s, app.path)[0]?.attrs?.['src'], picked, 'drawn at once')
      // The sheet is closed now: its child is no longer in the tree.
      assert.throws(() => s.childEmit(ProjectImageSheet, 'project-image-sheet', ProjectImageSheetEvents.Closed()))
    }),
  )

  it.effect('with the threads plugin’s picture operations not served, the menu leaves picture rows out', () =>
    Effect.gen(function* () {
      pageOperations.provide(new Set(['projects.list']))
      const s = yield* withPictures
      s.fire(bubble(app.path), 'contextmenu')
      assert.deepStrictEqual(menuEntries(s), ['Move down', 'Remove from bubbles'])
      s.expect(Locator.attr('data-project-image-sheet')).toBeAbsent()
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.RequestedClose({ reason: 'escape-key' }))
    }),
  )
})

describe('the phone’s project chip', () => {
  it.effect('draws the scoped project’s picture in its mini bubble, and its initials without one', () =>
    Effect.gen(function* () {
      root().setAttribute(scopedProjectAttribute, app.path)
      const s = yield* HtmlScene.make(ChipNoDeps, {})
      s.resolve(LoadChipProjects, ChipMessage.LoadedProjects({ projects: [{ ...app, image: 'data:image/png;base64,iVBORw0KGgo=', imageSource: 'set' }] }))
      s.expect(Locator.attr('data-part', 'chip-image')).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo=')
      s.fire(Locator.attr('data-part', 'chip-image'), 'error')
      s.expect(Locator.attr('data-part', 'chip-image')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'chip-bubble')).toHaveText('AP')
    }),
  )
})
