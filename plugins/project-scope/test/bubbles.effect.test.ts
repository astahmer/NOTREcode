// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { afterEach, assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui'
import { IslandEvents } from '@notrecode/web-plugin'
import { focusedDraftProjectAttribute, focusedThreadAttribute, layoutProjectScopeAttribute, scopedProjectAttribute } from '@notrecode/web-plugin/page-focus'
import { Effect } from 'effect'
import { projectScopeBuiltin } from '../src/builtin.ts'
import { projectScopePlugin } from '../src/index.ts'
import { LoadProjects, LoadViews, ProjectBubblesMessage, ProjectBubblesNoDeps, ResolveThread, WriteScope } from '../src/ui/bubbles.ts'

/**
 * The project bubbles (views-and-projects V2, V3): All and one bubble per project in the rail, the lit project's views
 * that follow it under them, and the page's scoped project written only while the layout turns scope on (VP4). Focusing
 * a tab moves the bubble to its project (VP9); a bubble press changes the side views only, never a tab, and the active
 * tab's project keeps a ring with "Active tab: <project> · Back" until Back or the next tab change (VP10).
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
  for (const attribute of [layoutProjectScopeAttribute, focusedThreadAttribute, focusedDraftProjectAttribute, scopedProjectAttribute])
    root().removeAttribute(attribute)
})

const app = { path: '/home/me/app', name: 'app', position: null }
const lib = { path: '/home/me/lib', name: 'lib', position: null }
const views = [
  { kind: 'threads', title: 'Threads', icon: 'threads' },
  { kind: 'vcs-history', title: 'VCS', icon: 'graph' },
]

const bubble = (path: string) => Locator.attr('data-project-bubble', path)

/** Mounts the bubbles with the reads answered: both projects, both views that follow the project. */
const mounted = (options: Parameters<typeof page>[0]) =>
  Effect.gen(function* () {
    page(options)
    const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
    s.resolve(LoadProjects, ProjectBubblesMessage.LoadedProjects({ projects: [app, lib] }))
    s.resolve(LoadViews, ProjectBubblesMessage.LoadedViews({ views }))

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
    }).pipe(Effect.scoped),
  )
})

describe('the project bubbles', () => {
  it.effect('draw nothing and write no scoped project while the layout keeps scope off (VP4)', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: false })
      s.expectHas(WriteScope.make({ project: null })).resolve(WriteScope, Component.noop)
      s.expect(Locator.attr('data-project-scope', 'rail')).toBeAbsent()
      s.expect(bubble('')).toBeAbsent()
    }),
  )

  it.effect('draw All and one bubble per project with the lit one pilled, and the lit project’s views that follow it', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true })
      s.expectHas(WriteScope.make({ project: '' })).resolve(WriteScope, Component.noop)
      s.expect(bubble('')).toHaveAttribute('data-lit', 'true')
      s.expect(bubble('')).toHaveText('All')
      s.expect(bubble(app.path)).toHaveText('AP')
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'false')
      s.expect(Locator.attr('data-part', 'pill')).toHaveCount(1)
      s.expect(Locator.attr('data-project-app')).toHaveCount(2)
      s.expect(Locator.attr('data-part', 'apps-name')).toHaveText('All')
      // A press on a view opens or shows it through the page's own panel.open.
      s.click(Locator.attr('data-project-app', 'vcs-history')).emitted(IslandEvents.OpenPanel({ kind: 'vcs-history', params: {} }))
    }),
  )

  it.effect('write the scoped project when the layout turns scope on, and remove it when it turns it off', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: false })
      s.resolve(WriteScope, Component.noop)
      s.subscription('layout-scope', ProjectBubblesMessage.LayoutScope({ on: true }))
      s.expectHas(WriteScope.make({ project: '' })).resolve(WriteScope, Component.noop)
      s.expect(bubble('')).toExist()
      s.subscription('layout-scope', ProjectBubblesMessage.LayoutScope({ on: false }))
      s.expectHas(WriteScope.make({ project: null })).resolve(WriteScope, Component.noop)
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
      s.expectHas(WriteScope.make({ project: lib.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')
      s.expect(Locator.attr('data-part', 'apps-name')).toHaveText('lib')

      // A new-thread tab has no thread: its folder names the project.
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: '', draft: app.path }))
      s.expectHas(WriteScope.make({ project: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')

      // A tab with no project (a terminal, a new thread with no folder) leaves the bubble where it is.
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: '', draft: '' }))
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')

      // A thread read once is not read again: its project is kept (a thread never changes project).
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: 't1', draft: '' }))
      s.expectHas(WriteScope.make({ project: lib.path })).resolve(WriteScope, Component.noop)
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

  it.effect('VP9, VP10: a bubble press changes the side views only, the active tab keeps a ring, and Back realigns', () =>
    Effect.gen(function* () {
      const s = yield* mounted({ layout: true, draft: app.path })
      s.resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'false')

      // The press scopes the side views to lib and asks the page for nothing: no tab opens, moves or closes.
      s.click(bubble(lib.path))
      s.check(current => assert.lengthOf(current.emitted, 0, 'a bubble press never touches a tab'))
      s.expectHas(WriteScope.make({ project: lib.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'true')
      s.expect(bubble(lib.path)).toHaveAttribute('data-ring', 'false')
      s.expect(Locator.attr('data-part', 'active-tab')).toHaveText('Active tab: appBack')

      s.click(Locator.attr('data-project-back', ''))
      s.expectHas(WriteScope.make({ project: app.path })).resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-lit', 'true')
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'false')
      s.expect(Locator.attr('data-part', 'active-tab')).toBeAbsent()

      // All is a bubble too; the next tab change realigns the ring away.
      s.click(bubble(''))
      s.expectHas(WriteScope.make({ project: '' })).resolve(WriteScope, Component.noop)
      s.expect(bubble(app.path)).toHaveAttribute('data-ring', 'true')
      s.subscription('focus', ProjectBubblesMessage.Focused({ thread: '', draft: lib.path }))
      s.expectHas(WriteScope.make({ project: lib.path })).resolve(WriteScope, Component.noop)
      s.expect(Locator.attr('data-ring', 'true')).toBeAbsent()
      s.expect(bubble(lib.path)).toHaveAttribute('data-lit', 'true')
    }),
  )

  it.effect('a read of the projects that fails keeps All and says why in its tip', () =>
    Effect.gen(function* () {
      page({ layout: true })
      const s = yield* HtmlScene.make(ProjectBubblesNoDeps, {})
      s.resolve(LoadProjects, ProjectBubblesMessage.ProjectsFailed({ message: 'projects.list is not served' }))
      s.resolve(LoadViews, ProjectBubblesMessage.LoadedViews({ views: [] }))
      s.resolve(WriteScope, Component.noop)
      s.expect(bubble('')).toHaveAttribute('data-tip', 'All projects · the projects could not be read: projects.list is not served')
    }),
  )
})
