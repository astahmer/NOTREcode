// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { afterEach, assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui'
import {
  focusedDraftProjectAttribute,
  focusedThreadAttribute,
  layoutProjectScopeAttribute,
  scopedProjectAttribute,
  scopedTabProjectAttribute,
  viewIdAttribute,
  viewProjectsAttribute,
} from '@notrecode/web-plugin/page-focus'
import { css } from '@notrecode/design/css'
import { IslandEvents } from '@notrecode/web-plugin'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { ProjectPicker, ProjectPickerEvents } from '@notrecode/threads/project-picker'
import { Effect } from 'effect'
import { projectScopeBuiltin } from '../src/builtin.ts'
import { projectScopePlugin } from '../src/index.ts'
import {
  LoadProjects,
  OpenImagePicker,
  ProjectBubblesMessage,
  ProjectBubblesNoDeps,
  projectDrag,
  ReadImage,
  ResolveThread,
  WriteScope,
} from '../src/ui/bubbles.ts'
import { ChipMessage, ChipNoDeps, LoadChipProjects } from '../src/ui/chip.ts'

/**
 * The project bubbles (views-and-projects V2, V3): All and one bubble per project in the rail (a row in the phone's
 * drawer), and the page's scoped project written only while the layout turns scope on (VP4). Focusing
 * a tab moves the bubble to its project (VP9); a bubble press changes the side views only, never a tab, and the active
 * tab's project keeps a ring until a press on it or the next tab change (VP10).
 */

const root = () => document.documentElement

/** The page as the shell leaves it: whether the layout turns scope on, and the focused tab. */
const page = (options: { readonly layout: boolean; readonly thread?: string; readonly draft?: string }) => {
  if (options.layout) root().setAttribute(layoutProjectScopeAttribute, '')
  else root().removeAttribute(layoutProjectScopeAttribute)
  root().setAttribute(focusedThreadAttribute, options.thread ?? '')
  root().setAttribute(focusedDraftProjectAttribute, options.draft ?? '')
}

afterEach(() => {
  for (const attribute of [
    layoutProjectScopeAttribute,
    focusedThreadAttribute,
    focusedDraftProjectAttribute,
    scopedProjectAttribute,
    scopedTabProjectAttribute,
    viewIdAttribute,
    viewProjectsAttribute,
  ])
    root().removeAttribute(attribute)
})

const app = { path: '/home/me/app', name: 'app', position: null }
const lib = { path: '/home/me/lib', name: 'lib', position: null }
const web = { path: '/home/me/web', name: 'web', position: null }
const bubble = (path: string) => Locator.attr('data-project-bubble', path)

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

