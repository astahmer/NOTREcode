// @vitest-environment happy-dom
import { assert, afterEach, describe, it } from '@effect/vitest'
import { Story } from '@effect/ui/testing'
import { Effect, type Scope } from 'effect'
import { bootModel } from './fixtures/shell-root.ts'
import { PageUrl } from '../src/web/url-state.ts'
import { ListUrl, LoadThreadsPage, ReadClock, ThreadListMessage, ThreadListNoDeps } from '@notrecode/threads/ui/thread-list'
import { BacklogMessage, BacklogNoDeps, boardUrl, LoadBoard, viewFromUrl } from '@notrecode/backlog/ui/board'
import { UsageDashboards } from '@notrecode/observability'
import { LoadDashboard, ReadInstance, UsageMessage, UsageNoDeps, UsageUrl, usageUrl } from '@notrecode/observability/ui/usage'
import { SettingsSectionsMessage, type SettingsSectionsModel, SettingsSectionsPart } from '../src/web/shell/settings-sections-part.ts'
import { LoadPlugins, managerUrl, PluginManagerMessage, PluginManagerNoDeps } from '@notrecode/plugin-manager/ui/manager'
import { DiscoverMessage, DiscoverNoDeps, discoverUrl, LoadCatalog, LoadSteps } from '@notrecode/plugin-manager/ui/discover'
import { LoadTraces, OpenTrace, TracesMessage, TracesNoDeps, tracesUrl } from '@notrecode/observability/ui/traces'
import { LoadTeam, TeamMessage, TeamNoDeps, teamUrl } from '@notrecode/team/ui/team'
import { LoadNotes, LoadProposals, MemoryMessage, MemoryNoDeps, memoryUrl, Search as SearchNotes } from '@notrecode/memory/ui/memory'
import { ActivityMessage, ActivityNoDeps, activityUrl, LoadActivity } from '@notrecode/activity/ui/activity'
import { LoadSkills, SkillsMessage, SkillsNoDeps, skillsUrl } from '@notrecode/skills/ui/skills'

/**
 * Golden rule 8 of "writing plugins": a shareable filter, sort or search is the URL's, so a link carries it and a reload,
 * Back and Forward land on the same view. Each surface of the web app answers the same four questions in this one table —
 * does its own control write the choice, does a fresh instance on that search draw it, does Back drop it, does Forward
 * find it again — and a surface that keeps a choice to itself fails on its own row instead of only in the browser.
 *
 * Back and Forward are the address bar naming an earlier or later entry and the surface's `popstate` handler delivering
 * it (`Subscription.make('…Url', …)` in each view): the table hands the surface exactly the message that handler sends.
 */

/** Where a link lands: the whole page, or one Settings section a surface is drawn in. */
type Placement = { readonly _tag: 'page' } | { readonly _tag: 'section'; readonly value: string }

/**
 * One surface's evidence. `chosen` is the choice as the URL carries it — the empty string is the surface's default — so
 * the runner asserts the same three states for every surface without knowing which field it reads.
 */
interface Surface {
  readonly surface: string
  /** The parameter this surface keeps its choice in. */
  readonly key: string
  /** The choice its own control makes: not the default, so only the URL can carry it. */
  readonly pick: string
  readonly placement: Placement
  /** A fresh instance on the address bar as it stands, with the reads a boot makes answered: the reload path. */
  readonly open: () => Effect.Effect<void, never, Scope.Scope>
  /** The choice through the surface's own control, as a click or a keystroke sends it. */
  readonly choose: () => Effect.Effect<void>
  /** The address bar's current state, delivered the way the surface's `popstate` handler delivers it. */
  readonly readUrl: () => Effect.Effect<void>
  /** What the surface draws from. */
  readonly chosen: () => string
}

/** The address bar's search, as `PageUrl` reads it. */
const search = () => globalThis.location.search

/** The value the address bar carries for one parameter: `''` when it names none, which is the default. */
const parameter = (name: string) => new URLSearchParams(search()).get(name) ?? ''

/** The address bar moved to an entry: what Back and Forward do before the surface hears about it. */
const goTo = (entry: string) => globalThis.history.replaceState(null, '', entry === '' ? '/' : `/${entry}`)

/** One archived trace, as `traces.get` answers it: only the id matters to the URL. */
const trace = {
  traceId: 'tr-1',
  name: 'op thread.send',
  operationId: null,
  startedAt: 0,
  durationMs: 1,
  spans: 0,
  errors: 0,
  correlationId: null,
  thread: null,
  runId: null,
  planIdentity: null,
  tree: [],
}

