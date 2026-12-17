// @vitest-environment happy-dom
import type { Thread } from '../src/contracts.ts'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Subscription } from '@effect/ui'
import { afterEach, assert, describe, it } from '@effect/vitest'
import { Combobox, ComboboxEvents } from '@effect/ui-kit'
import { scopedProjectAttribute } from '@notrecode/web-plugin/page-focus'
import { Effect } from 'effect'
import { LoadThreadsPage, ReadClock, RowPrefetch, ThreadListMessage, ThreadListNoDeps } from '../src/ui/thread-list.ts'

/**
 * The thread list follows the page's project scope (views-and-projects VP7, VP12): with no `data-scoped-project` it
 * keeps its own project picker, exactly as before; with one its picker hides and it lists the scoped project's threads,
 * and All (`''`) groups every project's threads by project with each row's project colour dot.
 */

const root = () => document.documentElement

afterEach(() => {
  root().removeAttribute(scopedProjectAttribute)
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

const picker = Locator.attr('id', 'thread-project')

type ListScene = Effect.Success<ReturnType<typeof scene>>

/** A pick in the list's own project picker, as the kit's Combobox reports it. */
const choose = (s: ListScene, project: string) => s.childEmit(Combobox, 'project-picker', ComboboxEvents.Picked({ value: project, reason: 'item-press' }))

/** A list mounted with `scope` on the page (`undefined`: no attribute), its first page answered. */
const scene = (scope: string | undefined, threads: ReadonlyArray<Thread> = []) =>
  Effect.gen(function* () {
    if (scope === undefined) root().removeAttribute(scopedProjectAttribute)
    else root().setAttribute(scopedProjectAttribute, scope)
    const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).mounted(RowPrefetch)
    s.expectHas(LoadThreadsPage.make(scope === undefined || scope === '' ? { append: false } : { append: false, project: scope }))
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
})