describe('the project-scope plugin', () => {
  it('is off by default (VP2)', () => {
    assert.isFalse(projectScopeBuiltin.enabledByDefault)
    assert.strictEqual(projectScopeBuiltin.id, 'project-scope')
  })

  it.effect('contributes the bubbles to shell.rail-projects, drawn only while projects.list is served', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([layoutBase, projectScopePlugin()], {})
      const entries = yield* kernel.invoke(uiContributions, { slot: 'shell.rail-projects' })
      const bubbles = entries.find(entry => entry.id === 'project-scope.bubbles')
      assert.isDefined(bubbles)
      assert.deepInclude(bubbles, { _tag: 'SlotItem', plugin: 'project-scope', slot: 'shell.rail-projects', requires: ['projects.list'] })
      // The reorder a drag and Alt with an arrow run, as a page command the palette and WebMCP reach too.
      const commands = (yield* kernel.invoke(uiContributions, {})).flatMap(entry => (entry._tag === 'PageCommand' ? [entry.id] : []))
      assert.include(commands, 'page.projectscope.move')
      // A bubble's Change image… and Remove image run it, and the palette and WebMCP reach it too.
      assert.include(commands, 'page.projectscope.image')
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
      s.expect(Locator.attr('data-project-scope', 'rail')).toBeAbsent()
      s.expect(bubble('')).toBeAbsent()
    }),
  )

  it.effect('draw All and one bubble per project with the lit one pilled, as a column in the rail and no apps of their own', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.expectHas(WriteScope.make({ project: '', tab: null })).resolve(WriteScope, Component.noop)
      s.expect(Locator.attr('data-project-scope', 'rail')).toExist()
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
      s.expect(Locator.attr('data-project-scope', 'row')).toExist()
      s.expect(Locator.attr('data-project-scope', 'rail')).toBeAbsent()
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
      s.click(bubble(lib.path))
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
      s.subscription('shown-layout', ProjectBubblesMessage.ShownLayout({ on: true, view: null, projects: null }))
      s.expectHas(WriteScope.make({ project: '', tab: null })).resolve(WriteScope, Component.noop)
      s.expect(bubble('')).toExist()
      s.subscription('shown-layout', ProjectBubblesMessage.ShownLayout({ on: false, view: null, projects: null }))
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

  it.effect('VP9, VP10: a bubble press changes the side views only, and the active tab keeps a ring until it is pressed', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true, draft: app.path })
      s.resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'false')

      // The press scopes the side views to lib and asks the page for nothing: no tab opens, moves or closes.
      s.click(bubble(lib.path))
      s.check(current => assert.lengthOf(current.emitted, 0, 'a bubble press never touches a tab'))
      s.expectHas(WriteScope.make({ project: lib.path, tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'true')
      s.expect(bubble(lib.path)).toHaveAttribute('data-ring', 'false')

      s.click(bubble(app.path))
      s.expectHas(WriteScope.make({ project: app.path, tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'false')

      // All is a bubble too; the next tab change realigns the ring away.
      s.click(bubble(''))
      s.expectHas(WriteScope.make({ project: '', tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'true')
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: '', draft: lib.path }))
      s.expectHas(WriteScope.make({ project: lib.path, tab: lib.path })).resolve(WriteScope, Component.noop)
      s.expect(Locator.attr('data-ring', 'true')).toBeAbsent()
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')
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

  // VP1, VP8: column 1 is All and the active view's projects. The views plugin names them through the page
  // (`data-view-projects`), never through an import: absent (views off, the view names none), every project shows.
  it.effect('show only the active view’s projects, in the view’s order, while the page names them, and every project without', () =>
    Effect.gen(function* () {
      page({ layout: true })
      root().setAttribute(viewProjectsAttribute, JSON.stringify([web.path, app.path]))
      const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
      s.subscription('placement', ProjectBubblesMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib, web] }))
      s.resolve(WriteScope, Component.noop)
      assert.deepStrictEqual(drawnBubbles(s), ['', web.path, app.path], 'All, then the view’s projects in its order')

      s.subscription('shown-layout', ProjectBubblesMessage.ShownLayout({ on: true, view: 'work', projects: [lib.path] }))
      assert.deepStrictEqual(drawnBubbles(s), ['', lib.path])

      // Views off (or a view with no projects): the attribute goes and every project shows again.
      s.subscription('shown-layout', ProjectBubblesMessage.ShownLayout({ on: true, view: null, projects: null }))
      assert.deepStrictEqual(drawnBubbles(s), ['', app.path, lib.path, web.path])
    }),
  )

  it.effect('show every project when the page names no view projects (the views plugin off)', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      assert.deepStrictEqual(drawnBubbles(s), ['', app.path, lib.path])
    }),
  )

  // The rail's launchers reorder by dragging (owner, 2026-12-18): the bubbles do the same, with the same drop line.
  it.effect('a bubble dragged onto another moves the project through page.projectscope.move, before or after by the half it lands on', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      s.drop(bubble(app.path), { data: { [projectDrag]: lib.path }, y: 4, height: 30 }).emitted(
        IslandEvents.RunCommand({ command: 'projectscope.move', input: { path: lib.path, before: app.path } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', lib.path, app.path], 'drawn in the new order at once')
      // The lower half of the last bubble: it goes last, which `projects.move` takes as no `before`.
      s.drop(bubble(app.path), { data: { [projectDrag]: lib.path }, y: 26, height: 30 }).emitted(
        IslandEvents.RunCommand({ command: 'projectscope.move', input: { path: lib.path } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', app.path, lib.path])
    }),
  )

  it.effect('All stays first: it neither drags nor takes a drop, and a drop where the project already is changes nothing', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('draggable', 'true')
      assert.isUndefined(s.current.get(bubble('')).attrs?.['draggable'], 'All is not draggable')
      assert.throws(() => s.drop(bubble(''), { data: { [projectDrag]: lib.path } }))
      s.drop(bubble(lib.path), { data: { [projectDrag]: app.path }, y: 4, height: 30 }).check(current => assert.lengthOf(current.emitted, 0))
    }),
  )

  it.effect('in the phone’s row the half is read across, not down', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true, compact: false })
      s.resolve(WriteScope, Component.noop)
      s.drop(bubble(app.path), { data: { [projectDrag]: lib.path }, x: 4, width: 44, y: 40, height: 44 }).emitted(
        IslandEvents.RunCommand({ command: 'projectscope.move', input: { path: lib.path, before: app.path } }),
      )
    }),
  )

  it.effect('Alt with an arrow along the column moves the focused bubble one place, as the drag does', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      s.keydown(bubble(app.path), 'ArrowDown', { alt: true }).emitted(IslandEvents.RunCommand({ command: 'projectscope.move', input: { path: app.path } }))
      assert.deepStrictEqual(drawnBubbles(s), ['', lib.path, app.path])
      s.keydown(bubble(app.path), 'ArrowUp', { alt: true }).emitted(
        IslandEvents.RunCommand({ command: 'projectscope.move', input: { path: app.path, before: lib.path } }),
      )
      // Already first: nothing to do. Without Alt the arrow is the page's.
      s.keydown(bubble(app.path), 'ArrowUp', { alt: true }).check(current => assert.lengthOf(current.emitted, 0))
      s.keydown(bubble(app.path), 'ArrowDown').expectIgnored()
    }),
  )

  // VP1: while the page names the view's projects, their order is the view's: the view keeps it (`views.update`
  // through the views plugin's `page.views.projects`), named by command id, never by an import.
  it.effect('while the page names the view’s projects, a drag reorders the view’s projects through page.views.projects', () =>
    Effect.gen(function* () {
      page({ layout: true })
      root().setAttribute(viewIdAttribute, 'work')
      root().setAttribute(viewProjectsAttribute, JSON.stringify([web.path, app.path, '/gone']))
      const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
      s.subscription('placement', ProjectBubblesMessage.Configured({ compact: true }))
      s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib, web] }))
      s.resolve(WriteScope, Component.noop)
      s.drop(bubble(web.path), { data: { [projectDrag]: app.path }, y: 4, height: 30 }).emitted(
        IslandEvents.RunCommand({ command: 'views.projects', input: { id: 'work', projects: [app.path, web.path, '/gone'] } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', app.path, web.path])
      s.keydown(bubble(app.path), 'ArrowDown', { alt: true }).emitted(
        IslandEvents.RunCommand({ command: 'views.projects', input: { id: 'work', projects: [web.path, app.path, '/gone'] } }),
      )
    }),
  )

  it.effect('leave 8 px between the rail’s bubbles', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      const atoms = (s.current.get(Locator.attr('data-project-scope', 'rail')).attrs?.['class'] ?? '').split(' ')
      assert.include(atoms, css.class({ gap: 1 }))
    }),
  )

  /** Mounted while the view `work` names `projects` (the views plugin's bar writes them), with every known project read. */
  const inView = (projects: ReadonlyArray<string>, options: { readonly compact?: boolean; readonly draft?: string } = {}) =>
    Effect.gen(function* () {
      page({ layout: true, ...(options.draft === undefined ? {} : { draft: options.draft }) })
      root().setAttribute(viewIdAttribute, 'work')
      root().setAttribute(viewProjectsAttribute, JSON.stringify(projects))
      const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
      s.subscription('placement', ProjectBubblesMessage.Configured({ compact: options.compact ?? true }))
      s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib, web] }))
      s.resolve(WriteScope, Component.noop)

      return s
    })

  const addButton = Locator.attr('data-project-add')

  // Owner, 2026-12-18: a `+` at the end of the bubbles adds a project to the view, as Discord's Add a Server ends its column.
  it.effect('a + ends the column while a view names the projects: its pick joins the view, last, through page.views.projects', () =>
    Effect.gen(function* () {
      const s = yield* inView([web.path, app.path])
      s.expect(addButton).toHaveAttribute('data-project-add', 'rail')
      s.childEmit(ProjectPicker, 'project-add', ProjectPickerEvents.Added({ path: lib.path })).emitted(
        IslandEvents.RunCommand({ command: 'views.projects', input: { id: 'work', projects: [web.path, app.path, lib.path] } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', web.path, app.path, lib.path], 'drawn last at once')
      // A folder just added to the known projects has a name only once they are read again.
      s.expectHas(LoadProjects.make())
      // One the view already names changes nothing.
      s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib, web] }))
      s.childEmit(ProjectPicker, 'project-add', ProjectPickerEvents.Added({ path: app.path })).check(current => assert.lengthOf(current.emitted, 0))
    }),
  )

  it.effect('the drawer’s row ends with the same +', () =>
    Effect.gen(function* () {
      const s = yield* inView([app.path], { compact: false })
      s.expect(addButton).toHaveAttribute('data-project-add', 'row')
    }),
  )

  it.effect('with no view naming the projects (every project shows) there is no +, and a bubble’s menu has no Remove from view', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.resolve(WriteScope, Component.noop)
      s.expect(addButton).toBeAbsent()
      s.fire(bubble(app.path), 'contextmenu')
      assert.deepStrictEqual(menuEntries(s), ['Change image…'])
    }),
  )

  // A right click (or the context-menu key, or a long press) on a bubble: Remove from view. The project and its threads stay.
  it.effect('a bubble’s menu removes its project from the view through page.views.projects; All has none', () =>
    Effect.gen(function* () {
      const s = yield* inView([web.path, app.path, lib.path])
      s.fire(bubble(app.path), 'contextmenu')
      s.expect(bubble(app.path)).toHaveAttribute('aria-expanded', 'true')
      assert.deepStrictEqual(menuEntries(s), ['Change image…', 'Remove from view'])
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'project-scope:remove-from-view' })).emitted(
        IslandEvents.RunCommand({ command: 'views.projects', input: { id: 'work', projects: [web.path, lib.path] } }),
      )
      assert.deepStrictEqual(drawnBubbles(s), ['', web.path, lib.path])
      s.expect(bubble(web.path)).toHaveAttribute('aria-expanded', 'false')
      assert.deepStrictEqual(menuEntries(s), [])
      // All is no project of the view: it opens no menu.
      assert.throws(() => s.fire(bubble(''), 'contextmenu'))
    }),
  )

  // A right click opens the menu where the pointer is (a desktop context menu); the context-menu key, which reports no
  // pointer, hangs it off the bubble.
  it.effect('a right click anchors the menu at the pointer, the keyboard on the bubble', () =>
    Effect.gen(function* () {
      const s = yield* inView([web.path, app.path])
      s.fire(bubble(app.path), 'contextmenu', { x: 120, y: 340 })
      s.expect(bubble(app.path)).toHaveAttribute('data-menu-point', '120,340')
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.RequestedClose({ reason: 'escape-key' }))
      s.fire(bubble(app.path), 'contextmenu', { x: 0, y: 0 })
      s.expect(bubble(app.path)).toHaveAttribute('aria-expanded', 'true')
      assert.isUndefined(s.current.get(bubble(app.path)).attrs?.['data-menu-point'], 'no pointer: anchored on the bubble')
    }),
  )

  it.effect('removing the project the side views follow brings them back to All', () =>
    Effect.gen(function* () {
      const s = yield* inView([app.path, lib.path], { draft: app.path })
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.fire(bubble(app.path), 'contextmenu')
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'project-scope:remove-from-view' })).emitted(
        IslandEvents.RunCommand({ command: 'views.projects', input: { id: 'work', projects: [lib.path] } }),
      )
      s.expectHas(WriteScope.make({ project: '', tab: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble('')).toHaveAttribute('data-lit', 'true')
    }),
  )
})