/** The thread list: its own choice is the filter, and its search and sort ride the same URL. */
const threadList = (): Surface => {
  let choose = () => {}
  let readUrl = () => {}
  let chosen = () => ''
  return {
    surface: 'the thread list',
    // The threads plugin's list keeps its preset in its own parameter (`PluginUrl`, `p.threads.filter`).
    key: 'p.threads.filter',
    pick: 'unread',
    placement: { _tag: 'page' },
    open: () =>
      Effect.gen(function* () {
        let list = yield* Story.make(ThreadListNoDeps, {})
        list = list.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
        list = list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
        list = list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
        choose = () => {
          list = list.send(ThreadListMessage.ChoseFilter({ filter: 'unread' }))
        }
        readUrl = () => {
          list = list.send(ThreadListMessage.UrlState(ListUrl.read()))
        }
        chosen = () => (list.model.filter === 'all' ? '' : list.model.filter)
      }),
    choose: () => Effect.sync(choose),
    readUrl: () => Effect.sync(readUrl),
    chosen: () => chosen(),
  }
}

/** The backlog plugin's board panel: which cards it draws, narrowed to the ones a person has to answer (`PluginUrl`). */
const board = (): Surface => {
  let choose = () => {}
  let readUrl = () => {}
  let chosen = () => ''
  return {
    surface: 'the board',
    key: 'p.backlog.board.group',
    pick: 'priority',
    placement: { _tag: 'page' },
    open: () =>
      Effect.gen(function* () {
        let panel = yield* Story.make(BacklogNoDeps, {})
        panel = panel.resolve(boardUrl.reading, Effect.runSync(boardUrl.read)).resolve(LoadBoard, BacklogMessage.Loaded({ columns: [], items: [] }))
        choose = () => {
          panel = panel.send(BacklogMessage.Viewed({ view: { ...panel.model.view, group: 'priority' } }))
          // The page's runtime runs the save the view issued: the same write, through the same seam.
          Effect.runSync(boardUrl.write({ group: 'priority' }))
          panel = panel.resolve(boardUrl.writing, undefined)
        }
        readUrl = () => {
          panel = panel.send(BacklogMessage.UrlViewChanged({ view: viewFromUrl(Effect.runSync(boardUrl.read)) }))
        }
        chosen = () => (panel.model.view.group === 'status' ? '' : panel.model.view.group)
      }),
    choose: () => Effect.sync(choose),
    readUrl: () => Effect.sync(readUrl),
    chosen: () => chosen(),
  }
}

/** Settings › Usage: the window its charts cover. */
const usage = (): Surface => {
  let choose = () => {}
  let readUrl = () => {}
  let chosen = () => ''
  const loaded = (key: string) =>
    UsageMessage.LoadedDashboard({
      key,
      dashboard: UsageDashboards.fold(UsageDashboards.plan({ from: 0, to: 86_400_000 }), { slots: [], latencies: [] }),
      titles: {},
      now: 0,
    })
  return {
    surface: 'Settings › Usage',
    key: 'p.usage.range',
    pick: '30d',
    placement: { _tag: 'section', value: 'plugin:usage' },
    open: () =>
      Effect.gen(function* () {
        let page = yield* Story.make(UsageNoDeps, {})
        page = page.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        page = page.resolve(LoadDashboard, loaded(page.model.dashboardKey))
        choose = () => {
          page = page.send(UsageMessage.ChoseRange({ range: '30d' }))
          Effect.runSync(usageUrl.write({ range: '30d' }, 'push'))
          page = page.resolve(usageUrl.writing, undefined)
          page = page.resolve(LoadDashboard, loaded(page.model.dashboardKey))
        }
        // The page asks again only when the address bar names a different window.
        readUrl = () => {
          const range = parameter('p.usage.range') === '30d' ? '30d' : '7d'
          const asked = range !== page.model.filters.range
          page = page.send(
            UsageMessage.UrlState({
              tab: 'overview',
              filters: { ...page.model.filters, range },
              requests: page.model.requestFilters,
              sorts: UsageUrl.sortsOf(page.model),
            }),
          )
          if (asked) page = page.resolve(LoadDashboard, loaded(page.model.dashboardKey))
        }
        chosen = () => (page.model.filters.range === '7d' ? '' : page.model.filters.range)
      }),
    choose: () => Effect.sync(choose),
    readUrl: () => Effect.sync(readUrl),
    chosen: () => chosen(),
  }
}

