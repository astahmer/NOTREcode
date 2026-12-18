// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { FocusSearch, LauncherMessage, LauncherNoDeps, LoadViews, Refine } from '../src/ui/launcher.ts'

const views = [
  { kind: 'thread', title: 'New thread', description: 'A conversation with an agent.', icon: null, plugin: null, count: 0, tone: 'accent' as const },
  { kind: 'usage', title: 'Usage', description: 'Tokens and cost by model, account and thread.', icon: null, plugin: null, count: 0, tone: 'accent' as const },
  { kind: 'vcs-history', title: 'Version control', description: null, icon: null, plugin: 'workspace', count: 0, tone: 'accent' as const },
]

/** The new tab's launcher (owner round 8, item 6). */
describe('the launcher', () => {
  it.effect('lists the views with their line in two sections, filters them by the search, and a pick opens the view in its place', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(LauncherNoDeps, {})).mounted(FocusSearch)
      s.resolve(LoadViews, LauncherMessage.Loaded({ views })).resolve(Refine, LauncherMessage.Refined({ off: [], counts: [] }))
      s.expect(Locator.attr('data-launcher-views', '3')).toExist()
      s.expect(Locator.attr('aria-label', 'Views')).toHaveText(/Usage/)
      s.expect(Locator.attr('aria-label', 'From plugins')).toHaveText(/Version control/)
      s.expect(Locator.attr('data-launcher-view', 'usage')).toHaveText(/Tokens and cost/)
      s.type(Locator.attr('data-launcher-search'), 'version')
      s.expect(Locator.attr('data-launcher-views', '1')).toExist()
      s.click(Locator.attr('data-launcher-view', 'vcs-history'))
      s.emitted(IslandEvents.OpenPanel({ kind: 'vcs-history', params: {}, replace: true }))
    }),
  )

  // Owner 2026-12-17 item 1: a view of one thread (Annotations, Checkpoints) sat among the installation's views under From
  // plugins. It is listed apart, under This thread: it opens pinned to the focused thread.
  it.effect('lists a view of one thread under This thread, apart from the views of the whole installation', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(LauncherNoDeps, {})).mounted(FocusSearch)
      const annotations = {
        kind: 'annotations',
        title: 'Annotations',
        description: null,
        icon: null,
        plugin: 'annotations',
        thread: true,
        count: 0,
        tone: 'accent' as const,
      }
      s.resolve(LoadViews, LauncherMessage.Loaded({ views: [...views, annotations] })).resolve(Refine, LauncherMessage.Refined({ off: [], counts: [] }))
      s.expect(Locator.inside(Locator.attr('aria-label', 'This thread'), Locator.attr('data-launcher-view', 'annotations'))).toExist()
      s.expect(Locator.inside(Locator.attr('aria-label', 'From plugins'), Locator.attr('data-launcher-view', 'annotations'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('aria-label', 'From plugins'), Locator.attr('data-launcher-view', 'vcs-history'))).toExist()
    }),
  )

  it.effect('leads with New thread and New project, as VS Code’s empty editor group and Arc’s new tab lead with what to start', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(LauncherNoDeps, {})).mounted(FocusSearch)
      s.resolve(LoadViews, LauncherMessage.Loaded({ views })).resolve(Refine, LauncherMessage.Refined({ off: [], counts: [] }))
      s.expect(Locator.attr('aria-label', 'Start')).toHaveText(/^New thread.*New project/)
      s.expect(Locator.attr('aria-label', 'Views')).toHaveText(/^ViewsUsage/)
      s.click(Locator.attr('data-launcher-start', 'project'))
      s.emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: '', add: 'clone' }, replace: true }))
    }),
  )

  it.effect('a view with things waiting wears its count pill after its name, 99+ past 99; a view with none wears no pill', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(LauncherNoDeps, {})).mounted(FocusSearch)
      s.resolve(
        LoadViews,
        LauncherMessage.Loaded({
          views: [
            { kind: 'access-requests', title: 'Access requests', description: null, icon: null, plugin: null, count: 3, tone: 'accent' },
            { kind: 'notification-inbox', title: 'Notifications', description: null, icon: null, plugin: null, count: 140, tone: 'accent' },
            ...views,
          ],
        }),
      ).resolve(Refine, LauncherMessage.Refined({ off: [], counts: [] }))
      s.expect(Locator.attr('data-launcher-count', 'access-requests')).toHaveText('3')
      s.expect(Locator.attr('data-launcher-count', 'notification-inbox')).toHaveText('99+')
      s.expect(Locator.attr('data-launcher-count', 'usage')).toBeAbsent()
    }),
  )

  it.effect('the search takes the keys as the tab opens, as DSH, Arc and VS Code Quick Open do: autofocus alone only works on a page load', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LauncherNoDeps, {})
      s.expectMount(FocusSearch({}))
      s.resolve(LoadViews, LauncherMessage.Loaded({ views })).resolve(Refine, LauncherMessage.Refined({ off: [], counts: [] }))
    }),
  )

  // Owner round 35 #5: a new tab showed only New thread and New project for 1-2 s, while `plugins.list` and every view's
  // badge count answered. The page's own list draws at once (rows of placeholders before it), the reads only refine it.
  it.effect('draws the page’s views at once, then drops a view whose plugin is off and adds the counts as the reads answer', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(LauncherNoDeps, {})).mounted(FocusSearch)
      s.keepPending(LoadViews)
      s.expect(Locator.attr('data-launcher-skeleton')).toExist()
      s.resolve(LoadViews, LauncherMessage.Loaded({ views }))
      s.expectExact(Refine.make())
      s.expect(Locator.attr('data-launcher-skeleton')).toBeAbsent()
      s.expect(Locator.attr('data-launcher-view', 'vcs-history')).toExist()
      s.resolve(Refine, LauncherMessage.Refined({ off: ['workspace'], counts: [{ kind: 'usage', count: 4, tone: 'accent' }] }))
      s.expect(Locator.attr('data-launcher-view', 'vcs-history')).toBeAbsent()
      s.expect(Locator.attr('data-launcher-count', 'usage')).toHaveText('4')
    }),
  )

  it.effect('Cmd/Ctrl-click and middle-click open a view in a background tab, Shift-click splits beside it', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(LauncherNoDeps, {})).mounted(FocusSearch)
      s.resolve(LoadViews, LauncherMessage.Loaded({ views })).resolve(Refine, LauncherMessage.Refined({ off: [], counts: [] }))
      const pointer = { button: 0, shift: false, ctrl: false, alt: false, meta: false, pointerType: 'mouse' }
      s.fire(Locator.attr('data-launcher-view', 'usage'), 'click', { ...pointer, meta: true }).emitted(
        IslandEvents.OpenPanel({ kind: 'usage', params: {}, background: true }),
      )
      s.fire(Locator.attr('data-launcher-view', 'usage'), 'click', { ...pointer, ctrl: true }).emitted(
        IslandEvents.OpenPanel({ kind: 'usage', params: {}, background: true }),
      )
      s.fire(Locator.attr('data-launcher-view', 'usage'), 'pointerdown', { ...pointer, button: 1 }).emitted(
        IslandEvents.OpenPanel({ kind: 'usage', params: {}, background: true }),
      )
      s.fire(Locator.attr('data-launcher-view', 'usage'), 'click', { ...pointer, shift: true }).emitted(
        IslandEvents.OpenPanel({ kind: 'usage', params: {}, beside: true }),
      )
    }),
  )

  it.effect('an Enter typed before the list arrives opens the first match once it does', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(LauncherNoDeps, {})).mounted(FocusSearch)
      s.keepPending(LoadViews)
      s.type(Locator.attr('data-launcher-search'), 'usage')
      s.keydown(Locator.attr('data-launcher-search'), 'Enter')
      s.resolve(LoadViews, LauncherMessage.Loaded({ views }))
      s.emitted(IslandEvents.OpenPanel({ kind: 'usage', params: {}, replace: true }))
    }),
  )

  it.effect('Enter opens the first view the search keeps; a search that keeps none says so', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(LauncherNoDeps, {})).mounted(FocusSearch)
      s.resolve(LoadViews, LauncherMessage.Loaded({ views })).resolve(Refine, LauncherMessage.Refined({ off: [], counts: [] }))
      s.type(Locator.attr('data-launcher-search'), 'zzz')
      s.expect(Locator.attr('data-launcher-empty')).toHaveText('No view matches the search')
      s.type(Locator.attr('data-launcher-search'), 'thread')
      s.keydown(Locator.attr('data-launcher-search'), 'Enter')
      s.emitted(IslandEvents.OpenPanel({ kind: 'thread', params: {}, replace: true }))
    }),
  )
})
