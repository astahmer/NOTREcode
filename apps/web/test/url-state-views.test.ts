// @vitest-environment happy-dom
import { assert, afterEach, describe, it, vi } from '@effect/vitest'
import type { Command, Component } from '@effect/ui'
import { SettingsSectionsMessage, SettingsSectionsPart } from '../src/web/shell/settings-sections-part.ts'
import { bootModel } from './fixtures/shell-root.ts'
import { Story } from '@effect/ui/testing'
import { Effect } from 'effect'
import { LoadThreadsPage, ReadClock, SearchThreads, ThreadListMessage, ThreadListNoDeps } from '@notrecode/threads/ui/thread-list'
import { UsageDashboards } from '@notrecode/observability'
import { LoadDashboard, ReadInstance, UsageMessage, UsageNoDeps, UsageUrl, usageUrl } from '@notrecode/observability/ui/usage'
import { LoadPluginDetail, LoadPlugins, managerUrl, PluginManagerMessage, PluginManagerNoDeps } from '@notrecode/plugin-manager/ui/manager'
import { PageUrl } from '../src/web/url-state.ts'
import { LoadTraces, OpenTrace, TracesMessage, TracesNoDeps, tracesUrl } from '@notrecode/observability/ui/traces'
import { LoadTeam, TeamMessage, TeamNoDeps, teamUrl } from '@notrecode/team/ui/team'
import { ActivityMessage, ActivityNoDeps, activityUrl, LoadActivity } from '@notrecode/activity/ui/activity'

/**
 * Every view that owns a shareable choice writes it to the address bar, through `PageUrl`: this drives each view's own
 * update with the message its control sends and reads the URL back, so a view that keeps the choice to itself (model
 * only, URL unchanged) fails here instead of breaking shareable links, reload and Back/Forward in the browser.
 */

/** The page's search, as the address bar holds it after the view answered. */
const search = () => globalThis.location.search

/** Runs the Commands a shell part returned, as the root does: the URL writes are theirs. */
const ran = <M, Step extends { readonly commands: ReadonlyArray<Command.Command<M | Component.Noop>> }>(step: Step): Step => {
  for (const command of step.commands) if (command._tag === 'Effect') Effect.runSync(command.effect)
  return step
}

afterEach(() => {
  vi.useRealTimers()
  globalThis.history.replaceState(null, '', '/')
})