/** Settings' search: it narrows the list and lists the matching settings, and the section it opens is the same URL's. */
const settingsSections = (): Surface => {
  let live: SettingsSectionsModel = { query: '', modified: false, origin: 'all', focused: '', pushed: false, shown: { section: '', plugin: '' } }
  return {
    surface: 'the Settings search',
    key: 'configQ',
    pick: 'usage',
    placement: { _tag: 'section', value: 'plugin:usage' },
    open: () =>
      Effect.sync(() => {
        // A reload: Settings reads `configQ` when it mounts (`init` in `shell/settings-sections-part.ts`).
        live = SettingsSectionsPart.init()
      }),
    choose: () =>
      Effect.sync(() => {
        const next = SettingsSectionsPart.update(live, SettingsSectionsMessage.Filtered({ value: 'usage' }))
        // The part writes the filter through its own Command, as the root runs it.
        for (const command of next.commands) if (command._tag === 'Effect') Effect.runSync(command.effect)
        live = next.model
      }),
    readUrl: () =>
      Effect.sync(() => {
        const url = PageUrl.read()
        live = SettingsSectionsPart.update(
          live,
          SettingsSectionsMessage.UrlState({ query: url.configQ, modified: url.configOnly, origin: url.settingsIn }),
        ).model
      }),
    chosen: () => live.query,
  }
}

/** Settings › Plugins: its search over the installed plugins. */
const plugins = (): Surface => {
  let choose = () => {}
  let readUrl = () => {}
  let chosen = () => ''
  return {
    surface: 'Settings › Plugins',
    // The section keeps its search in its own URL state (`PanelUrl`, `p.plugin-manager.q`: a Settings section is one per page).
    key: 'p.plugin-manager.q',
    pick: 'git',
    placement: { _tag: 'section', value: 'plugin:plugins' },
    open: () =>
      Effect.gen(function* () {
        let panel = yield* Story.make(PluginManagerNoDeps, {})
        panel = panel.resolve(managerUrl.reading, Effect.runSync(managerUrl.read)).resolve(LoadPlugins, PluginManagerMessage.Loaded({ plugins: [] }))
        choose = () => {
          panel = panel.send(PluginManagerMessage.Typed({ value: 'git' }))
          Effect.runSync(managerUrl.write({ q: 'git' }))
          panel = panel.resolve(managerUrl.writing, undefined)
        }
        readUrl = () => {
          panel = panel.send(PluginManagerMessage.OpenedByUrl(Effect.runSync(managerUrl.read)))
        }
        chosen = () => panel.model.query
      }),
    choose: () => Effect.sync(choose),
    readUrl: () => Effect.sync(readUrl),
    chosen: () => chosen(),
  }
}

/** The plugin manager's Discover panel: the plugin page it has open, in its own URL state (`p.discover.plugin`). */
const discover = (): Surface => {
  let choose = () => {}
  let readUrl = () => {}
  let chosen = () => ''
  return {
    surface: 'Discover',
    key: 'p.discover.plugin',
    pick: 'goals',
    placement: { _tag: 'page' },
    open: () =>
      Effect.gen(function* () {
        let panel = yield* Story.make(DiscoverNoDeps, {})
        panel = panel
          .resolve(discoverUrl.reading, Effect.runSync(discoverUrl.read))
          .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: [] }))
          .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        choose = () => {
          panel = panel.send(DiscoverMessage.Selected({ id: 'goals' }))
          Effect.runSync(discoverUrl.write({ plugin: 'goals' }, 'push'))
          panel = panel.resolve(discoverUrl.writing, undefined)
        }
        readUrl = () => {
          panel = panel.send(DiscoverMessage.ReadUrl(Effect.runSync(discoverUrl.read)))
        }
        chosen = () => panel.model.selected ?? ''
      }),
    choose: () => Effect.sync(choose),
    readUrl: () => Effect.sync(readUrl),
    chosen: () => chosen(),
  }
}

/** Settings › Traces: the trace whose waterfall is open. */
const traces = (): Surface => {
  let choose = () => {}
  let readUrl = () => {}
  let chosen = () => ''
  return {
    surface: 'Settings › Traces',
    key: 'p.tracing.trace',
    pick: 'tr-1',
    placement: { _tag: 'section', value: 'plugin:traces' },
    open: () =>
      Effect.gen(function* () {
        let panel = yield* Story.make(TracesNoDeps, {})
        panel = panel.resolve(tracesUrl.reading, Effect.runSync(tracesUrl.read)).resolve(LoadTraces, TracesMessage.Loaded({ traces: [] }))
        if (parameter('p.tracing.trace') !== '') panel = panel.resolve(OpenTrace, TracesMessage.ReceivedTrace({ trace }))
        choose = () => {
          panel = panel.send(TracesMessage.Opened({ traceId: 'tr-1' }))
          Effect.runSync(tracesUrl.write({ trace: 'tr-1' }, 'push'))
          panel = panel.resolve(tracesUrl.writing, undefined).resolve(OpenTrace, TracesMessage.ReceivedTrace({ trace }))
        }
        readUrl = () => {
          panel = panel.send(TracesMessage.OpenedByUrl(Effect.runSync(tracesUrl.read)))
          if (parameter('p.tracing.trace') !== '') panel = panel.resolve(OpenTrace, TracesMessage.ReceivedTrace({ trace }))
        }
        chosen = () => panel.model.selected?.traceId ?? ''
      }),
    choose: () => Effect.sync(choose),
    readUrl: () => Effect.sync(readUrl),
    chosen: () => chosen(),
  }
}

