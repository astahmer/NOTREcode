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
    const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).mounted(RowPrefetch)
    s.expectHas(
      LoadThreadsPage.make(
        scope !== undefined && scope !== '' ? { append: false, project: scope } : view === undefined ? { append: false } : { append: false, projects: view },
      ),
    )
    s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))

    return s
  })

describe('the thread list and the page’s project scope', () => {
  it.effect('scope off: its own project picker, and a pick reads that project as before', () =>
    Effect.gen(function* () {
      const s = yield* scene(undefined)
      s.expect(picker).toExist()
      choose(s, '/home/me/app')
      s.expectHas(LoadThreadsPage.make({ append: false, project: '/home/me/app' }))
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
      s.expectHas(LoadThreadsPage.make({ append: false, project: '/home/me/lib' }))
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
      first.expectHas(LoadThreadsPage.make({ append: false, project: '/home/me/app' }))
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
      s.expectHas(LoadThreadsPage.make({ append: false, projects: ['/home/me/lib'] }))
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription('layout-projects', ThreadListMessage.LayoutProjects({ projects: null }))
      s.expectHas(LoadThreadsPage.make({ append: false }))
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
})