/**
 * A project's picture (owner, 2026-12-18; VP17): Discord's server icons. The bubble draws it in place of the initials, the
 * same size and shape, the pill and the ring unchanged, and falls back to the initials when it fails to load. A bubble's
 * menu changes it (a file read here into a `data:` URL, `page.projectscope.image`) and removes a set one.
 */
describe('a project bubble’s picture', () => {
  const logo = 'data:image/png;base64,iVBORw0KGgo='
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
      assert.deepStrictEqual(menuEntries(s), ['Change image…', 'Remove image'])
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.RequestedClose({ reason: 'escape-key' }))
      s.fire(bubble(lib.path), 'contextmenu')
      assert.deepStrictEqual(menuEntries(s), ['Change image…'], 'a found picture is not removed: detection is a setting')
    }),
  )

  it.effect('Remove image clears it through page.projectscope.image and draws the initials at once', () =>
    Effect.gen(function* () {
      const s = yield* withPictures
      s.fire(bubble(app.path), 'contextmenu')
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'project-scope:remove-image' })).emitted(
        IslandEvents.RunCommand({ command: 'projectscope.image', input: { path: app.path, image: null } }),
      )
      assert.lengthOf(imageOf(s, app.path), 0)
      s.expect(bubble(app.path)).toHaveText('AP')
    }),
  )

  it.effect('Change image… opens the file picker, reads the picked image and sets it through page.projectscope.image', () =>
    Effect.gen(function* () {
      const s = yield* withPictures
      s.fire(bubble(web.path), 'contextmenu')
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'project-scope:change-image' }))
      s.expectHas(OpenImagePicker.make({ id: 'project-image-input-rail' })).resolve(OpenImagePicker, Component.noop)
      s.expect(Locator.attr('id', 'project-image-input-rail')).toHaveAttribute('accept', 'image/png,image/jpeg,image/webp,image/svg+xml')
      const file = new File([Uint8Array.of(0x89, 0x50, 0x4e, 0x47)], 'logo.png', { type: 'image/png' })
      s.fire(Locator.attr('id', 'project-image-input-rail'), 'change', { files: [file] })
      s.expectHas(ReadImage.make({ path: web.path, file }))
      s.resolve(ReadImage, ProjectBubblesMessage.ImageRead({ path: web.path, image: logo })).emitted(
        IslandEvents.RunCommand({ command: 'projectscope.image', input: { path: web.path, image: logo } }),
      )
      assert.lengthOf(imageOf(s, web.path), 1, 'drawn at once')
    }),
  )

  it.effect('a picture that cannot be used says why on the bubble and changes nothing', () =>
    Effect.gen(function* () {
      const s = yield* withPictures
      s.fire(bubble(web.path), 'contextmenu')
      s.childEmit(Menu, 'project-menu-rail', MenuEvents.Picked({ value: 'project-scope:change-image' }))
      s.resolve(OpenImagePicker, Component.noop)
      const file = new File(['x'], 'notes.txt', { type: 'text/plain' })
      s.fire(Locator.attr('id', 'project-image-input-rail'), 'change', { files: [file] })
      s.resolve(ReadImage, ProjectBubblesMessage.ImageRefused({ path: web.path, message: 'Pick a PNG, JPEG, WebP or SVG image of at most 256 KB.' }))
      assert.lengthOf(imageOf(s, web.path), 0)
      s.expect(Locator.attr('data-project-image-problem')).toHaveText('Pick a PNG, JPEG, WebP or SVG image of at most 256 KB.')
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