describe('a view writes the choice it owns to the URL', () => {
  it.effect('the thread list sort and filter', () =>
    Effect.gen(function* () {
      const list = yield* Story.make(ThreadListNoDeps, {})
      list.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      list.send(ThreadListMessage.ChoseSort({ sort: 'title' }))
      assert.include(search(), 'p.threads.sort=title')
      list.send(ThreadListMessage.ChoseFilter({ filter: 'unread' }))
      assert.include(search(), 'p.threads.filter=unread')
      list.send(ThreadListMessage.ChoseSort({ sort: 'recent' }))
      assert.isFalse(search().includes('p.threads.sort='))
    }),
  )

  it.effect('the thread list search, once typing stops', () =>
    Effect.gen(function* () {
      const list = yield* Story.make(ThreadListNoDeps, {})
      list.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      vi.useFakeTimers()
      list.send(ThreadListMessage.TypedQuery({ value: 'release notes' }))
      assert.isFalse(search().includes('p.threads.q='))
      vi.advanceTimersByTime(400)
      assert.include(search(), 'p.threads.q=release+notes')
      list.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [] }))
      list.send(ThreadListMessage.ClearedQuery())
      assert.isFalse(search().includes('p.threads.q='))
    }),
  )

  it.effect('the usage page, and Back moving its window and group', () =>
    Effect.gen(function* () {
      const page = yield* Story.make(UsageNoDeps, {})
      const loaded = (key: string) =>
        UsageMessage.LoadedDashboard({
          key,
          dashboard: UsageDashboards.fold(UsageDashboards.plan({ from: 0, to: 86_400_000 }), { slots: [], latencies: [] }),
          titles: {},
          now: 0,
        })
      page.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, usageUrl.defaults)
      page.resolve(LoadDashboard, loaded(page.model.dashboardKey))
      page.send(UsageMessage.ChoseRange({ range: '30d' }))
      page.expectHas(
        UsageUrl.save({ tab: 'overview', filters: page.model.filters, requests: page.model.requestFilters, sorts: UsageUrl.sortsOf(page.model), mode: 'push' }),
      )
      Effect.runSync(usageUrl.write({ range: '30d' }, 'push'))
      page.resolve(usageUrl.writing, undefined)
      page.resolve(LoadDashboard, loaded(page.model.dashboardKey))
      assert.include(search(), 'p.usage.range=30d')
      page.send(UsageMessage.ChoseGroup({ group: 'account' }))
      page.expectHas(
        UsageUrl.save({ tab: 'overview', filters: page.model.filters, requests: page.model.requestFilters, sorts: UsageUrl.sortsOf(page.model), mode: 'push' }),
      )
      Effect.runSync(usageUrl.write({ group: 'account' }, 'push'))
      page.resolve(usageUrl.writing, undefined)
      page.resolve(LoadDashboard, loaded(page.model.dashboardKey))
      assert.include(search(), 'p.usage.group=account')

      // Back: the address bar names the last window again, and the page follows it without another choice.
      globalThis.history.replaceState(null, '', '/?p.usage.range=30d')
      page.send(
        UsageMessage.UrlState({
          tab: 'overview',
          filters: { ...page.model.filters, group: 'model' },
          requests: page.model.requestFilters,
          sorts: UsageUrl.sortsOf(page.model),
        }),
      )
      assert.strictEqual(page.model.filters.group, 'model')
      assert.strictEqual(page.model.filters.range, '30d')
      page.resolve(LoadDashboard, loaded(page.model.dashboardKey))
    }),
  )

  it.effect('the plugin search and the plugin sheet Settings › Plugins has open', () =>
    Effect.gen(function* () {
      const manager = yield* Story.make(PluginManagerNoDeps, {})
      manager.resolve(managerUrl.reading, managerUrl.defaults).resolve(LoadPlugins, PluginManagerMessage.Loaded({ plugins: [] }))
      manager.send(PluginManagerMessage.Typed({ value: 'git' })).expectHas(managerUrl.save({ q: 'git' }))
      Effect.runSync(managerUrl.write({ q: 'git' }))
      manager.resolve(managerUrl.writing, undefined)
      assert.include(search(), 'p.plugin-manager.q=git')
      manager
        .send(PluginManagerMessage.Opened({ id: 'goals' }))
        .expectHas(managerUrl.save({ plugin: 'goals' }, 'push'))
        .expectHas(LoadPluginDetail.make({ id: 'goals' }))
      Effect.runSync(managerUrl.write({ plugin: 'goals' }, 'push'))
      manager.resolve(managerUrl.writing, undefined).resolve(LoadPluginDetail, PluginManagerMessage.Failed({ message: 'Disconnected: retry' }))
      assert.include(search(), 'p.plugin-manager.plugin=goals')

      // Back: the address bar names the closed sheet again, and the search it kept is still there.
      globalThis.history.replaceState(null, '', '/?p.plugin-manager.q=git')
      manager.send(PluginManagerMessage.OpenedByUrl(Effect.runSync(managerUrl.read)))
      assert.strictEqual(manager.model.selected, '')
      assert.strictEqual(manager.model.query, 'git')

      // A reload boots on the search and the sheet the URL names.
      globalThis.history.replaceState(null, '', '/?p.plugin-manager.q=git&p.plugin-manager.plugin=goals')
      const reloaded = yield* Story.make(PluginManagerNoDeps, {})
      reloaded
        .resolve(managerUrl.reading, Effect.runSync(managerUrl.read))
        .resolve(LoadPlugins, PluginManagerMessage.Loaded({ plugins: [] }))
        .resolve(LoadPluginDetail, PluginManagerMessage.Failed({ message: 'Disconnected: retry' }))
      assert.strictEqual(reloaded.model.query, 'git')
      assert.strictEqual(reloaded.model.selected, 'goals')
    }),
  )

  it.effect('the trace Settings › Traces has open, and Back closing it', () =>
    Effect.gen(function* () {
      const traces = yield* Story.make(TracesNoDeps, {})
      traces.resolve(tracesUrl.reading, tracesUrl.defaults).resolve(LoadTraces, TracesMessage.Loaded({ traces: [] }))
      traces.send(TracesMessage.Opened({ traceId: 'tr-1' })).expectHas(tracesUrl.save({ trace: 'tr-1' }, 'push'))
      Effect.runSync(tracesUrl.write({ trace: 'tr-1' }, 'push'))
      traces.resolve(tracesUrl.writing, undefined).expectExact(OpenTrace.make({ traceId: 'tr-1' }))
      traces.resolve(OpenTrace, TracesMessage.Failed({ message: 'Disconnected: retry' }))
      assert.include(search(), 'p.tracing.trace=tr-1')

      // Back: the address bar names the list again, and the panel follows it without another click.
      globalThis.history.replaceState(null, '', '/')
      traces.send(TracesMessage.OpenedByUrl(Effect.runSync(tracesUrl.read)))
      assert.isNull(traces.model.selected)

      // A reload boots on the URL it names: the waterfall loads with the list.
      globalThis.history.replaceState(null, '', '/?p.tracing.trace=tr-1')
      const reloaded = yield* Story.make(TracesNoDeps, {})
      reloaded
        .resolve(tracesUrl.reading, Effect.runSync(tracesUrl.read))
        .resolve(LoadTraces, TracesMessage.Loaded({ traces: [] }))
        .expectExact(OpenTrace.make({ traceId: 'tr-1' }))
        .resolve(OpenTrace, TracesMessage.Failed({ message: 'Disconnected: retry' }))
      assert.isFalse(reloaded.model.busy)
    }),
  )

  it.effect('the trace list’s two filters are the URL’s, and a status it cannot decode is every trace', () =>
    Effect.gen(function* () {
      // The tracing plugin owns both parameters (`p.tracing.*`), so the page keeps no copy of them.
      assert.deepStrictEqual(PageUrl.decode('?p.tracing.status=error&p.tracing.op=thread.send'), PageUrl.initial)
      // A value this build does not know is the default: a link opens the list rather than failing on it.
      globalThis.history.replaceState(null, '', '/?p.tracing.status=bogus')
      const widened = yield* Story.make(TracesNoDeps, {})
      widened.resolve(tracesUrl.reading, Effect.runSync(tracesUrl.read)).resolve(LoadTraces, TracesMessage.Loaded({ traces: [] }))
      assert.strictEqual(widened.model.status, 'all')

      // And the list boots on what the link names, without asking the person again.
      globalThis.history.replaceState(null, '', '/?p.tracing.status=error&p.tracing.op=thread.send')
      const narrowed = yield* Story.make(TracesNoDeps, {})
      narrowed.resolve(tracesUrl.reading, Effect.runSync(tracesUrl.read)).resolve(LoadTraces, TracesMessage.Loaded({ traces: [] }))
      assert.strictEqual(narrowed.model.status, 'error')
      assert.strictEqual(narrowed.model.operation, 'thread.send')
    }),
  )

  it.effect('the teammate whose rows Settings › Team shows, and Back widening them again', () =>
    Effect.gen(function* () {
      const feed = yield* Story.make(TeamNoDeps, {})
      feed.resolve(teamUrl.reading, teamUrl.defaults).resolve(LoadTeam, TeamMessage.Loaded({ teams: [], rows: [], problems: [] }))
      feed.send(TeamMessage.ClickedFilter({ owner: 'agent:reviewer' })).expectHas(teamUrl.save({ owner: 'agent:reviewer' }))
      Effect.runSync(teamUrl.write({ owner: 'agent:reviewer' }))
      feed.resolve(teamUrl.writing, undefined)
      // The island owns the parameters it keeps (`PanelUrl`, `p.team.owner` outside a panel), so they are not the
      // page's own, and each panel of the kind writes its own (`p.team.<panel>.owner`).
      assert.include(search(), 'p.team.owner=agent%3Areviewer')
      assert.isFalse(search().includes('teamOwner'), 'the page keeps no page-global owner filter')
      assert.strictEqual(feed.model.filter, 'agent:reviewer')

      // Back: every teammate's rows again.
      globalThis.history.replaceState(null, '', '/')
      feed.send(TeamMessage.FilteredByUrl(Effect.runSync(teamUrl.read)))
      assert.strictEqual(feed.model.filter, '')

      // A reload boots on the owner the URL names.
      globalThis.history.replaceState(null, '', '/?p.team.owner=agent%3Areviewer')
      const reloaded = yield* Story.make(TeamNoDeps, {})
      reloaded.resolve(teamUrl.reading, Effect.runSync(teamUrl.read)).resolve(LoadTeam, TeamMessage.Loaded({ teams: [], rows: [], problems: [] }))
      assert.strictEqual(reloaded.model.filter, 'agent:reviewer')
    }),
  )

  it.effect('the team Settings › Team shows, and Back closing it again', () =>
    Effect.gen(function* () {
      const other = 'notre://zowner/team/t2'
      const feed = yield* Story.make(TeamNoDeps, {})
      feed
        .resolve(teamUrl.reading, teamUrl.defaults)
        .resolve(LoadTeam, TeamMessage.Loaded({ teams: [], rows: [], problems: [] }))
        .send(TeamMessage.ClickedTeam({ team: other }))
        .expectHas(teamUrl.save({ picked: other, owner: '' }))
      Effect.runSync(teamUrl.write({ picked: other, owner: '' }))
      feed.resolve(teamUrl.writing, undefined)
      assert.include(search(), `p.team.picked=${encodeURIComponent(other)}`)
      assert.strictEqual(new URLSearchParams(search()).get('team'), null, 'the page keeps no page-global team')
      assert.strictEqual(feed.model.selected, other)

      // Back: the address bar names no team again.
      globalThis.history.replaceState(null, '', '/')
      feed.send(TeamMessage.FilteredByUrl(Effect.runSync(teamUrl.read)))
      assert.strictEqual(feed.model.selected, '')

      // A reload boots on the team the URL names.
      globalThis.history.replaceState(null, '', `/?p.team.picked=${encodeURIComponent(other)}`)
      const reloaded = yield* Story.make(TeamNoDeps, {})
      reloaded.resolve(teamUrl.reading, Effect.runSync(teamUrl.read)).resolve(LoadTeam, TeamMessage.Loaded({ teams: [], rows: [], problems: [] }))
      assert.strictEqual(reloaded.model.selected, other)
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('the activity chips and the open entry, and Back restoring the ones before', () =>
    Effect.gen(function* () {
      const panel = yield* Story.make(ActivityNoDeps, {})
      /** The save the view issued, run as the page's runtime runs it, then settled. */
      const written = (values: Partial<typeof activityUrl.defaults>) => {
        panel.expectHas(activityUrl.save(values))
        Effect.runSync(activityUrl.write(values))
        panel.resolve(activityUrl.writing, undefined)
      }
      panel.resolve(activityUrl.reading, activityUrl.defaults).resolve(LoadActivity, ActivityMessage.Loaded({ entries: [], kinds: [], now: 0 }))
      panel.send(ActivityMessage.ClickedSince({ since: '2h' }))
      written({ since: '2h' })
      panel.expectExact(LoadActivity.make({ since: '2h', level: '', kinds: [] }))
      panel.resolve(LoadActivity, ActivityMessage.Loaded({ entries: [], kinds: [], now: 0 }))
      assert.include(search(), 'p.activity.since=2h')
      panel.send(ActivityMessage.ClickedLevel({ level: 'error' }))
      written({ level: 'error' })
      panel.expectExact(LoadActivity.make({ since: '2h', level: 'error', kinds: [] }))
      panel.resolve(LoadActivity, ActivityMessage.Loaded({ entries: [], kinds: [], now: 0 }))
      panel.send(ActivityMessage.ToggledKind({ kind: 'run' }))
      written({ kinds: ['run'] })
      panel.expectExact(LoadActivity.make({ since: '2h', level: 'error', kinds: ['run'] }))
      panel.resolve(LoadActivity, ActivityMessage.Loaded({ entries: [], kinds: [], now: 0 }))
      assert.include(search(), 'p.activity.kinds=run')
      panel.send(ActivityMessage.ClickedEntry({ id: 'run:r1' }))
      written({ entry: 'run:r1' })
      assert.include(search(), 'p.activity.entry=run%3Ar1')

      // Back: the address bar names the window and level before the kind chip, and the panel is those again.
      globalThis.history.replaceState(null, '', '/?p.activity.since=2h&p.activity.level=error')
      panel
        .send(ActivityMessage.FilteredByUrl({ since: '2h', level: 'error', kinds: [], entry: '' }))
        .expectExact(LoadActivity.make({ since: '2h', level: 'error', kinds: [] }))
      panel.resolve(LoadActivity, ActivityMessage.Loaded({ entries: [], kinds: [], now: 0 }))
      assert.deepStrictEqual(panel.model.kindsFilter, [])
      assert.strictEqual(panel.model.expanded, '')

      // A reload boots on the URL it names: the window, the level, the kind set and the open entry.
      globalThis.history.replaceState(null, '', '/?p.activity.since=7d&p.activity.level=warn&p.activity.kinds=run%2Chealth&p.activity.entry=run%3Ar1')
      const reloaded = yield* Story.make(ActivityNoDeps, {})
      reloaded.resolve(activityUrl.reading, Effect.runSync(activityUrl.read)).resolve(LoadActivity, ActivityMessage.Loaded({ entries: [], kinds: [], now: 0 }))
      assert.strictEqual(reloaded.model.since, '7d')
      assert.strictEqual(reloaded.model.level, 'warn')
      assert.deepStrictEqual(reloaded.model.kindsFilter, ['run', 'health'])
      assert.strictEqual(reloaded.model.expanded, 'run:r1')
    }),
  )

  it('the Settings search, Modified and origin, the section a pick opens, and the same filters from the address bar', () => {
    const open = SettingsSectionsPart.init()
    const filtered = ran(SettingsSectionsPart.update(open, SettingsSectionsMessage.Filtered({ value: 'usage' })))
    assert.strictEqual(filtered.model.query, 'usage')
    assert.include(search(), 'configQ=usage')
    const modified = ran(SettingsSectionsPart.update(filtered.model, SettingsSectionsMessage.ToggledModified()))
    assert.include(search(), 'configOnly=1')
    const plugins = ran(SettingsSectionsPart.update(modified.model, SettingsSectionsMessage.ChoseOrigin({ origin: 'plugins' })))
    assert.include(search(), 'settingsIn=plugins')
    // A pick from the narrowed list stays inside those results: the search and Modified stay, and so does the origin.
    const picked = ran(SettingsSectionsPart.update(plugins.model, SettingsSectionsMessage.Opened({ value: 'usage', push: false })))
    assert.strictEqual(picked.selected, 'usage')
    assert.strictEqual(picked.model.query, 'usage')
    assert.isTrue(picked.model.modified)
    assert.include(search(), 'configQ=usage')
    assert.include(search(), 'configOnly=1')
    assert.include(search(), 'settingsIn=plugins')
    // Back: the address bar names the search again, and Settings is that search again.
    globalThis.history.replaceState(null, '', '/?configQ=usage&configOnly=1')
    const restored = ran(SettingsSectionsPart.update(picked.model, SettingsSectionsMessage.UrlState({ query: 'usage', modified: true, origin: 'all' })))
    assert.deepInclude(restored.model, { query: 'usage', modified: true, origin: 'all' })
    // A reload boots on the URL it names.
    assert.deepInclude(SettingsSectionsPart.init(), { query: 'usage', modified: true, origin: 'all' })
  })

  it('the Settings section a link names, restored when the page boots on that URL', () => {
    assert.strictEqual(bootModel('settings=usage').settingsTab, 'usage')
    assert.strictEqual(bootModel('settings=island%3Ahealth').settingsTab, 'island:health')
    assert.strictEqual(bootModel().settingsTab, 'general', 'no parameter, the default section')
  })
})
