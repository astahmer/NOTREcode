// @vitest-environment happy-dom
import { IslandEvents } from '@notrecode/web-plugin'
import type { Thread } from '../src/contracts.ts'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Subscription } from '@effect/ui'
import { afterEach, assert, describe, it } from '@effect/vitest'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { scopedProjectAttribute, layoutProjectsAttribute } from '@notrecode/web-plugin/page-focus'
import { Effect } from 'effect'
import { LoadThreadsPage, ReadClock, RowPrefetch, ThreadListMessage, ThreadListNoDeps } from '../src/ui/thread-list.ts'

/**
 * The thread list follows the page's project scope (views-and-projects VP7, VP12): with no `data-scoped-project` it
 * keeps its View menu's Project choice, exactly as before; with one that choice hides and it lists the scoped project's threads,
 * and All (`''`) groups every project's threads by project with each row's project colour dot.
 */

const root = () => document.documentElement

afterEach(() => {
  root().removeAttribute(scopedProjectAttribute)
  root().removeAttribute(layoutProjectsAttribute)
})

const thread = (id: string, project: string | null): Thread => ({
  id,
  title: id,
  project,
  createdBy: { id: 'web-dev', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

/** The facts of a thread of its own that a turn works on. */
const working = (id: string) => ({
  thread: id,
  unread: false,
  state: 'working' as const,
  activity: 'Baking',
  notified: 0,
  jobs: 0,
  backgroundJobs: 0,
  waitReason: '',
  subagents: 0,
  pinned: false,
  done: false,
  snoozedUntil: null,
  settled: false,
  parent: null,
  empty: false,
  host: '',
  waitingOn: '',
  inLine: false,
  wake: null,
  resumesAt: null,
  startedAt: 1,
  endedAt: null,
  model: '',
  account: '',
})

/** The View menu's Project submenu, the list's own project picker. */
const picker = Locator.inside(Locator.attr('id', 'thread-filters-menu'), Locator.attr('data-list-option', 'view:project'))

type ListScene = Effect.Success<ReturnType<typeof scene>>

/** A pick in the View menu's Project submenu, as the kit's Menu reports it. */
const choose = (s: ListScene, project: string) => s.childEmit(Menu, 'list-filters', MenuEvents.Picked({ value: `project:${project}` }))

/** The View menu's Project submenu opened, so its rows are drawn. */
const openProjects = (s: ListScene) => s.childEmit(Menu, 'view-menu-project', MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null }))

/** A list mounted with `scope` on the page (`undefined`: no attribute), its first page answered. */
const scene = (scope: string | undefined, threads: ReadonlyArray<Thread> = [], view?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (scope === undefined) root().removeAttribute(scopedProjectAttribute)
    else root().setAttribute(scopedProjectAttribute, scope)
    if (view === undefined) root().removeAttribute(layoutProjectsAttribute)
    else root().setAttribute(layoutProjectsAttribute, JSON.stringify(view))
    const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
    s.expectHas(
      LoadThreadsPage.make(
        scope !== undefined && scope !== ''
          ? { append: false, project: scope, rootsPerProject: true }
          : view === undefined
            ? scope === ''
              ? { append: false, rootsPerProject: true }
              : { append: false }
            : { append: false, projects: view, rootsPerProject: true },
      ),
    )
    s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: {} }))

    return s
  })