/** Settings › Team: whose rows it shows. */
const team = (): Surface => {
  let choose = () => {}
  let readUrl = () => {}
  let chosen = () => ''
  return {
    surface: 'Team',
    // The team panel keeps its owner filter in its own URL state (`PanelUrl`, `p.team.owner` outside a panel), not the page's.
    key: 'p.team.owner',
    pick: 'agent:reviewer',
    placement: { _tag: 'page' },
    open: () =>
      Effect.gen(function* () {
        let panel = yield* Story.make(TeamNoDeps, {})
        panel = panel.resolve(teamUrl.reading, Effect.runSync(teamUrl.read)).resolve(LoadTeam, TeamMessage.Loaded({ teams: [], rows: [], problems: [] }))
        choose = () => {
          panel = panel.send(TeamMessage.ClickedFilter({ owner: 'agent:reviewer' }))
          Effect.runSync(teamUrl.write({ owner: 'agent:reviewer' }))
          panel = panel.resolve(teamUrl.writing, undefined)
        }
        readUrl = () => {
          panel = panel.send(TeamMessage.FilteredByUrl(Effect.runSync(teamUrl.read)))
        }
        chosen = () => panel.model.filter
      }),
    choose: () => Effect.sync(choose),
    readUrl: () => Effect.sync(readUrl),
    chosen: () => chosen(),
  }
}

/** The Memory panel: the search over the notes. */
const memory = (): Surface => {
  let choose = () => {}
  let readUrl = () => {}
  let chosen = () => ''
  return {
    surface: 'the Memory panel',
    key: 'p.memory.q',
    pick: 'release notes',
    placement: { _tag: 'page' },
    open: () =>
      Effect.gen(function* () {
        let panel = yield* Story.make(MemoryNoDeps, {})
        panel = panel
          .resolve(memoryUrl.reading, Effect.runSync(memoryUrl.read))
          .resolve(LoadNotes, MemoryMessage.Loaded({ notes: [] }))
          .resolve(LoadProposals, MemoryMessage.LoadedProposals({ proposals: [] }))
        if (parameter('p.memory.q') !== '') panel = panel.resolve(SearchNotes, MemoryMessage.Searched({ query: parameter('p.memory.q').trim(), hits: [] }))
        // Typing is debounced: the address bar takes the search now, and `Search` asks once the person stops.
        choose = () => {
          panel = panel.send(MemoryMessage.TypedQuery({ value: 'release notes' }))
          Effect.runSync(memoryUrl.write({ q: 'release notes', view: 'notes' }))
          panel = panel.resolve(memoryUrl.writing, undefined)
        }
        readUrl = () => {
          panel = panel.send(MemoryMessage.ReadUrl({ q: parameter('p.memory.q'), view: 'notes' }))
          if (parameter('p.memory.q') !== '') panel = panel.resolve(SearchNotes, MemoryMessage.Searched({ query: parameter('p.memory.q').trim(), hits: [] }))
        }
        chosen = () => panel.model.query
      }),
    choose: () => Effect.sync(choose),
    readUrl: () => Effect.sync(readUrl),
    chosen: () => chosen(),
  }
}

/** The Skills panel: the search over the installed and project skills. */
const skills = (): Surface => {
  let choose = () => {}
  let readUrl = () => {}
  let chosen = () => ''
  /** One installed skill: the search only narrows the list, so one row is enough to tell the two apart. */
  const row = {
    name: 'alpha-writer',
    description: 'How to write the alpha notes.',
    origin: 'installed' as const,
    path: '/home/me/.notrecode/skills/alpha-writer',
    files: ['SKILL.md'],
    pack: null,
  }
  return {
    surface: 'the Skills panel',
    key: 'p.skills.q',
    pick: 'alpha',
    placement: { _tag: 'page' },
    open: () =>
      Effect.gen(function* () {
        let panel = yield* Story.make(SkillsNoDeps, {})
        panel = panel.resolve(LoadSkills, SkillsMessage.Loaded({ skills: [row] })).resolve(skillsUrl.reading, Effect.runSync(skillsUrl.read))
        choose = () => {
          panel = panel.send(SkillsMessage.TypedSearch({ value: 'alpha' }))
          Effect.runSync(skillsUrl.write({ q: 'alpha' }))
          panel = panel.resolve(skillsUrl.writing, undefined)
        }
        readUrl = () => {
          const url = Effect.runSync(skillsUrl.read)
          panel = panel.send(SkillsMessage.OpenedByUrl({ query: url.q, name: url.skill }))
        }
        chosen = () => panel.model.query
      }),
    choose: () => Effect.sync(choose),
    readUrl: () => Effect.sync(readUrl),
    chosen: () => chosen(),
  }
}

/** Settings › Activity: the window its chips name. */
const activity = (): Surface => {
  let choose = () => {}
  let readUrl = () => {}
  let chosen = () => ''
  return {
    surface: 'Activity',
    key: 'p.activity.since',
    pick: '2h',
    placement: { _tag: 'page' },
    open: () =>
      Effect.gen(function* () {
        let panel = yield* Story.make(ActivityNoDeps, {})
        panel = panel
          .resolve(activityUrl.reading, Effect.runSync(activityUrl.read))
          .resolve(LoadActivity, ActivityMessage.Loaded({ entries: [], kinds: [], now: 0 }))
        choose = () => {
          panel = panel.send(ActivityMessage.ClickedSince({ since: '2h' }))
          Effect.runSync(activityUrl.write({ since: '2h' }))
          panel = panel.resolve(activityUrl.writing, undefined).resolve(LoadActivity, ActivityMessage.Loaded({ entries: [], kinds: [], now: 0 }))
        }
        readUrl = () => {
          panel = panel.send(ActivityMessage.FilteredByUrl(Effect.runSync(activityUrl.read)))
          panel = panel.resolve(LoadActivity, ActivityMessage.Loaded({ entries: [], kinds: [], now: 0 }))
        }
        chosen = () => panel.model.since
      }),
    choose: () => Effect.sync(choose),
    readUrl: () => Effect.sync(readUrl),
    chosen: () => chosen(),
  }
}

/** One case per surface of the web app: its own control, its reload, and Back and Forward over the searches it writes. */
const surfaces: ReadonlyArray<() => Surface> = [threadList, board, usage, settingsSections, plugins, discover, traces, team, memory, skills, activity]

/** Whether a link naming this surface lands on it: the shell's boot state, as a reload of that link reads it. */
const lands = (placement: Placement): boolean => {
  const link = placement._tag === 'section' ? `?settings=${encodeURIComponent(placement.value)}` : ''
  // A reload: the browser is at that URL, and the shell and the child it places read it there.
  goTo(link)
  const booted = bootModel(link.slice(1))
  if (placement._tag === 'section') return booted.settingsTab === placement.value
  return booted.settingsTab === 'general'
}

afterEach(() => {
  globalThis.history.replaceState(null, '', '/')
})

describe('a surface keeps its view state in the URL', () => {
  for (const surfaceOf of surfaces) {
    const surface = surfaceOf()
    it.effect(`${surface.surface}: its control writes the URL, a reload draws it, Back drops it and Forward finds it`, () =>
      Effect.gen(function* () {
        assert.isTrue(lands(surface.placement), `a link lands on ${surface.surface}`)

        // The page a person lands on: the surface's default choice, and the address bar says nothing about it.
        goTo('')
        yield* surface.open()
        assert.strictEqual(surface.chosen(), '', `${surface.surface} starts on its default`)

        // Its own control sets the choice, and the address bar carries it.
        yield* surface.choose()
        assert.strictEqual(parameter(surface.key), surface.pick, `${surface.surface} writes \`${surface.key}\``)
        const picked = search()

        // A reload: a fresh instance on that same search draws the same choice, not the default.
        yield* surface.open()
        assert.strictEqual(surface.chosen(), surface.pick, `${surface.surface} boots on the search it wrote`)

        // Back: the address bar names the entry before, and the surface follows it without another click.
        goTo('')
        yield* surface.readUrl()
        assert.strictEqual(surface.chosen(), '', `${surface.surface} follows Back`)

        // Forward: the choice's entry again, and the same view.
        goTo(picked)
        yield* surface.readUrl()
        assert.strictEqual(surface.chosen(), surface.pick, `${surface.surface} follows Forward`)
      }),
    )
  }
})