describe('the thread list and the page’s project scope', () => {
  it.effect('scope off: its own project picker, and a pick reads that project as before', () =>
    Effect.gen(function* () {
      const s = yield* scene(undefined)
      s.expect(picker).toExist()
      choose(s, '/home/me/app')
      s.expectHas(LoadThreadsPage.make({ append: false, project: '/home/me/app', rootsPerProject: true }))
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('scope on a project: the picker hides and the list reads that project’s threads, following each change', () =>
    Effect.gen(function* () {
      const s = yield* scene('/home/me/app')
      s.expect(picker).toBeAbsent()
      s.expect(Locator.attr('data-add-project')).toBeAbsent()

      s.subscription('scoped-project', ThreadListMessage.ScopedProject({ project: '/home/me/lib' }))
      s.expectHas(LoadThreadsPage.make({ append: false, project: '/home/me/lib', rootsPerProject: true }))
      assert.strictEqual(
        new URLSearchParams(globalThis.location.search).get('p.threads.project'),
        null,
        'the scope is the page’s, never written to the list’s own URL state',
      )
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))

      // Scope off again: the picker is back, on the list's own choice.
      s.subscription('scoped-project', ThreadListMessage.ScopedProject({ project: null }))
      s.expectHas(LoadThreadsPage.make({ append: false }))
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(picker).toExist()
    }),
  )

  it.effect('scope on All (VP12): every project’s threads, grouped by project, each row with its project’s colour dot', () =>
    Effect.gen(function* () {
      const s = yield* scene('', [thread('a', '/home/me/app'), thread('b', '/home/me/lib'), thread('c', null)])
      s.subscription(Subscription.keyOf('facts', ['a,b,c', 0]), ThreadListMessage.LoadedFacts({ facts: [] }))
      s.expect(picker).toBeAbsent()
      // Grouped by project: one header per project, the rows with no project under their own.
      s.expect(Locator.attr('data-project', '/home/me/app')).toExist()
      s.expect(Locator.attr('data-project', '/home/me/lib')).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-part', 'row-project-dot'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'b'), Locator.attr('data-part', 'row-project-dot'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'c'), Locator.attr('data-part', 'row-project-dot'))).toBeAbsent()
    }),
  )

  it.effect('scope off: two lists keep their own project until the address bar says otherwise', () =>
    Effect.gen(function* () {
      const first = yield* scene(undefined)
      const second = yield* scene(undefined)
      choose(first, '/home/me/app')
      first.expectHas(LoadThreadsPage.make({ append: false, project: '/home/me/app', rootsPerProject: true }))
      // The other list reads nothing: a pick in one does not reach into the other's state.
      second.expectNone()
      first.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      first.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('a view on All: the list reads only the view’s projects, and groups only those (VP12)', () =>
    Effect.gen(function* () {
      const s = yield* scene('', [thread('a', '/home/me/app'), thread('b', '/home/me/lib')], ['/home/me/app', '/home/me/lib'])
      s.subscription(Subscription.keyOf('facts', ['a,b', 0]), ThreadListMessage.LoadedFacts({ facts: [] }))
      s.subscription(
        Subscription.keyOf('known-projects', 0),
        ThreadListMessage.ReceivedKnownProjects({ paths: ['/home/me/app', '/home/me/lib', '/home/me/other'] }),
      )
      s.expect(Locator.attr('data-project', '/home/me/app')).toExist()
      s.expect(Locator.attr('data-project', '/home/me/lib')).toExist()
      // A known folder the view does not name keeps no header.
      s.expect(Locator.attr('data-project', '/home/me/other')).toBeAbsent()
      // A thread of another project arriving live does not join the list.
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: thread('z', '/home/me/other') } }))
      s.expect(Locator.attr('data-thread', 'z')).toBeAbsent()
    }),
  )

  it.effect('a view with scope off: All reads the view’s projects and the picker offers only those', () =>
    Effect.gen(function* () {
      const s = yield* scene(undefined, [thread('a', '/home/me/app')], ['/home/me/app', '/home/me/lib'])
      s.subscription(
        Subscription.keyOf('known-projects', 0),
        ThreadListMessage.ReceivedKnownProjects({ paths: ['/home/me/app', '/home/me/lib', '/home/me/other'] }),
      )
      openProjects(s)
      s.expect(Locator.attr('data-project-option', '/home/me/app')).toExist()
      s.expect(Locator.attr('data-project-option', '/home/me/lib')).toExist()
      s.expect(Locator.attr('data-project-option', 'all')).toExist()
      s.expect(Locator.attr('data-project-option', 'none')).toExist()
      s.expect(Locator.attr('data-project-option', '/home/me/other')).toBeAbsent()
    }),
  )

  it.effect('a layout limited to B, showing Running, draws no running thread of A, though the counts name it', () =>
    Effect.gen(function* () {
      globalThis.localStorage.clear()
      globalThis.history.replaceState(null, '', '/')
      const s = yield* scene(undefined, [thread('mine', '/p/b')], ['/p/b'])
      const read = (id: string) =>
        s.subscription(s.subscriptions.find(key => key.startsWith('facts:')) ?? '', ThreadListMessage.LoadedFacts({ facts: [working(id)] }))
      read('mine')
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({
          counts: {
            all: 9,
            archived: 0,
            pinned: 0,
            done: 0,
            unread: 0,
            needsYou: 0,
            working: 4,
            inLine: 0,
            elsewhere: [],
            settleAfter: 86_400_000,
            waitingAfter: 2 * 60_000,
            sections: { 'needs-you': 0, pinned: 0, active: 4, waiting: 0, failed: 0, idle: 5, done: 0 },
            activeSubagents: [],
            runningThreads: [
              { thread: 'mine', ancestors: [] },
              { thread: 'theirs', ancestors: [] },
            ],
            subagents: [],
          },
        }),
      )
      s.childEmit(Menu, 'list-filters', MenuEvents.Picked({ value: 'filter:working' }))
      const activeKey = s.subscriptions.find(key => key === 'active-subagents' || key.startsWith('active-subagents:')) ?? ''
      s.subscription(activeKey, ThreadListMessage.LoadedActiveSubagents({ threads: [thread('theirs', '/p/a')], gone: [] }))
      read('theirs')
      s.expect(Locator.attr('data-thread', 'mine')).toHaveCount(1)
      s.expect(Locator.attr('data-thread', 'theirs')).toBeAbsent()
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('a layout limited to B, grouped by state, draws a lead of B whose parent is in A once as a top row, counted once', () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => {
        globalThis.localStorage.clear()
        globalThis.history.replaceState(null, '', '/')
      })
      const s = yield* scene(undefined, [thread('lead', '/p/b')], ['/p/b'])
      s.subscription(
        Subscription.keyOf('facts', ['lead', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            {
              thread: 'lead',
              unread: false,
              state: 'working',
              activity: 'Baking',
              notified: 0,
              jobs: 0,
              backgroundJobs: 0,
              waitReason: '',
              subagents: 0,
              pinned: false,
              done: false,
              snoozedUntil: null,
              settled: false,
              parent: 'coord',
              parentElsewhere: true as const,
              empty: false,
              host: '',
              waitingOn: '',
              inLine: false,
              wake: null,
              resumesAt: null,
              startedAt: 1,
              endedAt: null,
              model: '',
              account: '',
            },
          ],
        }),
      )
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({
          counts: {
            all: 9,
            archived: 0,
            pinned: 0,
            done: 0,
            unread: 0,
            needsYou: 0,
            working: 4,
            inLine: 0,
            elsewhere: [],
            settleAfter: 86_400_000,
            waitingAfter: 2 * 60_000,
            sections: { 'needs-you': 0, pinned: 0, active: 4, waiting: 0, failed: 0, idle: 5, done: 0 },
            activeSubagents: [{ thread: 'lead', ancestors: ['coord'] }],
            runningThreads: [{ thread: 'lead', ancestors: ['coord'] }],
            subagents: [],
          },
        }),
      )
      const activeKey = s.subscriptions.find(key => key === 'active-subagents' || key.startsWith('active-subagents:'))
      if (activeKey !== undefined) {
        s.subscription(activeKey, ThreadListMessage.ReadingActiveSubagents({ ids: 'coord' }))
        s.subscription(activeKey, ThreadListMessage.LoadedActiveSubagents({ threads: [thread('coord', '/p/a')], gone: [] }))
      }
      s.expect(Locator.attr('data-thread', 'lead')).toHaveCount(1)
      s.expect(Locator.attr('data-child-of')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'lead'))).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-running'), Locator.attr('data-part', 'section-count'))).toHaveText('1')
      // The counts are every project's, nine threads of them: the menu claims none for this list.
      s.expect(Locator.attr('data-list-option', 'filter:all')).toHaveText('All threads')
      yield* Effect.sync(() => globalThis.history.replaceState(null, '', '/'))
    }),
  )

  it.effect('no view: the picker offers every project, as before', () =>
    Effect.gen(function* () {
      const s = yield* scene(undefined, [thread('a', '/home/me/app')])
      s.subscription(
        Subscription.keyOf('known-projects', 0),
        ThreadListMessage.ReceivedKnownProjects({ paths: ['/home/me/app', '/home/me/lib', '/home/me/other'] }),
      )
      openProjects(s)
      s.expect(Locator.attr('data-project-option', '/home/me/other')).toExist()
    }),
  )

  it.effect('a view on a scoped project: the project alone is read', () =>
    Effect.gen(function* () {
      yield* scene('/home/me/app', [], ['/home/me/app', '/home/me/lib'])
    }),
  )

  it.effect('the view changes: the list reads the new view’s projects, and every project once it is gone', () =>
    Effect.gen(function* () {
      const s = yield* scene('', [], ['/home/me/app'])
      s.subscription('layout-projects', ThreadListMessage.LayoutProjects({ projects: ['/home/me/lib'] }))
      s.expectHas(LoadThreadsPage.make({ append: false, projects: ['/home/me/lib'], rootsPerProject: true }))
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription('layout-projects', ThreadListMessage.LayoutProjects({ projects: null }))
      s.expectHas(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    }),
  )

  // The page's scope and bubbles reach the list at subscription too (a reload can write them between the list's mount
  // and its subscription): the values it mounted on read nothing again.
  it.effect('the scope and the bubbles it mounted on, heard again at subscription, read nothing again', () =>
    Effect.gen(function* () {
      const s = yield* scene('', [], ['/home/me/app'])
      s.subscription('scoped-project', ThreadListMessage.ScopedProject({ project: '' }))
      s.subscription('layout-projects', ThreadListMessage.LayoutProjects({ projects: ['/home/me/app'] }))
      s.expectNone()
    }),
  )

  // A state-grouped list of all projects is not about projects: it reads roots without the new field and its counts
  // are read whole. Grouping by project is about projects, so the page is read again with rootsPerProject and back.
  it.effect('grouping by project re-reads with rootsPerProject, and grouping by state again reads without it', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      globalThis.localStorage.clear()
      const s = yield* scene(undefined)
      // The mount read `{ append: false }`: no rootsPerProject on a state-grouped all-project list.
      s.childEmit(Menu, 'list-display', MenuEvents.Picked({ value: 'group:project' }))
      s.expectExact(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.childEmit(Menu, 'list-display', MenuEvents.Picked({ value: 'group:state' }))
      s.expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      globalThis.history.replaceState(null, '', '/')
    }),
  )
})
