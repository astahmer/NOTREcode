// @vitest-environment happy-dom
import type { Thread } from '../src/contracts.ts'
import { DoneCheck } from '../src/ui/done-check.ts'
import type { ThreadFacts } from '../src/facts-contracts.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { HtmlCommand } from '@effect/ui/html'
import { Locator, Story } from '@effect/ui/testing'
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { Menu, MenuEvents, PreviewCard, PreviewCardEvents } from '@effect/ui-kit'
import { Component, Subscription } from '@effect/ui'
import { Effect, Option, Stream } from 'effect'
import { viewer } from '@notrecode/web-plugin/viewer'
import { ReachEdge } from '@notrecode/web-plugin/reach-edge'
import { KeepListPlace } from '@notrecode/web-plugin/phone-list'
import { IslandEvents } from '@notrecode/web-plugin'
import { slotItemChild } from '@notrecode/web-plugin/slot-items'
import { hoverIntent } from '@notrecode/web-plugin/hover-intent'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { shellChannel, threadOrderChannel } from '@notrecode/web-plugin/shell-channel'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { pageOperations, pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { isToastUndoKey, toasts, type ToastInput } from '@notrecode/web-plugin/toast'
import {
  ArchiveProject,
  ArchiveSelected,
  ArchiveThread,
  CheckSelection,
  LoadChildren,
  LoadThreadsPage,
  CopyLink,
  GenerateTitle,
  MarkAllRead,
  MarkThread,
  PinProject,
  ReadClock,
  RemoveProject,
  RenameThread,
  RowPrefetch,
  SearchThreads,
  SelectRenameTitle,
  ThreadListMessage,
  ThreadListLandingNoDeps,
  ThreadListNoDeps,
  FoldRows,
  UnarchiveThread,
  WaitSlowMore,
} from '../src/ui/thread-list.ts'
import { LastArchived, rememberLastSections } from '../src/ui/last-sections.ts'
import { DragBand } from '../src/ui/drag-select.ts'
import { RememberListFolds } from '../src/ui/list-folds.ts'
import { RememberListDisplay } from '../src/ui/list-display.ts'
import { ListUrl, ListViews, RememberListViews, ThreadFilter } from '../src/ui/list-url.ts'
import { DEFAULT_SNOOZE_PRESETS, resolveSnoozePresets, type SnoozePreset } from '../src/snooze.ts'

/**
 * The sidebar's thread list as an Effect UI component: its page, its paging cursor, its search, its presets and the
 * row actions. These replace the Foldkit body's cases now that the rows are an island (`plans/30-effect-ui.md`, phase 3).
 */

const thread = (id: string, updatedAt: number, archivedAt: number | null = null): Thread => ({
  id,
  title: id,
  project: null,
  createdBy: { id: 'web-dev', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt,
  archivedAt,
  forkedFrom: null,
  importedFrom: null,
})

/** A row's facts (`threads.facts`): only `unread` and `empty` differ between rows here. */
const fact = (id: string, unread: boolean, empty = false) => ({
  thread: id,
  unread,
  state: 'idle' as const,
  activity: '',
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
  empty,
  host: '',
  waitingOn: '',
  inLine: false,
  wake: null,
  resumesAt: null,
  startedAt: null,
  endedAt: null,
  model: '',
  account: '',
})

/** `threads.counts`' answer: zero but for the presets and sections a test names. */
const counts = (input: {
  readonly all?: number
  readonly pinned?: number
  readonly done?: number
  readonly working?: number
  readonly inLine?: number
  readonly elsewhere?: ReadonlyArray<{ readonly name: string; readonly working: number; readonly inLine: number; readonly waiting: number }>
  readonly subagents?: ReadonlyArray<{
    readonly thread: string
    readonly working: number
    readonly inLine: number
    readonly waiting: number
    readonly asks: number
  }>
  readonly settleAfter?: number
  readonly sections: Partial<Record<'needs-you' | 'pinned' | 'active' | 'waiting' | 'failed' | 'idle' | 'done', number>>
  readonly activeSubagents?: ReadonlyArray<{ readonly thread: string; readonly ancestors: ReadonlyArray<string> }>
  readonly runningThreads?: ReadonlyArray<{ readonly thread: string; readonly ancestors: ReadonlyArray<string> }>
}) => {
  const sections = { 'needs-you': 0, pinned: 0, active: 0, waiting: 0, failed: 0, idle: 0, done: 0, ...input.sections }

  return {
    all: input.all ?? 0,
    archived: 0,
    pinned: input.pinned ?? 0,
    done: input.done ?? 0,
    unread: 0,
    working: input.working ?? 0,
    inLine: input.inLine ?? 0,
    waiting: 0,
    elsewhere: input.elsewhere ?? [],
    subagents: input.subagents ?? [],
    settleAfter: input.settleAfter ?? 86_400_000,
    waitingAfter: 2 * 60_000,
    sections,
    needsYou: sections['needs-you'] + sections.failed,
    activeSubagents: input.activeSubagents ?? [],
    runningThreads: input.runningThreads ?? input.activeSubagents ?? [],
  }
}

/** Listens to what the list raises through `toasts.show`: the page draws the one toast (`shell-toast.ts`). */
const raisedToasts = () => {
  const seen: Array<ToastInput> = []
  const off = toasts.subscribe(input => seen.push(input))
  return { seen, off }
}

/** A story whose first page is already loaded: the init's read resolved, so later commands assert exactly. */
const loaded = (threads: ReadonlyArray<Thread> = [], next: string | null = null) =>
  Effect.gen(function* () {
    const s = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))

    s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next, append: false, empty: [] }))
    // Two clock reads wait here: the init's own, and the one the received page asks for to keep the row ages honest.
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    if (s.subscriptions.includes('list-display')) s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: {} }))
    return s
  })

/**
 * The same first page in a scene, so the row controls can be clicked as a person clicks them. `facts: 'pending'` leaves
 * `threads.facts` unanswered; by default it answered with nothing to say about the rows.
 */
// The list keeps its preset, group and project in the address: a test that picks one must not hand it to the next.
beforeEach(() => {
  window.history.replaceState(null, '', '/')
})

const loadedScene = (
  threads: ReadonlyArray<Thread>,
  options: { readonly facts: 'read' | 'pending'; readonly display?: 'answer' | 'unread' } = { facts: 'read' },
) =>
  Effect.gen(function* () {
    const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())

    s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    // A phone draws its newest rows at the bottom, and that list keeps the row being read in place.
    if (globalThis.matchMedia?.('(max-width: 767px)').matches) s.expectMount(KeepListPlace({ attribute: 'data-thread', scope: '||' }))
    if ((options.display ?? 'answer') === 'answer' && s.subscriptions.includes('list-display'))
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: {} }))
    if (options.facts === 'read')
      s.subscription(
        Subscription.keyOf('facts', [
          threads
            .map(each => each.id)
            .sort()
            .join(','),
          0,
        ]),
        ThreadListMessage.LoadedFacts({ facts: [] }),
      )
    return s
  })

type LoadedScene = Effect.Success<ReturnType<typeof loadedScene>>

/** Answers the subagent page an opened row asks for; without `threads` it brings nothing the list does not hold. */
const answerChildren = (s: LoadedScene, parent: string, threads: ReadonlyArray<Thread> = []) =>
  s.subscription(s.subscriptions.find(key => key.startsWith(`children::${parent}:`)) ?? '', ThreadListMessage.ReceivedChildren({ parent, threads, next: null }))

/** The state of these subagents is read, and a turn works on each: the list draws none under Running before that. */
const readAtWork = (s: LoadedScene, ids: ReadonlyArray<string>) =>
  s.subscription(
    s.subscriptions.find(key => key.startsWith('facts:')) ?? '',
    ThreadListMessage.LoadedFacts({ facts: ids.map(id => ({ ...fact(id, false), state: 'working' as const, parent: 'lead' })) }),
  )

/** The feed restarted: the list reads its first page again, and that page was read at `since`. */
const relist = (s: LoadedScene, threads: ReadonlyArray<Thread>, since: string) => {
  s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Snapshot', threads } }))
  s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [], since }))
  s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
}

/** The key the Active section's subagent read holds now, if any: the ids it asks `threads.get` for. */
const activeSubagentKey = (s: LoadedScene): string | undefined => s.subscriptions.find(key => key === 'active-subagents' || key.startsWith('active-subagents:'))

/**
 * Picks a row-menu entry as a person does: the row's `⋯` opens the menu for that row, and the menu (ui-kit's, a child a
 * scene does not run) reports the pick. What the menu draws and its keys are the browser tests' (`thread-list-archived`).
 */
const pick = (s: LoadedScene, threadId: string, value: string) => {
  s.click(Locator.attr('data-row-actions', threadId))
  s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value }))
}

/** The search hit whose thread is titled `title`: a hit carries no `data-thread`, only the list's rows do. */
const hit = (title: string) => Locator.inside(Locator.attr('aria-label', 'Search results'), Locator.text(title, { exact: true }))

/** Picks an entry of the filters popover (a preset, an order, a grouping, Select threads) as the menu reports it. */
/** The View menu's Expand subagents turned off on this device, as before: a parent draws its subagents once its chevron opens. */
const foldedSubagents = Effect.acquireRelease(
  Effect.sync(() =>
    globalThis.localStorage.setItem('notrecode.thread-list.display', JSON.stringify({ dense: true, modelNames: false, expandSubagents: false })),
  ),
  () => Effect.sync(() => globalThis.localStorage.removeItem('notrecode.thread-list.display')),
)

/** Picks `value` in the menu that offers it: the order, grouping and switches are Display's, the rest the View menu's. */
const listOption = (s: LoadedScene, value: string) => {
  s.childEmit(Menu, /^(sort|group|display):/u.test(value) ? 'list-display' : 'list-filters', MenuEvents.Picked({ value }))
}
/** Rename or Remove from a saved view's own `⋯`. */
const viewAction = (s: LoadedScene, index: number, action: 'rename' | 'remove') => {
  s.childEmit(Menu, `view-actions-${index}`, MenuEvents.Picked({ value: `view${action}:${index}` }))
}

// The list keeps its filter, sort and grouping in the page URL, which outlives a scene.
beforeEach(() => globalThis.history.replaceState(null, '', '/'))

// Multiplayer M8: an invitation's guest acts only on its thread; its list offers no New thread, no project `+`, no Add project.
describe('a guest’s thread list', () => {
  it.effect('offers no way to start a thread or add a project to an invitation’s guest', () =>
    Effect.gen(function* () {
      const owner = yield* loadedScene([thread('a', 2)])
      owner.expect(Locator.attr('data-add-project')).toExist()
      viewer.participant = Option.some('guest:inv_a:1')
      const guest = yield* loadedScene([thread('a', 2)])
      guest.expect(Locator.attr('data-project-new')).toBeAbsent()
      guest.expect(Locator.attr('data-add-project')).toBeAbsent()
    }).pipe(Effect.ensuring(Effect.sync(() => void (viewer.participant = Option.none())))),
  )
})

describe('the thread list pages and searches', () => {
  // Owner 2026-12-12: "Loading…" flashed under the list every few seconds. A background refresh re-read the first page and
  // replaced every row, so the next page fell out, the end marker came back into view and loaded it again.
  it.effect('a background refresh keeps the pages already loaded, and says Loading only for a slow next page', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 3), thread('b', 2)], 'cursor-1')
      s.send(ThreadListMessage.ReachedEnd())
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .check(current => assert.isTrue(current.model.slowMore, 'still loading after the wait: now it says so'))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('c', 1)], next: 'cursor-2', append: true, empty: [] }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
        .check(current => assert.isFalse(current.model.slowMore))
        .send(ThreadListMessage.Refresh())
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('a', 4), thread('b', 2)], next: 'cursor-1', append: false, empty: [], refresh: true }),
        )
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 12_000 }))
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['a', 'b', 'c'],
            'the second page stays',
          )
          assert.strictEqual(current.model.next, 'cursor-2', 'and so does its cursor: the end marker loads nothing again')
          assert.isFalse(current.model.loadingMore)
        })
      // A page that answers before the wait is never marked slow.
      s.send(ThreadListMessage.ReachedEnd())
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-2', append: true }), WaitSlowMore.make({ cursor: 'cursor-2' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('d', 0)], next: null, append: true, empty: [] }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 13_000 }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-2' }))
        .check(current => assert.isFalse(current.model.slowMore))
    }),
  )

  // An archived thread leaves the first page the re-read answers: a row of that page is not a later page's, even when the
  // list above it shifts up (the sidebar used to keep the archived row until a reload).
  it.effect('a background refresh drops a row the first page no longer has, and keeps only the pages after it', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('b', 3), thread('a', 2)], 'cursor-1')
      s.send(ThreadListMessage.ReachedEnd())
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('c', 1)], next: 'cursor-2', append: true, empty: [] }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
        .check(current =>
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['b', 'a', 'c'],
          ),
        )
        .send(ThreadListMessage.Refresh())
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 3)], next: 'cursor-1', append: false, empty: [], refresh: true }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 12_000 }))
        .check(current =>
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['b', 'c'],
            'the archived row left, the second page stayed',
          ),
        )
    }),
  )

  it.effect('a background refresh of a full first page keeps the row new threads pushed below it, and drops the archived one', () =>
    Effect.gen(function* () {
      const row = (updatedAt: number) => thread(`r${updatedAt}`, updatedAt)
      const firstPage = Array.from({ length: 30 }, (_, n) => row(100 - n))
      const s = yield* loaded(firstPage, 'cursor-1')
      s.send(ThreadListMessage.ReachedEnd())
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('z', 1)], next: null, append: true, empty: [] }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
      const reread = [thread('n1', 200), thread('n2', 199), ...firstPage.filter(entry => entry.updatedAt > 71 && entry.updatedAt !== 90)]
      s.send(ThreadListMessage.Refresh())
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: reread, next: 'cursor-1', append: false, empty: [], refresh: true }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 12_000 }))
        .check(current =>
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            [...reread.map(entry => entry.id), 'r71', 'z'],
            'r71 moved to the second page, archived r90 left',
          ),
        )
    }),
  )

  it.effect('replaces the first page, appends the next one without duplicates, and reads the clock after each', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2), thread('b', 1)], 'cursor-1')
      assert.deepStrictEqual(
        s.model.threads.map(entry => entry.id),
        ['a', 'b'],
      )
      assert.strictEqual(s.model.next, 'cursor-1')
      s.send(ThreadListMessage.ReachedEnd())
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .check(current => assert.strictEqual(current.model.loadingMore, true))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 1), thread('c', 0)], next: null, append: true, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['a', 'b', 'c'],
          )
          assert.strictEqual(current.model.next, null)
          assert.strictEqual(current.model.loadingMore, false)
        })
    }),
  )

  it.effect('asks for the next page only while one exists, and not while another is loading', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)], null)
      s.send(ThreadListMessage.ReachedEnd()).expectNone()
      s.check(current => assert.strictEqual(current.model.loadingMore, false))
    }),
  )

  // Owner 2026-12-15: Done 17 opened onto "Loading…" forever, Idle 52 over 2 rows. `LoadThreadsPage` is a `switch`
  // group, so a refresh issued while the next page loads cuts that page's run, which delivers nothing.
  it.effect('asks for the next page again when a refresh cut the one loading', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('b', 3), thread('a', 2)], 'cursor-1')
      s.send(ThreadListMessage.ReachedEnd())
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .send(ThreadListMessage.Refresh())
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('b', 4), thread('a', 2)], next: 'cursor-1', append: false, empty: [], refresh: true }),
        )
        .expectExact(ReadClock.make(), LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .check(current => {
          assert.isTrue(current.model.loadingMore)
          assert.isFalse(current.model.slowMore, 'the new run gets its own wait before it says Loading…')
        })
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('c', 1)], next: null, append: true, empty: [] }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 12_000 }))
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['b', 'a', 'c'],
          )
          assert.isFalse(current.model.loadingMore)
          assert.isFalse(current.model.slowMore)
        })
    }),
  )

  it.effect('types a query, searches once it rests, shows the hits and clears on Escape', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      s.send(ThreadListMessage.TypedQuery({ value: 'Say hi' }))
        .expectExact(SearchThreads.make({ query: 'Say hi' }))
        .check(current => {
          assert.strictEqual(current.model.query, 'Say hi')
          assert.strictEqual(current.model.searching, true)
        })
        .resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [{ thread: thread('a', 2), snippet: 'Say hi', matches: 1 }] }))
        .check(current => {
          assert.strictEqual(current.model.hits.length, 1)
          assert.strictEqual(current.model.searching, false)
        })
        .send(ThreadListMessage.ClearedQuery())
        .check(current => {
          assert.strictEqual(current.model.query, '')
          assert.deepStrictEqual(current.model.hits, [])
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['a'],
          )
        })
    }),
  )
})

describe('the thread list says what a search left out', () => {
  it.effect('scene: a short query names it under its hits, and the next query takes the line away while it runs', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      const line = Locator.attr('id', 'threads-not-searched')
      s.type(Locator.attr('id', 'thread-search'), 'se')
      s.expectExact(SearchThreads.make({ query: 'se' }))
      s.expect(line).toBeAbsent()
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [], notSearched: ['beginnings of words in messages (type three letters)'] }))
      s.expect(line).toHaveText('Not searched: beginnings of words in messages (type three letters)')
      s.type(Locator.attr('id', 'thread-search'), 'sea')
      s.expect(line).toBeAbsent()
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [{ thread: thread('a', 2), snippet: 'search', matches: 1 }] }))
      s.expect(line).toBeAbsent()
    }),
  )
})

describe('the thread list says that search is still being prepared', () => {
  it.effect('scene: one line under the hits, kept while the next query runs, gone with the first answer that no longer says it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      const line = Locator.attr('id', 'threads-search-note')
      const note = 'Still preparing search; older messages may take a moment'
      s.type(Locator.attr('id', 'thread-search'), 'sea')
      s.expect(line).toBeAbsent()
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [], note }))
      s.expect(line).toHaveText(note)
      s.type(Locator.attr('id', 'thread-search'), 'sear')
      s.expect(line).toHaveText(note)
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [] }))
      s.expect(line).toBeAbsent()
    }),
  )
})

describe('the thread list tells the shell what was picked', () => {
  it.effect("a phone's summary card unfolds its section and scrolls the list to it", () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      // Every state group starts open: a jump to one only scrolls the list to it.
      s.send(ThreadListMessage.JumpedToSection({ section: 'earlier' }))
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
      assert.notInclude(s.model.collapsed, 'section:earlier')
      // A folded group unfolds, and a second press leaves it open.
      s.send(ThreadListMessage.ToggledProject({ project: 'section:running' })).resolve(RememberListFolds, Component.noop)
      s.send(ThreadListMessage.JumpedToSection({ section: 'running' }))
      s.resolve(RememberListFolds, Component.noop).resolve(HtmlCommand.ScrollIntoView, { found: true })
      assert.notInclude(s.model.collapsed, 'section:running')
      s.send(ThreadListMessage.JumpedToSection({ section: 'running' }))
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
      assert.notInclude(s.model.collapsed, 'section:running')
    }),
  )

  it.effect('a picked row selects its thread, in its panel or beside it', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      s.send(ThreadListMessage.Selected({ threadId: 'a', title: 'Alpha', newTab: false, preview: true })).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'Alpha', preview: true } }),
      )
      s.send(ThreadListMessage.Selected({ threadId: 'a', title: 'Alpha', newTab: true })).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'Alpha', newTab: true } }),
      )
      s.send(ThreadListMessage.StartedNew()).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: {} }))
      s.send(ThreadListMessage.Selected({ threadId: 'a', title: 'Alpha', newTab: false, message: 'm7' })).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'Alpha', message: 'm7' } }),
      )
      // A search result in a new tab or beside keeps the message it found.
      s.send(ThreadListMessage.Selected({ threadId: 'a', title: 'Alpha', newTab: true, background: true, message: 'm7' })).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'Alpha', message: 'm7', newTab: true, background: true } }),
      )
      s.send(ThreadListMessage.Selected({ threadId: 'a', title: 'Alpha', newTab: false, beside: true, message: 'm7' })).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'Alpha', message: 'm7', beside: true } }),
      )
    }),
  )

  it.effect('a section another plugin draws under the list opens its rows through the list (a DSH session)', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      const open = IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'dsh:session-1', title: 'From DSH' } })
      s.send(ThreadListMessage.SectionAsked({ event: open })).emitted(open)
    }),
  )

  // 2026-12-16: every message in any thread sent the page back to threads.list; the watch feed carries the change itself.
  it.effect('a threads.watch event updates, removes or adds its row in place and never re-reads the page', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 3), thread('b', 2)])
      const renamed = { ...thread('b', 9), title: 'Renamed' }
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: renamed } }))
        .expectNone()
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.find(row => row.id === 'b'),
            renamed,
          )
        })
        .subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'a' } }))
        .expectNone()
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(row => row.id),
            ['b'],
          )
        })
        .subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: thread('new', 10) } }))
        .expectNone()
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(row => row.id),
            ['new', 'b'],
          )
        })
    }),
  )

  // 2026-12-19, live :7340: threads.counts was read 111 times in 5 idle minutes; after a read per turn step, still 30 times
  // on scratch with 11 turns (2026-12-20), every one the same input. The server now counts after each burst and pushes.
  it.effect('the counts watch stays open through messages, turns, archives, joins and leaves, and draws what it sends', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 3), thread('b', 2)])
      const countsKey = () => s.subscriptions.find(key => key.startsWith('counts:'))
      const watching = countsKey()
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: { ...thread('a', 30), title: 'Renamed' } } }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'b', state: 'running' } }))
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: thread('a', 31, 31) } }))
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: thread('new', 50) } }))
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'new' } }))
      assert.strictEqual(countsKey(), watching, 'the server pushes what these move; the page opens no new read')
      s.subscription(watching ?? '', ThreadListMessage.LoadedCounts({ counts: counts({ all: 3, sections: {} }) }))
      assert.strictEqual(s.model.counts?.all, 3)
    }),
  )

  it.effect("a project's + starts a thread in that folder; Add project opens a fresh draft; Remove forgets the folder only", () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      s.send(ThreadListMessage.StartedIn({ project: '/srv/app' })).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: { project: '/srv/app' } }))
      s.send(
        ThreadListMessage.ReceivedKnownProjects({ paths: ['/srv/app', '/srv/docs'], pinned: ['/srv/app'], archived: ['/srv/docs'] }),
      )
      assert.deepStrictEqual(s.model.known, ['/srv/app', '/srv/docs'])
      assert.deepStrictEqual(s.model.knownPinned, ['/srv/app'])
      assert.deepStrictEqual(s.model.knownArchived, ['/srv/docs'])
      s.send(ThreadListMessage.AskedProject()).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: '', add: 'project' } }))
      s.send(ThreadListMessage.ChoseListAction({ value: 'add-project' })).emitted(
        IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: '', add: 'project' } }),
      )
      s.send(ThreadListMessage.RemovedProject({ project: '/srv/docs' })).expectExact(RemoveProject.make({ project: '/srv/docs' }))
      s.resolve(RemoveProject, ThreadListMessage.ProjectRemoved({ project: '/srv/docs', error: '' }))
      assert.deepStrictEqual(s.model.known, ['/srv/app'])
      assert.deepStrictEqual(s.model.knownArchived, [], 'a removed project leaves the archived list too')
      assert.deepStrictEqual(
        s.model.threads.map(each => each.id),
        ['a'],
        'its threads stay',
      )
    }),
  )

  it.effect('scene: a project header pins, archives and restores through projects.pin and projects.archive', () =>
    Effect.gen(function* () {
      const inProject = (id: string, project: string): Thread => ({ ...thread(id, 2), project })
      const threads = [inProject('a', '/home/me/alpha'), inProject('b', '/home/me/beta')]
      const s = yield* loadedScene(threads)
      listOption(s, 'group:project')
      s.expectExact(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription(
        Subscription.keyOf('known-projects', 0),
        ThreadListMessage.ReceivedKnownProjects({ paths: ['/home/me/alpha', '/home/me/beta'], icons: {}, pinned: [], archived: [] }),
      )
      s.expect(Locator.attr('data-project-pin', '/home/me/alpha')).toHaveAttribute('aria-label', 'Pin alpha')
      s.click(Locator.attr('data-project-pin', '/home/me/alpha'))
      s.expectExact(PinProject.make({ project: '/home/me/alpha', pinned: true })).resolve(
        PinProject,
        ThreadListMessage.ProjectPinned({ project: '/home/me/alpha', pinned: true, error: '' }),
      )
      s.expect(Locator.attr('data-project', '/home/me/alpha')).toHaveAttribute('data-project-pinned', 'true')
      s.expect(Locator.attr('data-project-pin', '/home/me/alpha')).toHaveAttribute('aria-label', 'Unpin alpha')

      s.click(Locator.attr('data-project-archive', '/home/me/beta'))
      s.expectExact(ArchiveProject.make({ project: '/home/me/beta', archived: true })).resolve(
        ArchiveProject,
        ThreadListMessage.ProjectArchived({ project: '/home/me/beta', archived: true, error: '' }),
      )
      s.expect(Locator.attr('data-project', '/home/me/beta')).toHaveAttribute('data-project-archived', 'true')
      s.expect(Locator.attr('data-project-archive', '/home/me/beta')).toHaveAttribute('aria-label', 'Restore beta')
      s.expect(Locator.attr('data-project-new', '/home/me/beta')).toBeAbsent()

      s.click(Locator.attr('data-project-archive', '/home/me/beta'))
      s.expectExact(ArchiveProject.make({ project: '/home/me/beta', archived: false })).resolve(
        ArchiveProject,
        ThreadListMessage.ProjectArchived({ project: '/home/me/beta', archived: false, error: '' }),
      )
      s.expect(Locator.attr('data-project', '/home/me/beta')).toHaveAttribute('data-project-archived', 'false')
      s.expect(Locator.attr('data-project-new', '/home/me/beta')).toExist()
    }),
  )

  // The toast is the page's (`shell-toast.ts`): the list says what happened and the one action it offers, and the page
  // draws it wherever the page is — the sidebar's list is unmounted on a phone whose drawer is closed.
  it.effect('an archived row leaves the list, and raises the page’s undo notice (the shell closes its tab from threads.watch)', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2), thread('b', 1)])
      const raised = raisedToasts()
      s.send(ThreadListMessage.Archived({ threadId: 'a', also: ['2 automations turned off'] }))
      raised.off()
      assert.deepStrictEqual(
        s.model.threads.map(entry => entry.id),
        ['b'],
      )
      assert.deepStrictEqual(raised.seen, [
        {
          message: 'Archived “a” · 2 automations turned off',
          action: { label: 'Undo', command: 'thread.unarchive', input: { threadIds: ['a'] } },
        },
      ])
    }),
  )
})

describe('the thread list Unread preset', () => {
  it.effect('scene: draws the threads the caller has not read, as threads.facts says, with no inbox of its own', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      s.subscription(Subscription.keyOf('facts', ['a,b', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('a', true), fact('b', false)] }))
      listOption(s, 'filter:unread')
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      s.expect(Locator.attr('data-thread', 'b')).toBeAbsent()
    }),
  )
})

/**
 * Owner 2026-12-18: the View menu's Show ticks several states at once (Done + Settled + Archived), and Project picks
 * several projects; each tick narrows what the list draws without closing the menu.
 */
describe('the thread list granular scope', () => {
  const inProject = (id: string, project: string): Thread => ({ ...thread(id, 1), project })
  const reset = Effect.sync(() => globalThis.history.replaceState(null, '', '/'))

  it.effect('scene: Done and Archived ticked together draw the done and the archived threads, not the idle one', () =>
    Effect.gen(function* () {
      yield* reset
      const s = yield* loadedScene([thread('fin', 3), thread('live', 2)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['fin,live', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('fin', false), done: true }, fact('live', false)] }),
      )
      listOption(s, 'filter:done')
      s.expect(Locator.attr('data-thread', 'fin')).toExist()
      s.expect(Locator.attr('data-thread', 'live')).toBeAbsent()
      listOption(s, 'filter:archived')
      s.expectExact(LoadThreadsPage.make({ append: false, includeArchived: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('fin', 3), thread('live', 2), thread('gone', 1, 900)], next: null, append: false, empty: [] }),
        )
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription(
        // The rows read before keep their facts: only the archived row the reload added is read.
        Subscription.keyOf('facts', ['gone', 0]),
        ThreadListMessage.LoadedFacts({ facts: [fact('gone', false)] }),
      )
      s.expect(Locator.attr('data-thread', 'fin')).toExist()
      s.expect(Locator.attr('data-thread', 'gone')).toExist()
      s.expect(Locator.attr('data-thread', 'live')).toBeAbsent()
      assert.include(decodeURIComponent(globalThis.location.search), 'filter=done|archived')
    }).pipe(Effect.ensuring(reset)),
  )

  // Orchestrator 2026-12-24: the filter carries the name of the count, so it shows exactly the threads "N running" counts.
  it.effect('scene: Running draws the threads that run, never one in line for a slot or one waiting for an approval', () =>
    Effect.gen(function* () {
      yield* reset
      const s = yield* loadedScene([thread('runs', 3), thread('line', 2), thread('asks', 1)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['asks,line,runs', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('runs', false), state: 'working' },
            { ...fact('line', false), state: 'waiting', inLine: true, activity: 'Waiting to start, 2 ahead' },
            { ...fact('asks', false), state: 'waiting', waitingOn: 'bash' },
          ],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-list-option', 'filter:working'), Locator.text('Running'))).toExist()
      listOption(s, 'filter:working')
      s.expect(Locator.attr('data-thread', 'runs')).toExist()
      s.expect(Locator.attr('data-thread', 'line')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'asks')).toBeAbsent()
    }).pipe(Effect.ensuring(reset)),
  )

  // 2026-12-28: a thread that waited for its background job left the list while Needs you, Running and Unread were ticked.
  it.effect('scene: Waiting draws the threads that only wait, and a lead whose subagents do, never one that asks the person', () =>
    Effect.gen(function* () {
      yield* reset
      const s = yield* loadedScene([thread('runs', 5), thread('job', 4), thread('line', 3), thread('asks', 2), thread('lead', 1)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['asks,job,lead,line,runs', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('runs', false), state: 'working' },
            { ...fact('job', false), state: 'waiting', backgroundJobs: 1, waitReason: 'Run all five test scripts' },
            { ...fact('line', false), state: 'waiting', inLine: true },
            { ...fact('asks', false), state: 'waiting', waitingOn: 'bash' },
            fact('lead', false),
          ],
        }),
      )
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 5,
            working: 1,
            sections: { active: 3, waiting: 1 },
            subagents: [{ thread: 'lead', working: 0, inLine: 0, waiting: 1, asks: 0 }],
          }),
        }),
      )
      listOption(s, 'filter:waiting')
      for (const id of ['job', 'line', 'lead']) s.expect(Locator.attr('data-thread', id)).toHaveCount(1)
      for (const id of ['runs', 'asks']) s.expect(Locator.attr('data-thread', id)).toBeAbsent()
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Waiting')
    }).pipe(Effect.ensuring(reset)),
  )

  for (const group of ['state', 'none'] as const)
    it.effect(`scene: Needs you draws a subagent that asks the person under a parent that does not, grouped by ${group}`, () =>
      Effect.gen(function* () {
        yield* reset
        const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
        const read = (facts: Extract<ThreadListMessage, { readonly _tag: 'LoadedFacts' }>['facts']) =>
          s.subscription(s.subscriptions.find(key => key.startsWith('facts:')) ?? '', ThreadListMessage.LoadedFacts({ facts }))
        if (group !== 'state') listOption(s, `group:${group}`)
        read([{ ...fact('lead', false), subagents: 2 }])
        s.subscription(
          Subscription.keyOf('counts', ['', '', '']),
          ThreadListMessage.LoadedCounts({
            counts: counts({
              all: 3,
              sections: { idle: 1 },
              activeSubagents: [
                { thread: 'asks', ancestors: ['lead'] },
                { thread: 'waits', ancestors: ['lead'] },
              ],
            }),
          }),
        )
        s.subscription(activeSubagentKey(s) ?? '', ThreadListMessage.LoadedActiveSubagents({ threads: [thread('asks', 2), thread('waits', 1)], gone: [] }))
        read([
          { ...fact('asks', false), state: 'waiting', waitingOn: 'approval', parent: 'lead' },
          { ...fact('waits', false), state: 'waiting', backgroundJobs: 1, parent: 'lead' },
        ])
        listOption(s, 'filter:needs-you')
        s.expect(Locator.attr('data-thread', 'asks')).toHaveCount(1)
        s.expect(Locator.attr('data-thread', 'lead')).toBeAbsent()
        s.expect(Locator.attr('data-thread', 'waits')).toBeAbsent()
      }).pipe(Effect.ensuring(reset)),
    )

  it.effect('scene: filters that keep no thread say so and offer Clear filters, never a blank list nor a first thread to start', () =>
    Effect.gen(function* () {
      yield* reset
      const s = yield* loadedScene([thread('read', 1)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['read', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('read', false)] }))
      s.subscription(Subscription.keyOf('counts', ['', '', '']), ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, sections: { idle: 1 } }) }))
      const none = Locator.attr('data-thread-list-filtered')
      s.expect(none).toBeAbsent()
      listOption(s, 'filter:unread')
      s.expect(Locator.inside(none, Locator.text('No threads match'))).toExist()
      s.expect(Locator.attr('data-thread-list-empty')).toBeAbsent()
      s.expect(Locator.inside(none, Locator.tag('button'))).toHaveText('Clear filters')
      s.click(Locator.inside(none, Locator.tag('button')))
      s.expect(none).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'read')).toExist()
    }).pipe(Effect.ensuring(reset)),
  )

  // Every state a thread can be in is under some tick, so ticking them all is the whole list again.
  it.effect('scene: every Show state ticked but Archived draws every unarchived thread, pinned or not', () =>
    Effect.gen(function* () {
      yield* reset
      const states = ['idle', 'working', 'waiting', 'failed'] as const
      const flags = [{}, { pinned: true }, { done: true }, { settled: true }, { pinned: true, settled: true }, { snoozedUntil: 99_000 }]
      const facts = states.flatMap(state => flags.map((flag, index) => ({ ...fact(`${state}-${index}`, false), state, ...flag })))
      const s = yield* loadedScene(
        facts.map(each => thread(each.thread, 1)),
        { facts: 'pending' },
      )
      s.subscription(s.subscriptions.find(key => key.startsWith('facts:')) ?? '', ThreadListMessage.LoadedFacts({ facts }))
      listOption(s, 'group:none')
      for (const state of ThreadFilter.literals) if (state !== 'archived') listOption(s, `filter:${state}`)
      for (const each of facts) s.expect(Locator.attr('data-thread', each.thread)).toHaveCount(1)
    }).pipe(Effect.ensuring(reset)),
  )

  it.effect('scene: a link kept from the removed board view opens the list', () =>
    Effect.gen(function* () {
      yield* reset
      window.history.replaceState(null, '', '/?p.threads.layout=board')
      const s = yield* loadedScene([thread('a', 2)])
      s.expect(Locator.inside(Locator.attr('id', 'threads'), Locator.attr('data-thread', 'a'))).toExist()
    }),
  )

  // Orchestrator 2026-12-24: the rows under the filter are as many as the count, wherever each is drawn.
  for (const group of ['state', 'none', 'project'] as const)
    it.effect(`scene: Running draws every running thread the counts name, grouped by ${group}: stalled, a subagent, or on a page not loaded`, () =>
      Effect.gen(function* () {
        yield* reset
        const threads = [thread('hung', 3), thread('lead', 2), thread('runs', 1)]
        const s = yield* loadedScene(threads, { facts: 'pending' })
        if (group !== 'state') listOption(s, `group:${group}`)
        if (group === 'project')
          s.expectExact(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
            .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
            .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        s.subscription(
          s.subscriptions.find(key => key.startsWith('facts:')) ?? '',
          ThreadListMessage.LoadedFacts({
            facts: [{ ...fact('hung', false), state: 'working', settled: true }, fact('lead', false), { ...fact('runs', false), state: 'working' }],
          }),
        )
        const running = [
          { thread: 'hung', ancestors: [] },
          { thread: 'runs', ancestors: [] },
          { thread: 'hung-sub', ancestors: ['lead'] },
          { thread: 'older', ancestors: [] },
        ]
        s.subscription(
          Subscription.keyOf('counts', ['', '', '']),
          ThreadListMessage.LoadedCounts({
            counts: counts({ all: 5, working: 4, sections: { active: 2, waiting: 0, failed: 1, idle: 1 }, runningThreads: running }),
          }),
        )
        assert.isUndefined(activeSubagentKey(s), 'without the filter the list asks for none of them')
        listOption(s, 'filter:working')
        s.subscription(
          Subscription.keyOf('active-subagents', 'hung-sub,older'),
          ThreadListMessage.LoadedActiveSubagents({ threads: [thread('hung-sub', 1), thread('older', 1)], gone: [] }),
        )
        s.subscription(
          s.subscriptions.find(key => key.startsWith('facts:')) ?? '',
          ThreadListMessage.LoadedFacts({
            facts: [
              { ...fact('hung-sub', false), state: 'working', settled: true, parent: 'lead' },
              { ...fact('older', false), state: 'working' },
            ],
          }),
        )
        for (const { thread: id } of running) s.expect(Locator.attr('data-thread', id)).toHaveCount(1)
        s.expect(Locator.attr('data-thread', 'lead')).toBeAbsent()
        if (group !== 'state') return
        const inside = (section: string, id: string) => Locator.inside(Locator.attr('data-section', section), Locator.attr('data-thread', id))
        s.expect(inside('needs-you', 'hung')).toExist()
        s.expect(inside('needs-you', 'hung-sub')).toExist()
        s.expect(inside('running', 'runs')).toExist()
        s.expect(inside('running', 'older')).toExist()
      }).pipe(Effect.ensuring(reset)),
    )

  it.effect('scene: two projects picked draw both projects’ threads and not a third', () =>
    Effect.gen(function* () {
      yield* reset
      const threads = [inProject('a', '/srv/a'), inProject('b', '/srv/b'), inProject('c', '/srv/c')]
      const s = yield* loadedScene(threads)
      listOption(s, 'project:/srv/a')
      s.expectExact(LoadThreadsPage.make({ append: false, project: '/srv/a', rootsPerProject: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [threads[0]!], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      listOption(s, 'project:/srv/b')
      s.expectExact(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      s.expect(Locator.attr('data-thread', 'b')).toExist()
      s.expect(Locator.attr('data-thread', 'c')).toBeAbsent()
    }).pipe(Effect.ensuring(reset)),
  )
})

describe('the View and Display menus', () => {
  // Owner 2026-12-18, "overwhelming and clunky": what is shown, how it looks and bulk select were one 22-row menu.
  // Councils (2026-12-18): Linear's Filter and Display split, the daily states first, the rest one level down.
  it.effect('scene: the View menu holds what is shown, Display the order, grouping and switches, and Select is its own button', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      const inView = (value: string) => Locator.inside(Locator.attr('id', 'thread-filters-menu'), Locator.attr('data-list-option', value))
      const inDisplay = (value: string) => Locator.inside(Locator.attr('id', 'thread-display-menu'), Locator.attr('data-list-option', value))
      s.expect(inView('filter:needs-you')).toExist()
      s.expect(inView('view:states')).toExist()
      s.expect(inView('view:sort')).toBeAbsent()
      s.expect(inView('display:dense')).toBeAbsent()
      s.expect(inDisplay('view:sort')).toExist()
      s.expect(inDisplay('view:group')).toExist()
      s.expect(inDisplay('display:dense')).toExist()
      s.expect(Locator.attr('data-list-option', 'select')).toBeAbsent()
      s.expect(Locator.attr('id', 'thread-select-start')).toExist()
      // Nothing to clear on every thread of every project.
      s.expect(Locator.attr('id', 'thread-filters-reset')).toBeAbsent()
      listOption(s, 'filter:unread')
      s.expect(Locator.attr('id', 'thread-filters-reset')).toHaveText('Clear filters')
    }),
  )

  // Owner (2026-12-19): Add project buried in the View menu felt clunky, so it is the head's own folder-plus, beside a
  // quiet New; the View menu keeps only what the list shows.
  it.effect('scene: Add project is a head button, not a View menu row', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.expect(Locator.inside(Locator.attr('id', 'thread-filters-menu'), Locator.attr('data-list-option', 'view:add-project'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('id', 'thread-list-toolbar'), Locator.attr('data-add-project'))).toExist()
      s.expect(Locator.attr('id', 'new-thread')).toHaveAttribute('aria-label', 'New thread')
    }),
  )

  // Visual council 1 (2026-12-18): the button names the scope, never the grouping (Display's); an on/off setting is a
  // switch, and Only running is drawn only while Expand subagents is on, the one time it changes anything.
  it.effect('scene: the View button names the scope alone, and Only running shows only under Expand subagents', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('All threads')
      const inDisplay = (value: string) => Locator.inside(Locator.attr('id', 'thread-display-menu'), Locator.attr('data-list-option', value))
      s.expect(inDisplay('display:expandSubagents')).toExist()
      s.expect(inDisplay('display:runningSubagentsOnly')).toExist()
      listOption(s, 'display:expandSubagents')
      s.resolve(RememberListDisplay, Component.noop).resolve(RememberListFolds, Component.noop)
      s.expect(inDisplay('display:runningSubagentsOnly')).toBeAbsent()
      listOption(s, 'display:expandSubagents')
      s.resolve(RememberListDisplay, Component.noop).resolve(RememberListFolds, Component.noop)
      s.expect(inDisplay('display:runningSubagentsOnly')).toExist()
    }),
  )

  // Visual council 2 (2026-12-18): a phone's sheets carry their name and Done, and a picked option keeps its mark.
  it.effect('scene: each menu carries a sheet head with its name and Done', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.expect(Locator.inside(Locator.attr('id', 'thread-filters-menu'), Locator.attr('data-sheet-done', 'Filter'))).toHaveText('Done')
      s.expect(Locator.inside(Locator.attr('id', 'thread-display-menu'), Locator.attr('data-sheet-done', 'Display'))).toHaveText('Done')
    }),
  )

  it.effect('scene: a project picked once sits in the View menu, one click to that project alone', () =>
    Effect.gen(function* () {
      globalThis.localStorage.removeItem('notrecode.thread-list.recent-projects')
      const inProject = (id: string, project: string): Thread => ({ ...thread(id, 1), project })
      const threads = [inProject('a', '/srv/a'), inProject('b', '/srv/b')]
      const s = yield* loadedScene(threads)
      s.expect(Locator.attr('data-list-option', 'recent:/srv/a')).toBeAbsent()
      listOption(s, 'project:/srv/a')
      s.expectExact(LoadThreadsPage.make({ append: false, project: '/srv/a', rootsPerProject: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [threads[0]!], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      assert.deepStrictEqual(JSON.parse(globalThis.localStorage.getItem('notrecode.thread-list.recent-projects') ?? '[]'), ['/srv/a'])
      s.expect(Locator.attr('data-list-option', 'recent:/srv/a')).toExist()
      // Clear filters shows every project again and keeps the recent one in the menu.
      s.click(Locator.attr('id', 'thread-filters-reset'))
      s.expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('data-thread', 'b')).toExist()
      listOption(s, 'recent:/srv/a')
      s.expectExact(LoadThreadsPage.make({ append: false, project: '/srv/a', rootsPerProject: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [threads[0]!], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('data-thread', 'b')).toBeAbsent()
      assert.include(decodeURIComponent(globalThis.location.search), 'project=/srv/a')
    }),
  )
})

// The best parts of #136: a phone's filters are one tap away, over the scope the View menu already holds.
describe('the phone’s filter row', () => {
  const chip = (value: string) => Locator.inside(Locator.attr('id', 'thread-filter-row'), Locator.attr('data-filter-chip', value))
  const row = Locator.attr('id', 'thread-filter-row')
  const clearDevice = Effect.sync(() => {
    globalThis.localStorage.removeItem('notrecode.thread-list.recent-projects')
    globalThis.localStorage.removeItem('notrecode.thread-list.display')
  })

  it.effect('scene: a state chip ticks the same scope as the View menu, states tick together, and All clears them', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.expect(chip('all')).toHaveAttribute('aria-pressed', 'true')
      s.click(chip('unread'))
      s.expect(chip('unread')).toHaveAttribute('aria-pressed', 'true')
      s.expect(chip('all')).toHaveAttribute('aria-pressed', 'false')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Unread')
      s.click(chip('needs-you'))
      assert.strictEqual(ListUrl.read().filter, 'unread|needs-you')
      // Ticked in the menu alone, a state still shows as a chip.
      s.expect(chip('idle')).toBeAbsent()
      listOption(s, 'filter:idle')
      s.expect(chip('idle')).toHaveAttribute('aria-pressed', 'true')
      s.click(chip('all'))
      assert.strictEqual(ListUrl.read().filter, '')
      s.expect(chip('idle')).toBeAbsent()
    }),
  )

  it.effect('scene: a project chip shows that project alone and lets go on a second press, and no chip moves', () =>
    Effect.gen(function* () {
      yield* clearDevice
      const inProject = (id: string, project: string): Thread => ({ ...thread(id, 1), project })
      const threads = [inProject('a', '/srv/alpha'), inProject('b', '/srv/beta')]
      const s = yield* loadedScene(threads)
      const answer = (rows: ReadonlyArray<Thread>) =>
        s
          .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: rows, next: null, append: false, empty: [] }))
          .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(row).toHaveText('AllNeeds youRunningWaitingUnreadDone automaticallyALalphaBEbeta')
      s.click(chip('project:/srv/beta'))
      answer([threads[1]!])
      s.expect(chip('project:/srv/beta')).toHaveAttribute('aria-pressed', 'true')
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
      s.expect(row).toHaveText('AllNeeds youRunningWaitingUnreadDone automaticallyALalphaBEbeta')
      s.click(chip('project:/srv/beta'))
      answer(threads)
      s.expect(chip('project:/srv/beta')).toHaveAttribute('aria-pressed', 'false')
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      // All is every thread of every project, so it is off while a project is picked and lets go of that too.
      s.click(chip('project:/srv/beta'))
      answer([threads[1]!])
      s.expect(chip('all')).toHaveAttribute('aria-pressed', 'false')
      s.click(chip('all'))
      answer(threads)
      s.expect(chip('all')).toHaveAttribute('aria-pressed', 'true')
      s.expect(chip('project:/srv/beta')).toHaveAttribute('aria-pressed', 'false')
      s.expect(Locator.attr('data-thread', 'a')).toExist()
    }).pipe(Effect.ensuring(clearDevice)),
  )

  it.effect('scene: Display hides the row on a phone and keeps that; the landing list never draws it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.expect(row).toExist()
      listOption(s, 'display:filterRow')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(row).toBeAbsent()
      const landing = (yield* HtmlScene.make(ThreadListLandingNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      landing
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('a', 2)], next: null, append: false, empty: [] }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      landing.expect(Locator.attr('data-thread', 'a')).toExist()
      landing.expect(row).toBeAbsent()
    }).pipe(Effect.ensuring(clearDevice)),
  )
})

// Multiplayer M77: on a shared installation each person lists the threads they started, and sorts or groups by who did.
describe('the thread list Started by (multiplayer M77)', () => {
  const startedBy = (id: string, updatedAt: number, createdBy: Thread['createdBy']): Thread => ({ ...thread(id, updatedAt), createdBy })
  const anthony = { id: 'anthony', kind: 'human', installation: null } as const
  const claudeCode = { id: 'mcp:claude-code', kind: 'mcp', installation: null } as const
  const inView = (value: string) => Locator.inside(Locator.attr('id', 'thread-filters-menu'), Locator.attr('data-list-option', value))
  const asReader = Effect.ensuring(Effect.sync(() => void (viewer.participant = Option.none())))

  it.effect('scene: a list one person started alone offers no Started by, nor the order or grouping by who started it', () =>
    Effect.gen(function* () {
      const inDisplay = (value: string) => Locator.inside(Locator.attr('id', 'thread-display-menu'), Locator.attr('data-list-option', value))
      const solo = yield* loadedScene([thread('a', 2), thread('b', 1)])
      solo.expect(inView('view:by')).toBeAbsent()
      solo.expect(inDisplay('sort:creator')).toBeAbsent()
      solo.expect(inDisplay('group:creator')).toBeAbsent()
      solo.expect(inDisplay('sort:title')).toExist()
      solo.expect(inDisplay('group:host')).toExist()
      const shared = yield* loadedScene([thread('a', 2), startedBy('b', 1, anthony)])
      shared.expect(inView('view:by')).toExist()
      shared.expect(inDisplay('sort:creator')).toExist()
      shared.expect(inDisplay('group:creator')).toExist()
      // An address that orders and groups by who started it keeps both choices drawn, so they read back as picked.
      globalThis.history.replaceState(null, '', '/?p.threads.sort=creator&p.threads.group=creator')
      const linked = yield* loadedScene([thread('a', 2), thread('b', 1)])
      linked.expect(inDisplay('sort:creator')).toExist()
      linked.expect(inDisplay('group:creator')).toExist()
      // Who started it has one order, so no arrow offers to reverse it.
      linked.expect(inDisplay('sort:flip')).toBeAbsent()
      shared.expect(inDisplay('sort:flip')).toExist()
    }),
  )

  it.effect('scene: Me lists only the reader’s threads through threads.list, kept in the address; Anyone lists every one again', () =>
    Effect.gen(function* () {
      viewer.participant = Option.some('web-dev')
      const threads = [thread('mine', 3), startedBy('theirs', 2, anthony), startedBy('agent', 1, claudeCode)]
      const s = yield* loadedScene(threads)
      s.expect(inView('by:@me')).toExist()
      s.expect(inView('by:anthony')).toExist()
      s.expect(inView('by:mcp:claude-code')).toExist()
      listOption(s, 'by:@me')
      s.expectExact(LoadThreadsPage.make({ append: false, by: '@me' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [threads[0]!], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      assert.include(decodeURIComponent(globalThis.location.search), 'by=@me')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Me')
      s.expect(Locator.attr('data-thread', 'theirs')).toBeAbsent()
      // The creators seen before stay offered: picking Me must not take the way back to the others with it.
      s.expect(inView('by:anthony')).toExist()
      // A thread someone else starts meanwhile is not the reader's: the feed leaves it out, as the server's page did.
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: startedBy('new', 9, anthony) } }))
      s.expect(Locator.attr('data-thread', 'new')).toBeAbsent()
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: thread('mine-new', 10) } }))
      s.expect(Locator.attr('data-thread', 'mine-new')).toExist()
      listOption(s, 'by:mcp:claude-code')
      s.expectExact(LoadThreadsPage.make({ append: false, by: '@me|mcp:claude-code' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [threads[0]!, threads[2]!], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Me +1')
      listOption(s, 'by:@all')
      s.expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('data-thread', 'theirs')).toExist()
      assert.notInclude(decodeURIComponent(globalThis.location.search), 'by=')
    }).pipe(asReader),
  )

  it.effect('scene: Clear filters lists every creator’s threads again', () =>
    Effect.gen(function* () {
      viewer.participant = Option.some('web-dev')
      const s = yield* loadedScene([thread('mine', 2), startedBy('theirs', 1, anthony)])
      listOption(s, 'by:@me')
      s.expectExact(LoadThreadsPage.make({ append: false, by: '@me' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('mine', 2)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.click(Locator.attr('id', 'thread-filters-reset'))
      s.expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('mine', 2), startedBy('theirs', 1, anthony)], next: null, append: false, empty: [] }),
        )
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      assert.notInclude(decodeURIComponent(globalThis.location.search), 'by=')
      s.expect(Locator.attr('data-thread', 'theirs')).toExist()
    }).pipe(asReader),
  )

  it.effect('scene: grouped by who started it, each creator heads their rows, Me first, and folds on its own', () =>
    Effect.gen(function* () {
      viewer.participant = Option.some('web-dev')
      const s = yield* loadedScene([startedBy('theirs', 3, anthony), thread('mine', 2), startedBy('agent', 1, claudeCode)])
      listOption(s, 'group:creator')
      assert.include(decodeURIComponent(globalThis.location.search), 'group=creator')
      s.expect(Locator.attr('id', 'creator-web-dev')).toHaveText('Me')
      s.expect(Locator.attr('id', 'creator-anthony')).toHaveText('anthony')
      s.expect(Locator.attr('id', 'creator-mcp:claude-code')).toHaveText('claude-code')
      s.expect(Locator.inside(Locator.attr('data-started-by', 'anthony'), Locator.attr('data-thread', 'theirs'))).toExist()
      s.click(Locator.attr('id', 'creator-anthony'))
      s.resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'theirs')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'mine')).toExist()
      listOption(s, 'sort:creator')
      assert.include(decodeURIComponent(globalThis.location.search), 'sort=creator')
    }).pipe(asReader),
  )

  it.effect('scene: with a creator picked the counts and the search are theirs: threads.countsWatch and threads.search take Started by', () =>
    Effect.gen(function* () {
      viewer.participant = Option.some('web-dev')
      const s = yield* loadedScene([thread('mine', 2), startedBy('theirs', 1, anthony)])
      listOption(s, 'by:@me')
      s.expectExact(LoadThreadsPage.make({ append: false, by: '@me' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('mine', 2)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      // The counts watch reads the picked creators' threads only, so the View menu draws its counts again.
      s.subscription(
        Subscription.keyOf('counts', ['', '', '@me']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, working: 1, sections: { active: 1 } }) }),
      )
      s.expect(Locator.inside(inView('filter:working'), Locator.text('1'))).toExist()
      // The search asks for the picked creators' threads, and the hits the server sent are drawn as they came: the
      // server narrowed them (a row it names under @me may be the reader's on a peer, which the page cannot always tell).
      s.type(Locator.attr('id', 'thread-search'), 'hello')
      s.expectExact(SearchThreads.make({ query: 'hello', by: '@me' }))
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [{ thread: startedBy('theirs', 1, anthony), snippet: 'hello', matches: 1 }] }))
      s.expect(Locator.inside(Locator.attr('aria-label', 'Search results'), Locator.text('theirs'))).toExist()
      // Another pick searches again, for the creators now picked.
      listOption(s, 'by:anthony')
      s.expectExact(LoadThreadsPage.make({ append: false, by: '@me|anthony' }), SearchThreads.make({ query: 'hello', by: '@me|anthony' }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('mine', 2), startedBy('theirs', 1, anthony)], next: null, append: false, empty: [] }),
        )
        .resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    }).pipe(asReader),
  )

  it.effect('scene: a thread the reader started on a peer reads as theirs once the page knows its own did: Me heads it, Started by offers no stranger', () =>
    Effect.gen(function* () {
      viewer.participant = Option.some('web-dev')
      viewer.installation = Option.some('did:key:z6MkSelf')
      const ours = { ...startedBy('ours', 2, { id: 'web-dev', kind: 'human', installation: 'did:key:z6MkSelf' }), id: 'notre://z6MkPeer/thread/ours' }
      const s = yield* loadedScene([startedBy('theirs', 3, anthony), ours, thread('mine', 1)])
      s.expect(inView('by:web-dev@did:key:z6MkSelf')).toBeAbsent()
      s.expect(inView('by:anthony')).toExist()
      listOption(s, 'group:creator')
      s.expect(Locator.attr('id', 'creator-web-dev')).toHaveText('Me')
      s.expect(Locator.inside(Locator.attr('data-started-by', 'web-dev'), Locator.attr('data-thread', ours.id))).toExist()
      s.expect(Locator.inside(Locator.attr('data-started-by', 'web-dev'), Locator.attr('data-thread', 'mine'))).toExist()
    }).pipe(Effect.ensuring(Effect.sync(() => void (viewer.installation = Option.none()))), asReader),
  )
})

describe('the thread list saved views', () => {
  it.effect('scene: Save this view keeps the scope under its name, Clear filters leaves it, and picking it brings the scope back', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      // On the default scope Save stays in sight, greyed: there is nothing to keep yet (visual council 2).
      s.expect(Locator.attr('data-list-option', 'saved:save')).toHaveAttribute('aria-disabled', 'true')
      // Its why sits under it too, for a phone where the tip cannot be reached (visual council 3).
      s.expect(Locator.attr('data-menu-note', 'saved:save')).toHaveText('Pick a state, a project or an order first')
      listOption(s, 'filter:unread')
      listOption(s, 'sort:title')
      listOption(s, 'saved:save')
      const saved = [{ name: 'Unread · By title', filter: 'unread', project: '', sort: 'title', group: 'state' }] as const
      s.expectExact(RememberListViews.make({ views: saved })).resolve(RememberListViews, Component.noop)
      // What the command does, which the scene stands in for.
      globalThis.localStorage.setItem('notrecode.thread-list.views', JSON.stringify(saved))
      // The new row opens as a field, its generated name selected: Enter keeps it, typing names it (council, 2026-12-18).
      s.mounted(SelectRenameTitle)
      s.expect(Locator.attr('data-view-name', '')).toHaveValue('Unread · By title')
      s.keydown(Locator.attr('data-view-name', ''), 'Enter')
      // Focus goes back to the view's row in the menu that stayed open.
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('data-view-name', '')).toBeAbsent()
      s.click(Locator.attr('id', 'thread-filters-reset'))
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-filter', '')
      s.expect(Locator.attr('data-list-option', 'saved:0')).toHaveText('Unread · By title')
      listOption(s, 'saved:0')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-filter', 'unread')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'title')
      assert.include(decodeURIComponent(globalThis.location.search), 'filter=unread')
      // Remove sits in the view's own ⋯, not under the list (visual council 2026-12-18).
      s.expect(Locator.attr('data-list-option', 'saved:remove')).toBeAbsent()
      s.expect(Locator.attr('data-list-option', 'viewmore:0')).toHaveAttribute('aria-label', 'Actions for Unread · By title')
      const removed = raisedToasts()
      viewAction(s, 0, 'remove')
      removed.off()
      assert.deepStrictEqual(removed.seen, [
        { message: 'Removed “Unread · By title”', action: { label: 'Undo', command: 'thread.viewundo', input: { view: saved[0], index: 0 } } },
      ])
      s.expectHas(RememberListViews.make({ views: [] })).resolve(RememberListViews, Component.noop)
      s.expect(Locator.attr('data-list-option', 'saved:0')).toBeAbsent()
      // One press removes it, and the page's toast offers the Undo that tells this list to put it back where it was
      // (`page.thread.viewundo`, the `PageEvent` the list hears as `UndoneView`).
      globalThis.localStorage.setItem('notrecode.thread-list.views', JSON.stringify([]))
      s.subscription('undone-view', ThreadListMessage.UndoneView({ view: saved[0], index: 0 }))
      s.expectExact(RememberListViews.make({ views: saved })).resolve(RememberListViews, Component.noop)
      s.expect(Locator.attr('data-list-option', 'saved:0')).toHaveText('Unread · By title')
    }),
  )

  it.effect('scene: Rename this view turns the view row into a field in the menu; empty or taken names save nothing, Escape leaves it', () =>
    Effect.gen(function* () {
      const done = { name: 'Done', filter: 'done', project: '', sort: '', group: 'state' } as const
      const unread = { name: 'Unread', filter: 'unread', project: '', sort: '', group: 'state' } as const
      globalThis.localStorage.setItem('notrecode.thread-list.views', JSON.stringify([done, unread]))
      globalThis.history.replaceState(null, '', '/?p.threads.filter=done')
      const s = yield* loadedScene([thread('a', 2)])
      // The button names the saved view drawn now, not its scope.
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Done')
      // Rename sits in each view's own ⋯, the drawn one's included; nothing under the list names only the drawn view.
      s.expect(Locator.attr('data-list-option', 'saved:rename')).toBeAbsent()
      s.expect(Locator.attr('data-list-option', 'viewmore:1')).toExist()
      viewAction(s, 0, 'rename')
      s.mounted(SelectRenameTitle)
      // In the menu, where the view's row was, not over the search (owner, 2026-12-18: reusing the search bar was clunky).
      s.expect(Locator.attr('id', 'thread-search')).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'thread-filters-menu'), Locator.attr('data-view-name', ''))).toHaveValue('Done')
      s.expect(Locator.attr('data-list-option', 'saved:0')).toBeAbsent()
      // The other rows wait while the name is typed; a phone's sheet offers Cancel, having no Escape.
      s.expect(Locator.attr('data-list-option', 'filter:all')).toHaveAttribute('data-disabled')
      // and the sheet is about the name while it is typed; Clear filters waits too.
      s.expect(Locator.attr('data-sheet-cancel', 'Rename view')).toExist()
      s.expect(Locator.attr('data-sheet-done', 'Rename view')).toExist()
      s.expect(Locator.attr('id', 'thread-filters-reset')).toHaveAttribute('data-waiting')
      // A phone's sheet keeps only its head and the field while the name is typed (`data-renaming`).
      s.expect(Locator.attr('id', 'thread-filters-menu')).toHaveAttribute('data-renaming')
      // Emptying is part of typing: the empty name says so only once Enter (or the sheet's Done) asks to keep it.
      s.type(Locator.attr('data-view-name', ''), '  ')
      s.expect(Locator.attr('id', 'thread-view-name-error')).toBeAbsent()
      s.click(Locator.attr('data-sheet-done', 'Rename view'))
      s.expect(Locator.attr('id', 'thread-view-name-error')).toHaveText('A view needs a name.')
      s.expect(Locator.attr('data-view-name', '')).toExist()
      s.type(Locator.attr('data-view-name', ''), ' unread ')
      s.keydown(Locator.attr('data-view-name', ''), 'Enter')
      s.expect(Locator.attr('id', 'thread-view-name-error')).toHaveText('Another view has this name.')
      // A press elsewhere leaves a name that cannot be kept in the field, with its reason, not dropped unseen.
      s.blur(Locator.attr('data-view-name', ''))
      s.expect(Locator.attr('data-view-name', '')).toHaveValue(' unread ')
      s.expect(Locator.attr('id', 'thread-view-name-error')).toHaveText('Another view has this name.')
      // The count shows near the cap, in the line the keys use.
      s.type(Locator.attr('data-view-name', ''), 'x'.repeat(31))
      s.expect(Locator.attr('data-view-name-count', '')).toHaveText('31/40')
      s.type(Locator.attr('data-view-name', ''), 'Shipped')
      s.expect(Locator.attr('data-view-name-count', '')).toBeAbsent()
      // Enter that picks an input method's candidate keeps the field open.
      s.fire(Locator.attr('data-view-name', ''), 'keydown', { key: 'Enter', composing: true }).expectIgnored()
      s.expect(Locator.attr('data-view-name', '')).toHaveValue('Shipped')
      s.keydown(Locator.attr('data-view-name', ''), 'Enter')
      s.expectHas(RememberListViews.make({ views: [{ ...done, name: 'Shipped' }, unread] }))
        .resolve(RememberListViews, Component.noop)
        .resolve(HtmlCommand.Focus, { found: true })
      // What the command does, which the scene stands in for.
      globalThis.localStorage.setItem('notrecode.thread-list.views', JSON.stringify([{ ...done, name: 'Shipped' }, unread]))
      s.expect(Locator.attr('data-view-name', '')).toBeAbsent()
      s.expect(Locator.attr('data-list-option', 'saved:0')).toHaveText('Shipped')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Shipped')
      viewAction(s, 0, 'rename')
      s.mounted(SelectRenameTitle)
      s.type(Locator.attr('data-view-name', ''), 'Never kept')
      s.keydown(Locator.attr('data-view-name', ''), 'Escape')
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      // The menu's own Escape asks to close it: that leaves the name too, never keeps it, and the menu stays open.
      s.childEmit(Menu, 'list-filters', MenuEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-view-name', '')).toBeAbsent()
      s.expect(Locator.attr('data-list-option', 'saved:0')).toHaveText('Shipped')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Shipped')
      s.expect(Locator.attr('data-renaming', '')).toBeAbsent()
      // The sheet's Cancel leaves it the same way.
      viewAction(s, 0, 'rename')
      s.mounted(SelectRenameTitle)
      s.type(Locator.attr('data-view-name', ''), 'Never kept')
      s.click(Locator.attr('data-sheet-cancel', 'Rename view'))
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('data-view-name', '')).toBeAbsent()
      s.expect(Locator.attr('data-list-option', 'saved:0')).toHaveText('Shipped')
      // A view not drawn renames from its own ⋯ too, without being applied.
      viewAction(s, 1, 'rename')
      s.mounted(SelectRenameTitle)
      s.expect(Locator.attr('data-view-name', '')).toHaveValue('Unread')
      s.type(Locator.attr('data-view-name', ''), 'Inbox')
      s.keydown(Locator.attr('data-view-name', ''), 'Enter')
      s.expectHas(
        RememberListViews.make({
          views: [
            { ...done, name: 'Shipped' },
            { ...unread, name: 'Inbox' },
          ],
        }),
      )
        .resolve(RememberListViews, Component.noop)
        .resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('data-list-option', 'saved:1')).toHaveText('Inbox')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Shipped')
    }),
  )

  it.effect('scene: a view picked then changed is saved over from the View menu, or kept and saved as a new one', () =>
    Effect.gen(function* () {
      const done = { name: 'Done', filter: 'done', project: '', sort: '', group: 'state' } as const
      globalThis.localStorage.setItem('notrecode.thread-list.views', JSON.stringify([done]))
      globalThis.history.replaceState(null, '', '/?p.threads.filter=done')
      const s = yield* loadedScene([thread('a', 2)])
      // The view drawn as saved: nothing to save.
      s.expect(Locator.attr('data-list-option', 'saved:update')).toBeAbsent()
      listOption(s, 'sort:title')
      // Changed from the view it came from: saved over it, or kept as it was beside a new one (Linear's views).
      s.expect(Locator.attr('data-list-option', 'saved:update')).toHaveText('Save to “Done”')
      s.expect(Locator.attr('data-list-option', 'saved:save')).toHaveText('Save as new view')
      s.expect(Locator.attr('data-list-option', 'saved:0')).toHaveAttribute('data-view-edited', '')
      listOption(s, 'saved:update')
      const updated = [{ ...done, sort: 'title' }] as const
      s.expectExact(RememberListViews.make({ views: updated })).resolve(RememberListViews, Component.noop)
      globalThis.localStorage.setItem('notrecode.thread-list.views', JSON.stringify(updated))
      s.expect(Locator.attr('data-list-option', 'saved:update')).toBeAbsent()
      s.expect(Locator.attr('data-list-option', 'saved:0')).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Done')
    }),
  )

  it.effect('scene: Save this view adds to the views another tab kept since, never over them', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      // Another tab saved Done after this list read its views.
      const other = { name: 'Done', filter: 'done', project: '', sort: '', group: 'state' } as const
      globalThis.localStorage.setItem('notrecode.thread-list.views', JSON.stringify([other]))
      listOption(s, 'filter:unread')
      listOption(s, 'saved:save')
      s.expectExact(RememberListViews.make({ views: [other, { name: 'Unread', filter: 'unread', project: '', sort: '', group: 'state' }] })).resolve(
        RememberListViews,
        Component.noop,
      )
      s.mounted(SelectRenameTitle)
    }),
  )

  it.effect('the phone landing lists what its address says, never a remembered Archived it has no menu to leave', () =>
    Effect.gen(function* () {
      const archived = { filter: 'archived', project: '', sort: 'recent', group: 'state' }
      globalThis.localStorage.setItem('notrecode.thread-list.last-scope', JSON.stringify(archived))
      const settle = (s: Effect.Success<ReturnType<typeof Story.make<typeof ThreadListNoDeps>>>) => {
        s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
        s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      }
      const landing = (yield* Story.make(ThreadListLandingNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))
      settle(landing)
      assert.strictEqual(landing.model.filter, '')
      assert.notInclude(globalThis.location.search, 'archived')
      const dock = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))
      settle(dock)
      assert.strictEqual(dock.model.filter, 'archived', 'the dock list still starts on it')
    }),
  )

  it.effect('Back to every thread is the scope a list opened later starts on', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      s.send(ThreadListMessage.ChoseFilter({ filter: 'unread' }))
      // Back: the address loses the Show, and the list hears it.
      globalThis.history.replaceState(null, '', '/')
      s.send(ThreadListMessage.UrlState(ListUrl.read()))
      const reopened = yield* loaded([thread('a', 2)])
      assert.strictEqual(reopened.model.filter, '')
    }),
  )

  it.effect('a grouping the list writes on its own is not remembered as the person’s pick', () =>
    Effect.sync(() => {
      ListUrl.write({ group: 'project' }, 'push')
      globalThis.history.replaceState(null, '', '/')
      ListViews.restore()
      assert.strictEqual(ListUrl.read().group, 'state')
    }),
  )
})

describe('the thread list No grouping mode', () => {
  it.effect('keeps a chosen grouping in the URL state, and unselects the chosen one back to no grouping', () => {
    const reset = Effect.sync(() => globalThis.history.replaceState(null, '', '/'))
    return Effect.gen(function* () {
      yield* reset
      const s = yield* loaded([thread('newest', 30), thread('middle', 20), thread('oldest', 10)])
      s.send(ThreadListMessage.ChoseGroup({ group: 'none' }))
      assert.strictEqual(s.model.group, 'none')
      assert.include(globalThis.location.search, 'p.threads.group=none')
      s.send(ThreadListMessage.ChoseSort({ sort: 'title' }))
      const reloaded = yield* loaded([thread('newest', 30), thread('middle', 20), thread('oldest', 10)])
      assert.strictEqual(reloaded.model.group, 'none')
      assert.strictEqual(reloaded.model.sort, 'title')
      // Picking the grouping already chosen unselects it and falls back to no grouping (owner 2026-12-16).
      reloaded.send(ThreadListMessage.ChoseGroup({ group: 'state' }))
      assert.strictEqual(reloaded.model.group, 'state')
      reloaded.send(ThreadListMessage.ChoseGroup({ group: 'state' }))
      assert.strictEqual(reloaded.model.group, 'none')
      assert.include(globalThis.location.search, 'p.threads.group=none')
    }).pipe(Effect.ensuring(reset))
  })

  it.effect('scene: draws one flat list in the chosen order and keeps a pinned row in its sort place', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const threads = [
        { ...thread('a', 30), title: 'Zulu' },
        { ...thread('b', 20), title: 'Alpha' },
        { ...thread('c', 10), title: 'Bravo' },
      ]
      const s = yield* loadedScene(threads)
      s.subscription(
        Subscription.keyOf('facts', ['a,b,c', 0]),
        ThreadListMessage.LoadedFacts({ facts: [fact('a', false), { ...fact('b', false), pinned: true }, fact('c', false)] }),
      )
      listOption(s, 'group:none')
      s.expect(Locator.attr('data-section')).toBeAbsent()
      s.expect(Locator.attr('data-project')).toBeAbsent()
      s.expect(Locator.attr('data-host')).toBeAbsent()
      const ids = () => s.all(Locator.attr('data-thread')).map(node => node.attrs?.['data-thread'])
      assert.deepStrictEqual(ids(), ['a', 'b', 'c'], 'pinned stays in its sort place, as in the other groupings')
      // Sort picks the order, the arrow beside it its direction (visual council 2, Linear's ordering).
      s.expect(Locator.attr('data-list-option', 'sort:flip')).toHaveAttribute('data-tip', 'Newest first')
      listOption(s, 'sort:flip')
      assert.deepStrictEqual(ids(), ['c', 'b', 'a'])
      s.expect(Locator.attr('data-list-option', 'sort:flip')).toHaveAttribute('data-tip', 'Oldest first')
      listOption(s, 'sort:title')
      assert.deepStrictEqual(ids(), ['b', 'c', 'a'])
      listOption(s, 'sort:flip')
      assert.deepStrictEqual(ids(), ['a', 'c', 'b'])
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'title-desc')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('scene: Needs you first puts a needs-you row above a newer idle one and keeps the rest newest first', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const threads = [thread('asks', 10), thread('idle-newer', 20)]
      const s = yield* loadedScene(threads, { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['asks,idle-newer', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('asks', false), state: 'waiting', activity: 'Waiting for you', waitingOn: 'question' }, fact('idle-newer', false)],
        }),
      )
      listOption(s, 'group:none')
      const ids = () => s.all(Locator.attr('data-thread')).map(node => node.attrs?.['data-thread'])
      assert.deepStrictEqual(ids(), ['idle-newer', 'asks'], 'newest first until the order is picked')
      listOption(s, 'sort:needs-you')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'needs-you')
      assert.deepStrictEqual(ids(), ['asks', 'idle-newer'], 'needs-you first, above the newer idle row')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('scene: with threads.listSort set, a list whose address names no order starts on it', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const threads = [thread('asks', 10), thread('idle-newer', 20)]
      const s = yield* loadedScene(threads, { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['asks,idle-newer', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('asks', false), state: 'waiting', activity: 'Waiting for you', waitingOn: 'question' }, fact('idle-newer', false)],
        }),
      )
      listOption(s, 'group:none')
      s.subscription('list-sort', ThreadListMessage.LoadedListSort({ sort: 'needs-you' }))
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'needs-you')
      assert.notInclude(globalThis.location.search, 'p.threads.sort=')
      const ids = () => s.all(Locator.attr('data-thread')).map(node => node.attrs?.['data-thread'])
      assert.deepStrictEqual(ids(), ['asks', 'idle-newer'])
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('scene: Needs you first puts a failed row above a newer working one, which stays above a newer idle one', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const threads = [thread('idle', 30), thread('working', 20), thread('failed', 10)]
      const s = yield* loadedScene(threads, { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['failed,idle,working', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('failed', false), state: 'failed' }, { ...fact('working', false), state: 'working' }, fact('idle', false)],
        }),
      )
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'working', state: 'running' } }))
      listOption(s, 'group:none')
      listOption(s, 'sort:needs-you')
      const ids = () => s.all(Locator.attr('data-thread')).map(node => node.attrs?.['data-thread'])
      assert.deepStrictEqual(ids(), ['failed', 'working', 'idle'])
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('scene: configured Needs you first, a picked Last activity survives a UrlState and a reload', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const threads = [thread('asks', 10)]
      const s = yield* loadedScene(threads)
      s.subscription('list-sort', ThreadListMessage.LoadedListSort({ sort: 'needs-you' }))
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'needs-you')
      listOption(s, 'sort:recent')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'recent')
      assert.include(globalThis.location.search, 'p.threads.sort=recent')
      // Back, Forward or another view’s pick hands the address state back: the pick stays Last activity.
      s.subscription('url', ThreadListMessage.UrlState(ListUrl.read()))
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'recent')
      const reloaded = yield* loadedScene(threads)
      reloaded.subscription('list-sort', ThreadListMessage.LoadedListSort({ sort: 'needs-you' }))
      reloaded.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'recent')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('scene: a link naming Last activity opens on it while Needs you first is configured', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.threads.sort=recent')
      const s = yield* loadedScene([thread('asks', 10)])
      s.subscription('list-sort', ThreadListMessage.LoadedListSort({ sort: 'needs-you' }))
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'recent')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('scene: a pick made before the configured order arrives is kept', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const s = yield* loadedScene([thread('asks', 10)])
      listOption(s, 'sort:recent')
      s.subscription('list-sort', ThreadListMessage.LoadedListSort({ sort: 'needs-you' }))
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'recent')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('scene: a saved view with Last activity reopens on Last activity while Needs you first is configured', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      globalThis.localStorage.removeItem('notrecode.thread-list.views')
      const view = { name: 'Last activity', filter: '', project: '', sort: 'recent', group: 'state' }
      globalThis.localStorage.setItem('notrecode.thread-list.views', JSON.stringify([view]))
      const threads = [thread('asks', 10)]
      const s = yield* loadedScene(threads)
      s.subscription('list-sort', ThreadListMessage.LoadedListSort({ sort: 'needs-you' }))
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'needs-you')
      listOption(s, 'saved:0')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'recent')
      assert.include(globalThis.location.search, 'p.threads.sort=recent')
      const reloaded = yield* loadedScene(threads)
      reloaded.subscription('list-sort', ThreadListMessage.LoadedListSort({ sort: 'needs-you' }))
      reloaded.expect(Locator.attr('id', 'thread-filters')).toHaveAttribute('data-sort', 'recent')
      globalThis.localStorage.removeItem('notrecode.thread-list.views')
      globalThis.history.replaceState(null, '', '/')
    }),
  )
})

describe('the thread list project mark', () => {
  const inProject = (id: string, project: string): Thread => ({ ...thread(id, 1), project })

  it.effect('scene: a row draws its project’s two-letter badge; grouped by project, its header draws it instead', () =>
    Effect.gen(function* () {
      const threads = [inProject('a', '/home/me/project'), inProject('b', '/home/me/other')]
      const s = yield* loadedScene(threads)
      s.expect(Locator.attr('data-part', 'row-avatar')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-project-mark', 'badge'))).toHaveText('PR')
      listOption(s, 'group:project')
      s.expectExact(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.inside(Locator.attr('data-project', '/home/me/project'), Locator.attr('data-project-mark', 'badge'))).toHaveText('PR')
      s.expect(Locator.inside(Locator.attr('data-project', '/home/me/other'), Locator.attr('data-project-mark', 'badge'))).toHaveText('OT')
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-project-mark'))).toBeAbsent()
    }),
  )

  it.effect('scene: a project whose folder has a favicon draws it in its group header, the others keep their badge', () =>
    Effect.gen(function* () {
      const threads = [inProject('a', '/home/me/project'), inProject('b', '/home/me/other')]
      const s = yield* loadedScene(threads)
      listOption(s, 'group:project')
      s.expectExact(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription(
        Subscription.keyOf('known-projects', 0),
        ThreadListMessage.ReceivedKnownProjects({
          paths: ['/home/me/other', '/home/me/project'],
          icons: { '/home/me/project': 'data:image/png;base64,AAAA', '/home/me/other': null },
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-project', '/home/me/project'), Locator.attr('data-project-mark', 'icon'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-project', '/home/me/other'), Locator.attr('data-project-mark', 'badge'))).toHaveText('OT')
    }),
  )
  // Owner 2026-12-20: a row can carry its project's name on a line under it, or its icon between the state and the title.
  it.effect('scene: Project icon draws the project’s mark before the title, Project name a line under it, never on a subagent', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([inProject('lead', '/home/me/acme-api'), inProject('sub', '/home/me/acme-api')], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['lead,sub', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working' },
            { ...fact('sub', false), state: 'working', parent: 'lead' },
          ],
        }),
      )
      s.subscription(
        Subscription.keyOf('known-projects', 0),
        ThreadListMessage.ReceivedKnownProjects({ paths: ['/home/me/acme-api'], icons: { '/home/me/acme-api': null } }),
      )
      const inRow = (id: string, part: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', part))
      s.expect(Locator.attr('data-thread', 'sub')).toExist()
      s.expect(Locator.attr('data-part', 'row-project')).toBeAbsent()
      // On unless the person or the installation says otherwise (owner, 2026-12-26).
      s.expect(Locator.inside(inRow('lead', 'row-project-icon'), Locator.attr('data-project-mark', 'badge'))).toHaveText('AC')
      s.expect(inRow('sub', 'row-project-icon')).toBeAbsent()

      listOption(s, 'display:projectName')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(inRow('lead', 'row-project')).toHaveText('ACacme-api')
      s.expect(inRow('sub', 'row-project')).toBeAbsent()

      listOption(s, 'display:projectIcon')
      s.expectExact(RememberListDisplay.make({ display: { projectIcon: false, projectName: true } })).resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.attr('data-part', 'row-project-icon')).toBeAbsent()
      s.expect(inRow('lead', 'row-project')).toExist()
    }),
  )
})

// plans/work/zen-mode Z3: the list's Display starts from `threads.listDisplay`, field by field, and a switch the
// person flipped on their device wins and stays.
describe('the thread list Display defaults', () => {
  const inProject = (id: string, project: string, updatedAt = 1): Thread => ({ ...thread(id, updatedAt), project })
  const otherProject = (id: string, project: string, updatedAt = 1): Thread => ({
    ...thread(id, updatedAt),
    project,
    createdBy: { id: 'anthony', kind: 'human', installation: null },
  })
  const inRow = (id: string, part: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', part))

  it.effect('scene: with threads.listDisplay unset, the rows draw as today: the creator leads, the project’s picture follows, compact', () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          globalThis.localStorage.removeItem('notrecode.thread-list.display')
          viewer.participant = Option.none()
        }),
      )
      globalThis.localStorage.removeItem('notrecode.thread-list.display')
      viewer.participant = Option.some('web-dev')
      const s = yield* loadedScene([otherProject('mine', '/home/me/acme')])
      s.expect(Locator.attr('data-creator', 'anthony')).toHaveText('anthony')
      s.subscription(
        Subscription.keyOf('creatorFaces', 'anthony'),
        ThreadListMessage.ResolvedCreators({
          faces: { anthony: { name: 'Anthony', kind: 'human', initials: 'AN', color: 'green', avatar: null } },
        }),
      )
      s.expect(inRow('mine', 'creator-face')).toExist()
      s.expect(inRow('mine', 'row-project-icon')).toExist()
      s.expect(Locator.attr('data-part', 'row-detail')).toBeAbsent()
    }),
  )

  it.effect('scene: threads.listDisplay set draws the project’s picture and the thread’s state, with no creator', () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => globalThis.localStorage.removeItem('notrecode.thread-list.display')))
      globalThis.localStorage.removeItem('notrecode.thread-list.display')
      const s = yield* loadedScene([inProject('asks', '/home/me/acme', 3), inProject('quiet', '/home/me/acme', 2), inProject('other', '/home/me/plain', 1)], {
        facts: 'pending',
        display: 'unread',
      })
      s.subscription(
        Subscription.keyOf('facts', ['asks,other,quiet', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('asks', false), state: 'waiting' }, fact('quiet', false), fact('other', false)],
        }),
      )
      s.subscription(
        Subscription.keyOf('known-projects', 0),
        ThreadListMessage.ReceivedKnownProjects({
          paths: ['/home/me/acme', '/home/me/plain'],
          icons: { '/home/me/acme': 'data:image/png;base64,AAAA', '/home/me/plain': null },
        }),
      )
      // Unread: the rows keep the list's loading state, neither a creator nor the project's picture.
      s.expect(Locator.attr('id', 'threads')).toHaveAttribute('aria-busy', 'true')
      s.expect(inRow('asks', 'creator-face-room')).toExist()
      s.expect(inRow('asks', 'project-icon-room')).toExist()
      s.expect(Locator.attr('data-part', 'row-project-icon')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'row-detail')).toBeAbsent()

      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false, creators: false, projectIcon: true } }))
      s.expect(Locator.inside(inRow('asks', 'row-project-icon'), Locator.attr('data-project-mark', 'icon'))).toExist()
      s.expect(Locator.inside(inRow('asks', 'row-project-icon'), Locator.tag('img'))).toHaveAttribute('src', 'data:image/png;base64,AAAA')
      s.expect(inRow('asks', 'creator-face')).toBeAbsent()
      s.expect(Locator.attr('data-creator')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-thread', 'asks'), Locator.attr('data-part', 'row-detail'))).toHaveText('Waiting for you')
      s.expect(Locator.inside(Locator.attr('data-thread', 'quiet'), Locator.attr('data-part', 'row-detail'))).toBeAbsent()
      // A project without a picture keeps its existing mark.
      s.expect(Locator.inside(inRow('other', 'row-project-icon'), Locator.attr('data-project-mark', 'badge'))).toHaveText('PL')
    }),
  )

  it.effect('scene: a switch the person flipped wins over the option, one field at a time, and only the choice is kept', () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          globalThis.localStorage.removeItem('notrecode.thread-list.display')
          viewer.participant = Option.none()
        }),
      )
      viewer.participant = Option.some('web-dev')
      globalThis.localStorage.setItem('notrecode.thread-list.display', JSON.stringify({ dense: true }))
      const s = yield* loadedScene([otherProject('asks', '/home/me/acme')], { facts: 'pending', display: 'unread' })
      s.subscription(Subscription.keyOf('facts', ['asks', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('asks', false), state: 'waiting' }] }))
      s.subscription(
        Subscription.keyOf('known-projects', 0),
        ThreadListMessage.ReceivedKnownProjects({
          paths: ['/home/me/acme'],
          icons: { '/home/me/acme': 'data:image/png;base64,AAAA' },
        }),
      )
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false, creators: false, projectIcon: true } }))
      // Compact rows was chosen on this device and wins over the option's regular rows; the option's picture stays.
      s.expect(Locator.attr('data-part', 'row-detail')).toBeAbsent()
      s.expect(inRow('asks', 'row-project-icon')).toExist()
      s.expect(Locator.attr('data-creator')).toBeAbsent()

      // Who started it flipped on stores that one choice beside the one already kept, never the whole display.
      listOption(s, 'display:creators')
      s.expectExact(RememberListDisplay.make({ display: { dense: true, creators: true } })).resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.attr('data-creator', 'anthony')).toExist()
      s.expect(inRow('asks', 'row-project-icon')).toExist()
      s.expect(Locator.attr('data-part', 'row-detail')).toBeAbsent()
    }),
  )
})

// Owner 2026-12-20: a row shows who started it by their face, the reader's own rows included.
// plans/work/zen-mode Z11: a calm thread list on a phone, as data (quietHead, largeIcon) and never "is this zen".
describe('the quiet thread list on a phone', () => {
  const phoneWidth = Effect.acquireRelease(
    Effect.sync(() => {
      const before = window.innerWidth
      window.innerWidth = 390
      return before
    }),
    before => Effect.sync(() => (window.innerWidth = before)),
  )
  const inRow = (id: string, part: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', part))

  it.effect(
    'scene: quietHead draws only the title and the toolbar slot items, row 2 opens Display, and search, Add project, Select and Archived are in the view menu',
    () =>
      Effect.gen(function* () {
        yield* phoneWidth
        const slotsBefore = slotSource()
        pageSlots.provide({
          ordered: slot => (slot === 'threads.list-toolbar' ? [{ id: 'demo-ring' }] : []),
          load: () => new Promise(() => {}),
          version: () => 1,
          subscribe: () => () => undefined,
        })
        yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(slotsBefore)))
        const s = yield* loadedScene([thread('a', 2)], { facts: 'read', display: 'unread' })
        s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { quietHead: true } }))
        s.subscription('list-sort', ThreadListMessage.LoadedListSort({ sort: 'needs-you' }))
        s.subscription(
          Subscription.keyOf('counts', ['', '', '']),
          ThreadListMessage.LoadedCounts({
            counts: {
              ...counts({ all: 8, sections: { 'needs-you': 2, active: 3, failed: 1, done: 1 } }),
              archived: 4,
            },
          }),
        )
        const toolbar = Locator.attr('id', 'thread-list-toolbar')
        // One row: the title (still the view menu) and only the toolbar slot items at its right.
        s.expect(Locator.inside(toolbar, Locator.attr('id', 'thread-filters'))).toHaveText('Threads')
        s.expect(Locator.inside(toolbar, Locator.attr('data-slot-item', 'demo-ring'))).toExist()
        s.expect(Locator.inside(toolbar, Locator.attr('data-add-project'))).toBeAbsent()
        s.expect(Locator.inside(toolbar, Locator.attr('id', 'new-thread'))).toBeAbsent()
        s.expect(Locator.inside(toolbar, Locator.attr('id', 'thread-display'))).toBeAbsent()
        s.expect(Locator.attr('id', 'thread-select-start')).toBeAbsent()
        // Row 2: the sort icon, the order in words and the active count, opening today's Display menu.
        s.expect(Locator.attr('id', 'thread-sort-row')).toExist()
        s.expect(Locator.inside(Locator.attr('id', 'thread-sort-row'), Locator.attr('data-part', 'active-count'))).toHaveText('6 active')
        s.expect(Locator.attr('id', 'thread-display-menu')).toExist()
        // Nothing else on the page: no search field, no filter chips, no Archived foot.
        s.expect(Locator.attr('id', 'thread-search')).toBeAbsent()
        s.expect(Locator.attr('id', 'thread-filter-row')).toBeAbsent()
        s.expect(Locator.attr('id', 'thread-archived')).toBeAbsent()
        // The view menu the title opens holds everything moved off the head and the foot.
        const menu = Locator.attr('id', 'thread-filters-menu')
        s.expect(Locator.inside(menu, Locator.attr('data-list-option', 'list:search'))).toHaveText('Search threads')
        s.expect(Locator.inside(menu, Locator.attr('data-list-option', 'list:add-project'))).toHaveText('Add project')
        s.expect(Locator.inside(menu, Locator.attr('data-list-option', 'list:select'))).toHaveText('Select threads')
        s.expect(Locator.inside(menu, Locator.attr('data-list-option', 'list:archived'))).toHaveText('Archived · 4')
        // Display keeps its menu, including the two new switches.
        const display = Locator.attr('id', 'thread-display-menu')
        s.expect(Locator.inside(display, Locator.attr('data-list-option', 'display:largeIcon'))).toExist()
        s.expect(Locator.inside(display, Locator.attr('data-list-option', 'display:quietHead'))).toExist()
      }),
  )

  it.effect('scene: the quiet title names the project the list is narrowed to, and says Threads again once it is not', () =>
    Effect.gen(function* () {
      yield* phoneWidth
      const threads = [{ ...thread('a', 1), project: '/srv/a' }]
      const s = yield* loadedScene(threads, { facts: 'read', display: 'unread' })
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { quietHead: true } }))
      const answered = (project?: string) =>
        s
          .expectExact(LoadThreadsPage.make({ append: false, ...(project === undefined ? {} : { project, rootsPerProject: true }) }))
          .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
          .expectExact(ReadClock.make())
          .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Threads')
      listOption(s, 'project:/srv/a')
      answered('/srv/a')
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('a')
      s.click(Locator.attr('id', 'thread-filters-reset'))
      answered()
      s.expect(Locator.attr('id', 'thread-filters')).toHaveText('Threads')
    }),
  )

  it.effect('scene: Search threads in the quiet view menu shows the search field, focuses it, and it hides again once empty and left', () =>
    Effect.gen(function* () {
      yield* phoneWidth
      const s = yield* loadedScene([thread('a', 2)], { facts: 'read', display: 'unread' })
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { quietHead: true } }))
      s.expect(Locator.attr('id', 'thread-search')).toBeAbsent()
      listOption(s, 'list:search')
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'thread-search')).toExist()
      s.expect(Locator.attr('id', 'thread-search')).toHaveAttribute('data-page-search', '')
      // Empty and left: the field goes away again.
      s.blur(Locator.attr('id', 'thread-search'))
      s.expect(Locator.attr('id', 'thread-search')).toBeAbsent()
      // The page's search key (`/`) opens it too, and while a query is on it stays after the field is left.
      s.fireDocument('keydown', { key: '/' })
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'thread-search')).toExist()
      s.type(Locator.attr('id', 'thread-search'), 'hi')
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [] }))
      s.blur(Locator.attr('id', 'thread-search'))
      s.expect(Locator.attr('id', 'thread-search')).toExist()
    }),
  )

  it.effect('scene: largeIcon draws the 36 px project picture and puts the state on the second line; with Compact rows it does nothing', () =>
    Effect.gen(function* () {
      const inProject = (id: string, project: string, updatedAt: number): Thread => ({ ...thread(id, updatedAt), project })
      const s = yield* loadedScene([inProject('asks', '/srv/app', 3)], { facts: 'pending', display: 'unread' })
      s.subscription(
        Subscription.keyOf('known-projects', 0),
        ThreadListMessage.ReceivedKnownProjects({
          paths: ['/srv/app'],
          icons: { '/srv/app': 'data:image/png;base64,AAAA' },
        }),
      )
      s.subscription(
        Subscription.keyOf('facts', ['asks', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            {
              ...fact('asks', false),
              state: 'waiting',
              waitingOn: 'review',
              model: 'anthropic/claude-opus-5-5',
            },
          ],
        }),
      )
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false, largeIcon: true } }))
      s.expect(inRow('asks', 'row-project-picture')).toExist()
      s.expect(Locator.inside(inRow('asks', 'row-project-picture'), Locator.attr('data-project-mark', 'icon'))).toExist()
      s.expect(Locator.inside(inRow('asks', 'row-project-picture'), Locator.tag('img'))).toHaveAttribute('src', 'data:image/png;base64,AAAA')
      s.expect(inRow('asks', 'row-state')).toExist()
      s.expect(Locator.inside(inRow('asks', 'row-state'), Locator.attr('data-part', 'row-glyph'))).toExist()
      s.expect(inRow('asks', 'row-state-words')).toHaveText('Ready for your review')
      s.expect(inRow('asks', 'row-title')).toHaveText('asks')
      // No model logo and no old second detail line in the large-icon row.
      s.expect(inRow('asks', 'row-model')).toBeAbsent()
      s.expect(inRow('asks', 'row-detail')).toBeAbsent()
      // With Compact rows on, largeIcon does nothing.
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: true, largeIcon: true } }))
      s.expect(inRow('asks', 'row-project-picture')).toBeAbsent()
      s.expect(inRow('asks', 'row-state')).toBeAbsent()
    }),
  )

  it.effect('scene: an empty list says there is nothing yet and offers New thread', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([])
      const empty = Locator.attr('data-thread-list-empty')
      s.expect(empty).toExist()
      s.expect(Locator.inside(empty, Locator.text('No threads yet'))).toExist()
      s.expect(Locator.inside(empty, Locator.tag('button'))).toHaveText('New thread')
      s.click(Locator.inside(empty, Locator.tag('button'))).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: {} }))
    }),
  )

  it.effect('scene: grouped by project, a project with no thread yet keeps its header in place of the empty note', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([])
      listOption(s, 'group:project')
      s.expectExact(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('data-thread-list-empty')).toExist()
      s.subscription(Subscription.keyOf('known-projects', 0), ThreadListMessage.ReceivedKnownProjects({ paths: ['/home/me/project'], icons: {} }))
      s.expect(Locator.attr('data-project', '/home/me/project')).toExist()
      s.expect(Locator.attr('data-thread-list-empty')).toBeAbsent()
    }),
  )

  it.effect('scene: grouped by project, the last updated project comes first and Sort changes the order', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([])
      listOption(s, 'group:project')
      const inProject = (id: string, project: string, updatedAt: number): Thread => ({ ...thread(id, updatedAt), project })
      s.expectExact(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({
            threads: [inProject('new', '/srv/web', 30), inProject('old', '/srv/api', 10)],
            next: null,
            append: false,
            empty: [],
          }),
        )
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      const projects = () => Locator.all(s.root, Locator.attr('data-project')).map(node => node.attrs?.['data-project'])
      assert.deepStrictEqual(projects(), ['/srv/web', '/srv/api'])
      // The server knows of a later use than the rows show, and of a project with no thread yet.
      s.subscription(
        Subscription.keyOf('known-projects', 0),
        ThreadListMessage.ReceivedKnownProjects({
          paths: ['/srv/docs', '/srv/api', '/srv/web'],
          usedAt: { '/srv/docs': 50, '/srv/api': 40, '/srv/web': 30 },
        }),
      )
      assert.deepStrictEqual(projects(), ['/srv/docs', '/srv/api', '/srv/web'])
      s.subscription('list-sort', ThreadListMessage.LoadedListSort({ sort: 'title' }))
      assert.deepStrictEqual(projects(), ['/srv/api', '/srv/docs', '/srv/web'])
    }),
  )

  it.effect(
    'scene: under the quiet head the state groups drop their headings and keep an aria-label, done rows show under Earlier, and Pinned keeps its heading',
    () =>
      Effect.gen(function* () {
        yield* phoneWidth
        const threads = [thread('asks', 6), thread('works', 5), thread('done', 4), thread('quiet', 3), thread('pin', 2)]
        const s = yield* loadedScene(threads, { facts: 'pending', display: 'unread' })
        s.subscription(
          Subscription.keyOf('facts', ['asks,done,pin,quiet,works', 0]),
          ThreadListMessage.LoadedFacts({
            facts: [
              { ...fact('asks', false), state: 'waiting', waitingOn: 'fs.edit' },
              { ...fact('works', false), state: 'working', activity: 'Using Bash' },
              { ...fact('done', false), done: true },
              fact('quiet', false),
              { ...fact('pin', false), pinned: true },
            ],
          }),
        )
        s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false, largeIcon: true, quietHead: true } }))
        const needs = Locator.attr('data-section', 'needs-you')
        const running = Locator.attr('data-section', 'running')
        const earlier = Locator.attr('data-section', 'earlier')
        const pinned = Locator.attr('data-section', 'pinned')
        s.expect(needs).toExist()
        s.expect(Locator.inside(needs, Locator.text('Needs you'))).toBeAbsent()
        s.expect(Locator.inside(needs, Locator.attr('id', 'section-rows-needs-you'))).toHaveAttribute('aria-label', 'Needs you')
        s.expect(Locator.inside(running, Locator.text('Running'))).toBeAbsent()
        s.expect(Locator.inside(running, Locator.attr('id', 'section-rows-running'))).toHaveAttribute('aria-label', 'Running')
        s.expect(Locator.inside(earlier, Locator.text('Earlier'))).toBeAbsent()
        s.expect(Locator.inside(earlier, Locator.attr('id', 'section-rows-earlier'))).toHaveAttribute('aria-label', 'Earlier')
        // The Done sub-heading stops folding Earlier too: its done row sits in the one list.
        s.expect(Locator.attr('data-subsection')).toBeAbsent()
        s.expect(Locator.inside(earlier, Locator.attr('data-thread', 'done'))).toExist()
        // A pin is a choice the person made: Pinned keeps its heading.
        s.expect(Locator.inside(pinned, Locator.text('Pinned'))).toExist()
        s.expect(Locator.inside(pinned, Locator.attr('aria-expanded'))).toExist()
      }),
  )

  it.effect('scene: a state section folded before the quiet head shows its rows under it', () =>
    Effect.gen(function* () {
      yield* phoneWidth
      const s = yield* loadedScene([thread('asks', 2), thread('quiet', 1)], { facts: 'pending', display: 'unread' })
      s.subscription(
        Subscription.keyOf('facts', ['asks,quiet', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('asks', false), state: 'waiting', waitingOn: 'fs.edit' }, fact('quiet', false)] }),
      )
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false, largeIcon: true } }))
      s.click(Locator.attr('id', 'section-earlier')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'quiet'))).toBeAbsent()
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false, largeIcon: true, quietHead: true } }))
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'quiet'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('id', 'section-earlier'))).toBeAbsent()
    }).pipe(Effect.ensuring(Effect.sync(() => globalThis.localStorage.removeItem('notrecode.thread-list.folds')))),
  )

  it.effect('scene: under the quiet head a row draws its state as a shape before its second line, and an unknown state draws none', () =>
    Effect.gen(function* () {
      yield* phoneWidth
      const threads = [thread('asks', 5), thread('works', 4), thread('broke', 3), thread('quiet', 2)]
      const s = yield* loadedScene(threads, { facts: 'pending', display: 'unread' })
      s.subscription(
        Subscription.keyOf('facts', ['asks,broke,quiet,works', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('asks', false), state: 'waiting', waitingOn: 'fs.edit' },
            { ...fact('works', false), state: 'working', activity: 'Using Bash' },
            { ...fact('broke', false), state: 'failed' },
            fact('quiet', false),
          ],
        }),
      )
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false, largeIcon: true, quietHead: true } }))
      const glyph = (id: string) =>
        Locator.inside(Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', 'row-state')), Locator.attr('data-part', 'row-glyph'))
      s.expect(glyph('asks')).toHaveAttribute('data-shape', 'waiting')
      s.expect(glyph('works')).toHaveAttribute('data-shape', 'working')
      s.expect(glyph('broke')).toHaveAttribute('data-shape', 'failed')
      s.expect(glyph('quiet')).toHaveAttribute('data-shape', 'finished')
      // Until the facts are read its state is unknown: no shape at all.
      const pending = yield* loadedScene([thread('pending', 1)], { facts: 'pending', display: 'unread' })
      pending.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false, largeIcon: true, quietHead: true } }))
      pending
        .expect(
          Locator.inside(
            Locator.inside(Locator.attr('data-thread', 'pending'), Locator.attr('data-part', 'row-state')),
            Locator.attr('data-part', 'row-glyph'),
          ),
        )
        .toBeAbsent()
    }),
  )

  it.effect('scene: under the quiet head a two-line row without the project picture draws its shape before the detail line', () =>
    Effect.gen(function* () {
      yield* phoneWidth
      const s = yield* loadedScene([thread('asks', 2)], { facts: 'pending', display: 'unread' })
      s.subscription(
        Subscription.keyOf('facts', ['asks', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('asks', false), state: 'waiting', waitingOn: 'fs.edit' }] }),
      )
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false, quietHead: true } }))
      const row = Locator.attr('data-thread', 'asks')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'row-detail'))).toExist()
      s.expect(Locator.inside(row, Locator.attr('data-shape', 'waiting'))).toExist()
    }),
  )

  it.effect('scene: Empty drafts stays as the last quiet line under the quiet head', () =>
    Effect.gen(function* () {
      yield* phoneWidth
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('draft', 2)], next: null, append: false, empty: ['draft'] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expectMount(KeepListPlace({ attribute: 'data-thread', scope: '||' }))
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false, largeIcon: true, quietHead: true } }))
      const drafts = Locator.attr('data-extra-group', 'drafts')
      s.expect(drafts).toExist()
      s.expect(Locator.inside(drafts, Locator.text('Empty drafts'))).toExist()
      // The calm drafts row keeps Archive all for while the group is open.
      s.expect(Locator.inside(drafts, Locator.attr('data-archive-group', 'drafts'))).toBeAbsent()
      s.click(Locator.inside(drafts, Locator.attr('aria-expanded'))).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.inside(drafts, Locator.attr('data-archive-group', 'drafts'))).toExist()
    }),
  )
})

describe('the thread list row shows its creator', () => {
  const by = (id: string, creator: string): Thread => ({ ...thread(id, 1), createdBy: { id: creator, kind: 'human', installation: null } })

  it.effect("scene: every row wears its creator's face and picture before its title, and the face names them", () =>
    Effect.gen(function* () {
      const before = viewer.participant
      viewer.participant = Option.some('web-dev')
      yield* Effect.addFinalizer(() => Effect.sync(() => (viewer.participant = before)))
      const s = yield* loadedScene([by('mine', 'web-dev'), by('theirs', 'anthony')])
      // Until the creators are resolved, someone else's row names them by id beside the title, as before.
      s.expect(Locator.inside(Locator.attr('data-thread', 'theirs'), Locator.attr('data-creator', 'anthony'))).toHaveText('anthony')
      s.subscription(
        Subscription.keyOf('creatorFaces', 'anthony,web-dev'),
        ThreadListMessage.ResolvedCreators({
          faces: {
            'web-dev': { name: 'Josselin', kind: 'human', initials: 'JO', color: 'cobalt', avatar: 'sha-j' },
            anthony: { name: 'Anthony', kind: 'human', initials: 'AN', color: 'green', avatar: null },
          },
        }),
      )
      const faceOf = (row: string) => Locator.inside(Locator.attr('data-thread', row), Locator.attr('data-part', 'creator-face'))
      s.expect(faceOf('mine')).toHaveText('J')
      s.expect(faceOf('mine')).toHaveAttribute('aria-label', 'Started by you')
      s.expect(faceOf('theirs')).toHaveText('A')
      s.expect(faceOf('theirs')).toHaveAttribute('aria-label', 'Started by Anthony')
      // The face names them: nothing beside the title takes its room, and only someone else's row says who.
      s.expect(Locator.inside(Locator.attr('data-thread', 'theirs'), Locator.attr('data-creator', 'anthony'))).toHaveAttribute('data-part', 'creator-face')
      s.expect(Locator.inside(Locator.attr('data-thread', 'mine'), Locator.attr('data-creator', 'web-dev'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-thread', 'mine'), Locator.attr('data-photo', 'on'))).toBeAbsent()
      s.subscription(
        Subscription.keyOf('creatorFaces', 'anthony,web-dev'),
        ThreadListMessage.LoadedCreatorPicture({ hash: 'sha-j', url: 'data:image/png;base64,AA==' }),
      )
      s.expect(Locator.inside(Locator.attr('data-thread', 'mine'), Locator.attr('data-photo', 'on'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'theirs'), Locator.attr('data-photo', 'on'))).toBeAbsent()
      // Display's Who started it off: neither a face nor a name.
      listOption(s, 'display:creators')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.attr('data-part', 'creator-face')).toBeAbsent()
      s.expect(Locator.attr('data-creator')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  // M35 (VISION §6 item 32): an agent's row wears the square face the timeline and presence draw, not its maker's logo.
  it.effect('scene: a row an agent started wears its square face, glyph on its tone, instead of the maker mark; Who started it off brings the mark back', () =>
    Effect.gen(function* () {
      const byAgent = (id: string, agent: string): Thread => ({ ...thread(id, 2), createdBy: { id: agent, kind: 'agent', installation: null } })
      const s = yield* loadedScene([byAgent('rev', 'agent:reviewer'), byAgent('scout', 'agent:scout'), byAgent('old', 'agent:old')])
      const inRow = (row: string, part: string) => Locator.inside(Locator.attr('data-thread', row), Locator.attr('data-part', part))
      // Until the agents are resolved, each row keeps the mark it always had in its trail.
      s.expect(inRow('rev', 'row-model')).toHaveAttribute('data-tip', 'reviewer')
      s.subscription(
        Subscription.keyOf('creatorFaces', 'agent:old,agent:reviewer,agent:scout'),
        ThreadListMessage.ResolvedCreators({
          faces: {
            'agent:reviewer': {
              name: 'Reviewer',
              kind: 'agent',
              initials: 'RE',
              color: 'ink',
              avatar: null,
              agent: { identity: 'agent:reviewer@did:key:zLocal', handle: 'reviewer', glyph: 'search', tone: 2 },
            },
            'agent:scout': {
              name: 'Scout',
              kind: 'agent',
              initials: 'SC',
              color: 'ink',
              avatar: null,
              agent: { identity: 'agent:scout@did:key:zLocal', handle: 'scout', glyph: '', tone: null },
            },
            // An older server answers no `agent`: its row keeps the maker mark and draws no face.
            'agent:old': { name: 'Old', kind: 'agent', initials: 'OL', color: 'ink', avatar: null },
          },
        }),
      )
      const reviewer = inRow('rev', 'creator-face')
      s.expect(reviewer).toHaveAttribute('data-agent-identity', 'agent:reviewer@did:key:zLocal')
      s.expect(reviewer).toHaveAttribute('data-agent-glyph', 'search')
      s.expect(reviewer).toHaveAttribute('data-agent-tone', '2')
      s.expect(reviewer).toHaveAttribute('data-shape', 'square')
      s.expect(reviewer).toHaveAttribute('aria-label', 'Started by Reviewer')
      s.expect(Locator.inside(reviewer, Locator.attr('data-part', 'agent-glyph'))).toHaveCount(1)
      // No glyph: the name's letter, still in the square.
      s.expect(inRow('scout', 'creator-face')).toHaveAttribute('data-agent-glyph', 'letter')
      s.expect(inRow('scout', 'creator-face')).toHaveText('S')
      // The face says who: the trail no longer repeats it with the maker's logo.
      s.expect(inRow('rev', 'row-model')).toBeAbsent()
      s.expect(inRow('scout', 'row-model')).toBeAbsent()
      s.expect(inRow('old', 'creator-face')).toBeAbsent()
      s.expect(inRow('old', 'row-model')).toHaveAttribute('data-tip', 'old')
      // Display's Who started it off: no face, and the maker mark is back.
      listOption(s, 'display:creators')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.attr('data-part', 'creator-face')).toBeAbsent()
      s.expect(inRow('rev', 'row-model')).toHaveAttribute('data-tip', 'reviewer')
    }).pipe(Effect.scoped),
  )
})

describe('the thread list row names its model', () => {
  it.effect('scene: a row with a model shows its maker mark, its name only once Model names is on, and leaves its account to the card', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 1), thread('b', 1)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['a,b', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('a', false), model: 'opencode-go/deepseek-v4.1-flash', account: 'opencode-go-maxwell' }, fact('b', false)],
        }),
      )
      const modelOf = (id: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', 'row-model'))
      s.expect(modelOf('a')).toHaveAttribute('data-tip', false)
      // A routed model draws its route's mark, then its maker's.
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-provider', 'opencode'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-maker', 'deepseek'))).toExist()
      s.expect(modelOf('a')).toHaveText('')
      s.expect(Locator.attr('data-part', 'row-account')).toBeAbsent()
      s.expect(modelOf('b')).toBeAbsent()
      listOption(s, 'display:modelNames')
      s.resolve(RememberListDisplay, Component.noop)
      // The maker's logo says who made it: the name is the model's short one (owner 2026-12-20).
      s.expect(modelOf('a')).toHaveText('V4.1 Flash')
      s.expect(modelOf('b')).toBeAbsent()
    }),
  )

  it.effect('scene: Model logos off drops the maker mark, keeps the name while Model names is on, and with both off draws no model', () =>
    Effect.gen(function* () {
      const mirrored: Thread = { ...thread('cli', 2), createdBy: { id: 'agent:claude-code', kind: 'agent', installation: null } }
      const s = yield* loadedScene([thread('a', 1), mirrored], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['a,cli', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('a', false), model: 'anthropic/claude-opus-5-5' }, fact('cli', false)] }),
      )
      const modelOf = (id: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', 'row-model'))
      listOption(s, 'display:modelLogos')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.attr('data-maker')).toBeAbsent()
      s.expect(modelOf('cli')).toBeAbsent()
      listOption(s, 'display:modelNames')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(modelOf('a')).toHaveText('Opus 5.5')
      s.expect(Locator.attr('data-maker')).toBeAbsent()
      listOption(s, 'display:modelNames')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(modelOf('a')).toBeAbsent()
      listOption(s, 'display:modelLogos')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-maker', 'claude'))).toExist()
    }),
  )

  it.effect('scene: a row an agent started with no model of ours wears the agent’s logo, not its id beside the title', () =>
    Effect.gen(function* () {
      const mirrored: Thread = { ...thread('cli', 2), createdBy: { id: 'agent:claude-code', kind: 'agent', installation: null } }
      const s = yield* loadedScene([mirrored, thread('mine', 1)])
      s.expect(Locator.inside(Locator.attr('data-thread', 'cli'), Locator.attr('data-part', 'row-model'))).toHaveAttribute('data-tip', 'claude-code')
      s.expect(Locator.inside(Locator.attr('data-thread', 'cli'), Locator.attr('data-maker', 'claude'))).toExist()
      s.expect(Locator.attr('data-creator')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-thread', 'mine'), Locator.attr('data-part', 'row-model'))).toBeAbsent()
    }),
  )

  it.effect('scene: with Model names on, a row with no model of ours names the agent that made it, also one made over MCP', () =>
    Effect.gen(function* () {
      const mirrored: Thread = { ...thread('cli', 2), createdBy: { id: 'agent:claude-code', kind: 'agent', installation: null } }
      const delegated: Thread = { ...thread('mcp', 1), createdBy: { id: 'mcp:claude-code', kind: 'mcp', installation: null } }
      const s = yield* loadedScene([mirrored, delegated])
      const modelOf = (id: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', 'row-model'))
      s.expect(Locator.inside(Locator.attr('data-thread', 'mcp'), Locator.attr('data-maker', 'claude'))).toExist()
      listOption(s, 'display:modelNames')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(modelOf('cli')).toHaveText('Claude Code')
      s.expect(modelOf('mcp')).toHaveText('Claude Code')
    }),
  )

  it.effect('scene: Who started it hides the creator beside a row’s title', () =>
    Effect.gen(function* () {
      const bridged: Thread = { ...thread('mcp', 2), createdBy: { id: 'mcp:claude-code', kind: 'mcp', installation: 'laptop' } }
      const s = yield* loadedScene([bridged])
      s.expect(Locator.attr('data-creator', 'mcp:claude-code')).toExist()
      listOption(s, 'display:creators')
      s.expectExact(
        RememberListDisplay.make({
          display: { creators: false },
        }),
      ).resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.attr('data-creator')).toBeAbsent()
    }),
  )

  // Owner 2026-12-20: in a shared installation some people do not want the others' faces on their list. Display's People
  // turns off who is here on each row and Here now under the list; an item turned off is not drawn, so it reads nothing.
  it.effect('scene: Display › People turns off who is here on the rows and Here now under the list', () =>
    Effect.gen(function* () {
      const slotsBefore = slotSource()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(slotsBefore)))
      pageSlots.provide({
        ordered: slot => (slot === 'thread.row.badges' ? [{ id: 'presence.row-avatars' }] : slot === 'sidebar.sections' ? [{ id: 'presence.here-now' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      const s = yield* loadedScene([thread('a', 3)])
      s.expect(Locator.attr('data-slot-item', 'presence.row-avatars')).toExist()
      s.expect(Locator.attr('data-slot-item', 'presence.here-now')).toExist()
      listOption(s, 'display:presence')
      s.expectExact(
        RememberListDisplay.make({
          display: { presence: false },
        }),
      ).resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.attr('data-slot-item', 'presence.row-avatars')).toBeAbsent()
      s.expect(Locator.attr('data-slot-item', 'presence.here-now')).toExist()
      listOption(s, 'display:hereNow')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.attr('data-slot-item', 'presence.here-now')).toBeAbsent()
    }),
  )
})

describe('the row hover card', () => {
  // Owner 2026-12-15: resting on a sidebar row shows a card with the machine, model, account, turn, usage and project;
  // usage is read lazily once the card opens, and Escape closes it.
  it.effect('scene: resting on a row opens its card with facts and lazily read usage, and Escape closes it', () =>
    Effect.gen(function* () {
      yield* hoverIntent.loadPreviewCard
      const s = yield* loadedScene([thread('a', 3)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('hover-capable'), ThreadListMessage.HoverCapable({ yes: true }))
      s.subscription(
        Subscription.keyOf('facts', ['a', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            {
              ...fact('a', false),
              state: 'working',
              startedAt: 5_000,
              model: 'opencode-go/deepseek-v4.1-flash',
              account: 'opencode-go-maxwell',
            },
          ],
        }),
      )
      s.fire(Locator.attr('data-row-hover', 'a'), 'mouseenter')
      s.subscription(Subscription.keyOf('row-rest', 'a'), ThreadListMessage.RestedOnRow({ thread: 'a' }))
      s.expect(Locator.attr('data-row-card', 'a')).toExist()
      // The card is placed against the whole row (its anchor), past the sidebar's edge, not over the row's buttons.
      s.expect(Locator.attr('data-thread', 'a')).toHaveAttribute('id', 'row-a')
      s.expect(Locator.attr('data-row-card-line', 'model')).toHaveText('deepseek-v4.1-flash · opencode-go-maxwell')
      s.expect(Locator.inside(Locator.attr('data-row-card-line', 'model'), Locator.attr('data-maker', 'opencode'))).toExist()
      s.expect(Locator.attr('data-row-card-line', 'state')).toHaveText(/Running · 5s/u)
      s.expect(Locator.attr('data-row-card-line', 'state')).toHaveAttribute('data-tone', 'running')
      s.expect(Locator.attr('data-row-card-line', 'usage')).toHaveText('Reading usage…')
      s.expect(Locator.attr('data-row-card', 'a')).toHaveText(/^(?!.*F2 to rename)/su)
      s.expect(Locator.attr('id', 'select-a')).toHaveAttribute('data-tip', false)
      s.subscription(
        Subscription.keyOf('row-usage', ['a', '0:']),
        ThreadListMessage.LoadedRowUsage({ thread: 'a', usage: { turns: 2, steps: 5, tokens: 12_345, cacheHit: 81.4, costMicros: 420_000 } }),
      )
      s.expect(Locator.attr('data-row-card-line', 'usage')).toHaveText('2 turns · 5 steps · ≈$0.42 · 12K tok · 81% cached')
      // A turn on that row moves its figures, so the open card reads them again.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'a', state: 'running' } }))
      s.subscription(
        Subscription.keyOf('row-usage', ['a', '0:running']),
        ThreadListMessage.LoadedRowUsage({ thread: 'a', usage: { turns: 3, steps: 6, tokens: 12_345, cacheHit: 81.4, costMicros: 420_000 } }),
      )
      s.childEmit(PreviewCard, 'row-card', PreviewCardEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-row-card', 'a')).toBeAbsent()
    }),
  )

  // Owner 2026-12-17: the subagent lines a plugin draws inside the row's item are other threads; pointing at one opened
  // the parent's card. Only the row's own block listens for the pointer.
  it.effect('scene: the row item around the subagent lines does not listen for the pointer', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3)])
      s.subscription(Subscription.keyOf('hover-capable'), ThreadListMessage.HoverCapable({ yes: true }))
      assert.throws(() => s.fire(Locator.attr('data-thread', 'a'), 'mouseenter'), /nothing handles/u)
    }),
  )

  it.effect('scene: a touch-only device never opens a row card', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3)])
      s.fire(Locator.attr('data-row-hover', 'a'), 'mouseenter')
      s.expect(Locator.attr('data-row-card', 'a')).toBeAbsent()
    }),
  )

  it.effect('scene: the row the keyboard focuses opens its card too', () =>
    Effect.gen(function* () {
      yield* hoverIntent.loadPreviewCard
      const s = yield* loadedScene([thread('a', 3)])
      s.subscription(Subscription.keyOf('hover-capable'), ThreadListMessage.HoverCapable({ yes: true }))
      s.focus(Locator.attr('id', 'select-a'))
      s.subscription(Subscription.keyOf('row-rest', 'a'), ThreadListMessage.RestedOnRow({ thread: 'a' }))
      s.expect(Locator.attr('data-row-card', 'a')).toExist()
      s.blur(Locator.attr('id', 'select-a'))
      s.subscription(Subscription.keyOf('row-linger', 'a'), ThreadListMessage.ClosedRowCard())
      s.expect(Locator.attr('data-row-card', 'a')).toBeAbsent()
    }),
  )
})

describe('one hover card for every thread row (owner 2026-12-23)', () => {
  /** A lead whose row an item draws lines under, with a subagent of its page nested by the list itself. */
  const ledScene = (options: { readonly hover: boolean }) =>
    Effect.gen(function* () {
      yield* hoverIntent.loadPreviewCard
      const before = pageRegistry.of()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageRegistry.provide(before)))
      pageRegistry.provide({ ...before, hasItems: slot => slot === 'thread.row.children' })
      const slotsBefore = slotSource()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(slotsBefore)))
      pageSlots.provide({
        ordered: slot => (slot === 'thread.row.children' ? [{ id: 'delegation.row' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
      if (options.hover) s.subscription(Subscription.keyOf('hover-capable'), ThreadListMessage.HoverCapable({ yes: true }))
      s.subscription(
        Subscription.keyOf('facts', ['lead', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), state: 'working', subagents: 2 }] }),
      )
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({
          parent: 'lead',
          threads: [thread('nested', 2), thread('lined', 1)],
          next: null,
          facts: [
            { ...fact('nested', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            { ...fact('lined', false), state: 'working', parent: 'lead' },
          ],
        }),
      )
      const item = slotItemChild('thread.row.children', 'delegation.row', { threadId: 'lead', active: 'true' })
      const said = (event: IslandEvents) => s.childEmit(item, 'children:lead:delegation.row', event)
      said(IslandEvents.RowsDrawn({ ids: ['lined'] }))

      return { s, said }
    })

  const line = {
    id: 'lined',
    thread: 'lined',
    title: 'Audit the sidebar',
    task: 'Read every row and list what it hides',
    doing: 'Run rg data-tip',
    waitsFor: '',
    model: 'opencode-go/deepseek-v4.1-flash',
    account: 'opencode-go-maxwell',
    startedAt: 4_000,
    since: 4_000,
  }

  it.effect("a subagent's nested row opens the card by pointer, as its parent's does", () =>
    Effect.gen(function* () {
      const { s } = yield* ledScene({ hover: true })
      s.fire(Locator.attr('data-row-hover', 'nested'), 'mouseenter')
      s.subscription(Subscription.keyOf('row-rest', 'nested'), ThreadListMessage.RestedOnRow({ thread: 'nested' }))
      s.expect(Locator.attr('data-row-card', 'nested')).toExist()
      s.expect(Locator.attr('data-row-card-line', 'state')).toHaveText(/Running · Using Bash/u)
      s.fire(Locator.attr('data-row-hover', 'nested'), 'mouseleave')
      s.subscription(Subscription.keyOf('row-linger', 'nested'), ThreadListMessage.ClosedRowCard())
      s.expect(Locator.attr('data-row-card')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect("a subagent's nested row opens the card by keyboard alone, as its parent's does", () =>
    Effect.gen(function* () {
      const { s } = yield* ledScene({ hover: true })
      s.focus(Locator.attr('id', 'select-nested'))
      s.subscription(Subscription.keyOf('row-rest', 'nested'), ThreadListMessage.RestedOnRow({ thread: 'nested' }))
      s.expect(Locator.attr('data-row-card', 'nested')).toExist()
    }).pipe(Effect.scoped),
  )

  it.effect('a line another plugin draws under a row opens the same card, with its task and its step as it moves', () =>
    Effect.gen(function* () {
      const { s, said } = yield* ledScene({ hover: true })
      said(IslandEvents.RowHovered({ phase: 'on', row: line }))
      s.subscription(Subscription.keyOf('row-rest', 'lined'), ThreadListMessage.RestedOnRow({ thread: 'lined' }))
      s.expect(Locator.attr('data-row-card', 'lined')).toExist()
      s.expect(Locator.attr('data-part', 'row-card-title')).toHaveText('Audit the sidebar')
      s.expect(Locator.attr('data-row-card-line', 'task')).toHaveText('Read every row and list what it hides')
      s.expect(Locator.attr('data-row-card-line', 'state')).toHaveText('Running · Run rg data-tip · 6s')
      s.expect(Locator.attr('data-row-card-line', 'model')).toHaveText('deepseek-v4.1-flash · opencode-go-maxwell')
      s.expect(Locator.attr('data-row-card-line', 'usage')).toHaveText('Reading usage…')
      said(IslandEvents.RowHovered({ phase: 'changed', row: { ...line, doing: 'Edit thread-list.ts' } }))
      s.expect(Locator.attr('data-row-card-line', 'state')).toHaveText('Running · Edit thread-list.ts · 6s')
      said(IslandEvents.RowHovered({ phase: 'off', row: line }))
      s.subscription(Subscription.keyOf('row-linger', 'lined'), ThreadListMessage.ClosedRowCard())
      s.expect(Locator.attr('data-row-card')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('a row whose words the card cannot read opens none', () =>
    Effect.gen(function* () {
      const { s, said } = yield* ledScene({ hover: true })
      said(IslandEvents.RowHovered({ phase: 'on', row: { id: 'lined' } }))
      assert.isUndefined(s.subscriptions.find(key => key.startsWith('row-rest')))
      s.expect(Locator.attr('data-row-card')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('work with no thread of its own has a card too, and reads no usage', () =>
    Effect.gen(function* () {
      const { s, said } = yield* ledScene({ hover: true })
      said(IslandEvents.RowHovered({ phase: 'on', row: { ...line, id: 'call-1', thread: null, model: 'haiku', account: '' } }))
      s.subscription(Subscription.keyOf('row-rest', 'call-1'), ThreadListMessage.RestedOnRow({ thread: 'call-1' }))
      s.expect(Locator.attr('data-row-card', 'call-1')).toExist()
      s.expect(Locator.attr('data-row-card-line', 'model')).toHaveText('haiku')
      s.expect(Locator.attr('data-row-card-line', 'usage')).toBeAbsent()
      assert.isUndefined(s.subscriptions.find(key => key.startsWith('row-usage')))
    }).pipe(Effect.scoped),
  )

  it.effect("a row says nothing in a text tooltip of its own: title, state, model and age are the card's", () =>
    Effect.gen(function* () {
      const { s } = yield* ledScene({ hover: true })
      for (const id of ['lead', 'nested'])
        for (const part of ['row-title', 'row-glyph']) {
          const at = Locator.inside(Locator.attr('data-row-hover', id), Locator.attr('data-part', part))
          s.expect(at).toHaveAttribute('data-tip', false)
        }
    }).pipe(Effect.scoped),
  )

  it.effect("a finger's row menu starts with the card, on a nested row and on a line; a mouse's does not", () =>
    Effect.gen(function* () {
      const touch = yield* ledScene({ hover: false })
      touch.s.fire(Locator.attr('data-thread', 'nested'), 'contextmenu', { x: 0, y: 0 })
      touch.s
        .expect(Locator.inside(Locator.attr('data-row-menu-card', 'nested'), Locator.attr('data-row-card-line', 'state')))
        .toHaveText(/Running · Using Bash/u)
      touch.said(IslandEvents.RowMenuAsked({ id: 'lined', x: 0, y: 0 }))
      touch.s.expect(Locator.attr('data-row-menu-card', 'lined')).toExist()
      touch.s.expect(Locator.attr('data-row-menu-item', 'done')).toExist()
      touch.s.expect(Locator.attr('data-row-menu-item', 'rename')).toBeAbsent()
      const mouse = yield* ledScene({ hover: true })
      mouse.said(IslandEvents.RowMenuAsked({ id: 'lined', x: 40, y: 50 }))
      mouse.s.expect(Locator.attr('data-row-menu-item', 'done')).toExist()
      mouse.s.expect(Locator.attr('data-row-menu-card')).toBeAbsent()
    }).pipe(Effect.scoped),
  )
})

describe('the thread list empty drafts', () => {
  it.effect('scene: a live insertion becomes one draft on its facts and stays there across a reconnect', () =>
    Effect.gen(function* () {
      const sent = thread('sent', 1)
      const draft = thread('draft', 2)
      const s = yield* loadedScene([sent], { facts: 'pending' })
      const group = Locator.attr('data-extra-group', 'drafts')
      const row = Locator.attr('data-thread', draft.id)
      const expectOneDraft = () => {
        s.expect(group).toHaveCount(1)
        s.expect(Locator.inside(group, Locator.text('1'))).toExist()
        s.expect(Locator.inside(group, row)).toHaveCount(1)
        s.expect(row).toHaveCount(1)
        s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), row)).toBeAbsent()
      }
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: draft } }))
      s.expect(group).toBeAbsent()
      s.subscription(
        Subscription.keyOf('facts', ['draft,sent', 0]),
        ThreadListMessage.LoadedFacts({ facts: [fact('draft', false, true), fact('sent', false)] }),
      )
      s.click(Locator.inside(group, Locator.attr('aria-expanded')))
      s.resolve(RememberListFolds, Component.noop)
      expectOneDraft()
      const threads = [draft, sent]
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Snapshot', threads } }))
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: ['draft'], since: 'g:2' }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      expectOneDraft()
    }),
  )

  it.effect('scene: a page that names its empty threads draws a draft in Empty drafts on the first draw, under Earlier never', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      // The page is read before any fact: a thread nothing was sent in is already known to be a draft.
      s.resolve(
        LoadThreadsPage,
        ThreadListMessage.ReceivedPage({ threads: [thread('draft', 2), thread('sent', 1)], next: null, append: false, empty: ['draft'] }),
      )
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: {} }))
      // The first frame: the draft is counted in the folded group, not under Earlier; the sent thread waits for its facts.
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'draft'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'sent'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('aria-expanded', 'false'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.text('1'))).toExist()
      // Folded until opened: the group's own press shows the row there.
      s.expect(Locator.attr('data-thread', 'draft')).toBeAbsent()
      s.click(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('aria-expanded')))
      s.resolve(RememberListFolds, Component.noop)
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('data-thread', 'draft'))).toExist()
      // The facts arriving change nothing: they never placed the row, so nothing moves when they land.
      s.subscription(
        Subscription.keyOf('facts', ['draft,sent', 0]),
        ThreadListMessage.LoadedFacts({ facts: [fact('draft', false, true), fact('sent', false)] }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'draft'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('data-thread', 'draft'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'sent'))).toExist()
    }),
  )

  it.effect('scene: a thread with a running turn or an agent message is never drawn as an empty draft', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      s.resolve(
        LoadThreadsPage,
        ThreadListMessage.ReceivedPage({
          threads: [thread('running', 3), thread('answered', 2), thread('draft', 1)],
          next: null,
          append: false,
          empty: ['running', 'answered', 'draft'],
        }),
      )
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: {} }))
      s.subscription(
        Subscription.keyOf('facts', ['answered,draft,running', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('running', false, true), state: 'working', activity: 'Thinking' }, fact('answered', false), fact('draft', false, true)],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'running'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'answered'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.text('1'))).toExist()
      s.click(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('aria-expanded')))
      s.resolve(RememberListFolds, Component.noop)
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('data-thread', 'draft'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('data-thread', 'running'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('data-thread', 'answered'))).toBeAbsent()
    }),
  )

  it.effect('a refreshed page drops a thread that gained a message from Empty drafts', () =>
    Effect.gen(function* () {
      const s = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))
      s.resolve(
        LoadThreadsPage,
        ThreadListMessage.ReceivedPage({
          threads: [thread('a', 3), thread('b', 2), thread('c', 1)],
          next: 'cursor-1',
          append: false,
          empty: ['b'],
        }),
      )
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      assert.deepStrictEqual(s.model.empty, ['b'])
      // A later refresh re-reads the first page only (the second page stays loaded) and b now has messages.
      s.send(ThreadListMessage.Refresh())
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({
            threads: [thread('a', 4), thread('b', 3)],
            next: 'cursor-1',
            append: false,
            empty: [],
            refresh: true,
          }),
        )
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
        .check(current => assert.deepStrictEqual(current.model.empty, [], 'b left Empty drafts'))
    }),
  )

  it.effect('scene: a thread whose run waits on the person sits under Needs you, first, never under Earlier or Running', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('asks', 2), thread('works', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['asks,works', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('asks', false), state: 'waiting', activity: 'Waiting for you', waitingOn: 'question' },
            { ...fact('works', false), state: 'working', activity: 'Thinking' },
          ],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'asks'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.text('Needs you'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'asks'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'asks'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'works'))).toExist()
      // Answered: the turn runs again, so the row goes back to Running with the same facts until they are read again.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'asks', state: 'running' } }))
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'asks'))).toExist()
      s.expect(Locator.attr('data-section', 'needs-you')).toBeAbsent()
    }),
  )

  // Owner 2026-12-11: four-day-old threads sat under Idle, and the working row read like an idle one. Idle and Done are one
  // group now (Earlier): a settled row is told apart by its check, the working row by its accent dot under Running.
  it.effect('scene: a settled thread sits under Earlier with a done check, and a working row wears its state under Running', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('quiet', 1), thread('works', 2), thread('fresh', 3)])
      s.subscription(
        Subscription.keyOf('facts', ['fresh,quiet,works', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('quiet', false), settled: true }, { ...fact('works', false), state: 'working', activity: 'Thinking' }, fact('fresh', false)],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'quiet'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'fresh'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'quiet'), Locator.attr('data-part', 'row-glyph'))).toHaveAttribute('data-state', 'done')
      s.expect(Locator.inside(Locator.attr('data-thread', 'fresh'), Locator.attr('data-part', 'row-glyph'))).toHaveAttribute('data-state', 'idle')
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'works'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'works'), Locator.attr('data-state', 'working'))).toExist()
    }),
  )

  // Owner 2026-12-19: Idle held rows days old. `settled` is as of the facts' read, so a row that aged past the settle
  // delay while the list stayed open, or a paired server's row its older server answered no facts for, stayed under Idle.
  // Owner 2026-12-19, :7340: each turn step and each new row restarted the facts read, so 12 of 14 threads.facts calls were
  // cancelled before they answered, each asking for more rows than the last.
  it.effect('a change while threads.facts is being read waits for its answer, then reads what is still wanted', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 3), thread('b', 2)])
      const factsKey = () => s.subscriptions.find(key => key.startsWith('facts:')) ?? ''
      const reading = factsKey()
      assert.strictEqual(reading, Subscription.keyOf('facts', ['a,b', 0]))
      s.subscription(reading, ThreadListMessage.ReadingFacts({ wanted: 'a,b', version: 0 }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'b', state: 'running' } }))
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: thread('new', 50) } }))
      assert.strictEqual(factsKey(), reading, 'the read in flight keeps running')
      s.subscription(reading, ThreadListMessage.LoadedFacts({ facts: [fact('a', false), fact('b', false)] }))
      const again = Subscription.keyOf('facts', ['b,new', 0])
      assert.strictEqual(factsKey(), again, 'the row whose turn moved and the new row are read once more')
      s.subscription(again, ThreadListMessage.ReadingFacts({ wanted: 'b,new', version: 0 }))
      s.subscription(again, ThreadListMessage.LoadedFacts({ facts: [fact('b', false), fact('new', false)] }))
      assert.strictEqual(factsKey(), Subscription.keyOf('facts', ['', 0]), 'an answer for every wanted row reads nothing more')
    }),
  )

  it.effect('scene: a turn that ends while its own row is being read is read once more: the row does not stay at work', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 3), thread('b', 2)])
      const factsKey = () => s.subscriptions.find(key => key.startsWith('facts:')) ?? ''
      s.subscription(factsKey(), ThreadListMessage.ReadingFacts({ wanted: 'a,b', version: 0 }))
      s.subscription(factsKey(), ThreadListMessage.LoadedFacts({ facts: [fact('a', false), fact('b', false)] }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'b', state: 'running' } }))
      const reading = factsKey()
      s.subscription(reading, ThreadListMessage.ReadingFacts({ wanted: 'b', version: 0 }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'b', state: null } }))
      assert.strictEqual(factsKey(), reading, 'the read in flight keeps running')
      s.subscription(reading, ThreadListMessage.LoadedFacts({ facts: [{ ...fact('b', false), state: 'working' }] }))

      const again = factsKey()
      assert.notStrictEqual(again, reading, 'the same key would start no read: the ended one holds it')
      s.subscription(again, ThreadListMessage.ReadingFacts({ wanted: 'b', version: 0 }))
      s.subscription(again, ThreadListMessage.LoadedFacts({ facts: [fact('b', false)] }))
      assert.strictEqual(s.model.facts['b']?.state, 'idle', 'Running no longer counts it')
      assert.isTrue(factsKey().startsWith(Subscription.keyOf('facts', ['', 0])), 'nothing is wanted any more')
    }),
  )

  it.effect('scene: a facts read that failed is not asked again and again', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 3)])
      const factsKey = () => s.subscriptions.find(key => key.startsWith('facts:')) ?? ''
      const reading = factsKey()
      s.subscription(reading, ThreadListMessage.ReadingFacts({ wanted: 'a', version: 0 }))
      s.subscription(reading, ThreadListMessage.LoadedFacts({ facts: [] }))
      assert.strictEqual(factsKey(), reading, 'the ended read keeps its key, so no new one starts')
    }),
  )

  it.effect('scene: a row that ages past the settle delay while the list is open reads as done and reads its facts again', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('quiet', 6_000)])
      s.subscription(Subscription.keyOf('facts', ['quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('quiet', false)] }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, settleAfter: 5_000, sections: { idle: 1 } }) }),
      )
      const glyph = Locator.inside(Locator.attr('data-thread', 'quiet'), Locator.attr('data-part', 'row-glyph'))
      s.expect(glyph).toHaveAttribute('data-state', 'idle')
      s.subscription('clock', ThreadListMessage.Ticked({ now: 12_000 }))
      // Idle and Done both sit under Earlier: the row stays, its glyph reads done.
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'quiet'))).toExist()
      s.expect(glyph).toHaveAttribute('data-state', 'done')
      s.subscription(Subscription.keyOf('facts', ['quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('quiet', false), settled: true }] }))
    }),
  )

  // Live :7340 2026-12-21: one row aging read the facts of all 129 drawn rows again, in calls of 100 and 29.
  it.effect('scene: a row that ages past the settle delay reads its own facts again, not the rows that did not age', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('quiet', 6_000), thread('fresh', 11_000)])
      s.subscription(Subscription.keyOf('facts', ['fresh,quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('quiet', false), fact('fresh', false)] }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 2, settleAfter: 5_000, sections: { idle: 2 } }) }),
      )
      s.subscription('clock', ThreadListMessage.Ticked({ now: 12_000 }))
      s.subscription(Subscription.keyOf('facts', ['quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('quiet', false), settled: true }] }))
    }),
  )

  it.effect("scene: a paired server's row older than the settle delay reads as done when its server said nothing of it", () =>
    Effect.gen(function* () {
      const remote = 'server:lead/old'
      const s = yield* loadedScene([thread('fresh', 9_000), thread(remote, 1)])
      s.subscription(
        Subscription.keyOf('facts', [`fresh,${remote}`, 0]),
        ThreadListMessage.LoadedFacts({ facts: [fact('fresh', false), { ...fact(remote, false), host: 'lead' }] }),
      )
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, settleAfter: 5_000, sections: { idle: 1 } }) }),
      )
      s.expect(Locator.inside(Locator.attr('data-thread', 'fresh'), Locator.attr('data-part', 'row-glyph'))).toHaveAttribute('data-state', 'idle')
      s.expect(Locator.inside(Locator.attr('data-thread', remote), Locator.attr('data-part', 'row-glyph'))).toHaveAttribute('data-state', 'done')
    }),
  )

  // Owner 2026-12-19: after a reload Idle read 95 (rows 12 h to 23 h old), then Idle 6 and Done 54 once the slow facts
  // read answered. A row whose facts are not read yet is placed by its age as soon as the settle delay is known.
  it.effect('scene: a row past the settle delay is drawn under Earlier before its facts are read', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('fresh', 9_000), thread('old', 1)])
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 2, settleAfter: 5_000, sections: { idle: 1, done: 1 } }) }),
      )
      // Idle and Done both sit under Earlier, which counts nothing: neither row waits for its facts to be drawn there.
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'fresh'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'old'))).toExist()
    }),
  )

  // Owner 2026-12-15: past the hundredth loaded row no facts were read, so a settled thread stayed under Idle and a
  // subagent's thread was drawn as a root row.
  it.effect('scene: rows past the hundredth read their facts too: a settled one reads done, a subagent sits under its parent', () =>
    Effect.gen(function* () {
      const recent = Array.from({ length: 100 }, (_, index) => thread(`recent-${index}`, 1_000 - index))
      const threads = [...recent, thread('old-settled', 2), thread('old-sub', 1)]
      const s = yield* loadedScene(threads, { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', [
          threads
            .map(each => each.id)
            .sort()
            .join(','),
          0,
        ]),
        ThreadListMessage.LoadedFacts({
          facts: [
            ...recent.map(each => (each.id === 'recent-0' ? { ...fact(each.id, false), state: 'working' as const } : fact(each.id, false))),
            { ...fact('old-settled', false), settled: true },
            { ...fact('old-sub', false), state: 'working' as const, parent: 'recent-0' },
          ],
        }),
      )
      // Only its facts say the row is settled: its glyph reads done.
      s.expect(Locator.inside(Locator.attr('data-thread', 'old-settled'), Locator.attr('data-part', 'row-glyph'))).toHaveAttribute('data-state', 'done')
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'recent-99'))).toExist()
      // Only its facts name its parent: it is drawn under its running parent, one step in, never as a root row.
      s.expect(Locator.attr('data-thread', 'old-sub')).toHaveAttribute('data-child-of', 'recent-0')
    }),
  )

  // QA 2026-12-11 codex-b row I: the header said Failed while the sidebar drew the thread under Idle.
  it.effect('scene: a thread whose last turn failed sits under Needs you until it is marked done', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('broke', 2), thread('quiet', 1), thread('handled', 3)])
      s.subscription(
        Subscription.keyOf('facts', ['broke,handled,quiet', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('broke', false), state: 'failed' }, fact('quiet', false), { ...fact('handled', false), state: 'failed', done: true }],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'broke'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'broke'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'quiet'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'handled'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'handled'))).toExist()
    }),
  )

  // Owner 2026-12-15: a failed row's "Review" was a label inside the row's own button, so pressing it only opened the
  // thread the row already opens; the row had no visible way to clear it from Failed.
  it.effect('scene: a failed row offers Dismiss, which marks it done through threads.mark, and no Review label', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('broke', 2), thread('quiet', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['broke,quiet', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('broke', false), state: 'failed' }, fact('quiet', false)] }),
      )
      s.expect(Locator.attr('data-part', 'row-review')).toBeAbsent()
      s.expect(Locator.attr('data-row-dismiss', 'quiet')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-thread', 'broke'), Locator.text('Dismiss'))).toExist()
      s.click(Locator.attr('data-row-dismiss', 'broke'))
      s.expectExact(MarkThread.make({ threadId: 'broke', mark: 'done' })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'broke' }))
    }),
  )

  // Council round 5 (codex-ask13): the first paint said "Loading…" beside a live ask.
  // Owner 2026-12-24: grey rows for a minute while the facts read waited for one slow machine; the threads were there in 65 ms.
  it.effect('scene: a facts read that never answers still shows the threads, said to be not checked, with no count and no Loading…', () =>
    Effect.gen(function* () {
      globalThis.localStorage.clear()
      const s = yield* loadedScene([thread('asks', 2), thread('quiet', 1)], { facts: 'pending' })
      const unchecked = (id: string) => Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', id))
      s.expect(Locator.attr('data-threads-loading')).toBeAbsent()
      s.expect(Locator.text('Loading…')).toBeAbsent()
      s.expect(unchecked('asks')).toExist()
      s.expect(unchecked('quiet')).toExist()
      s.expect(Locator.inside(unchecked('asks'), Locator.attr('data-state', 'unchecked'))).toExist()
      s.expect(Locator.inside(unchecked('asks'), Locator.attr('data-part', 'creator-face-room'))).toExist()
      s.expect(Locator.attr('data-part', 'section-count')).toBeAbsent()
      s.expect(Locator.attr('id', 'threads')).toHaveAttribute('aria-busy', 'true')
      s.expect(Locator.attr('id', 'threads-more')).toBeAbsent()
      s.subscription(Subscription.keyOf('facts', ['asks,quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [] }))
      s.expect(Locator.attr('data-state', 'unchecked')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('aria-busy', 'true'), Locator.attr('data-thread', 'asks'))).toBeAbsent()
    }),
  )

  it.effect('scene: after a reload the Archived line holds its last known count until the counts are read', () =>
    Effect.gen(function* () {
      globalThis.localStorage.clear()
      yield* Stream.runDrain(LastArchived.remember(3))
      yield* Stream.runDrain(LastArchived.remember(null))
      const s = yield* loadedScene([thread('quiet', 1)], { facts: 'pending' })
      s.expect(Locator.attr('id', 'thread-archived')).toHaveText('Archived · 3')
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: { ...counts({ all: 1, sections: {} }), archived: 5 } }),
      )
      s.expect(Locator.attr('id', 'thread-archived')).toHaveText('Archived · 5')
      globalThis.localStorage.clear()
    }),
  )

  it.effect('scene: after a reload each thread stands where it last stood, said once to be last known, and only a new one is not checked', () =>
    Effect.gen(function* () {
      globalThis.localStorage.clear()
      yield* Stream.runDrain(rememberLastSections(JSON.stringify({ asks: 'needs-you', kept: 'pinned', works: 'active', quiet: 'idle', sub: 'child' })))
      const threads = [thread('fresh', 6), thread('asks', 5), thread('kept', 4), thread('works', 3), thread('quiet', 2), thread('sub', 1)]
      const s = yield* loadedScene(threads, { facts: 'pending' })
      const inSection = (section: string, id: string) => Locator.inside(Locator.attr('data-section', section), Locator.attr('data-thread', id))
      s.expect(inSection('needs-you', 'asks')).toExist()
      s.expect(inSection('running', 'works')).toExist()
      s.expect(inSection('earlier', 'quiet')).toExist()
      s.expect(inSection('earlier', 'fresh')).toExist()
      s.expect(Locator.attr('data-thread', 'sub')).toBeAbsent()
      // Every state is still to be read, so every row wears the same mark; only Pinned keeps its count.
      for (const id of ['fresh', 'asks', 'kept', 'works', 'quiet'])
        s.expect(Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-state', 'unchecked'))).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-pinned'), Locator.text('1'))).toExist()
      assert.strictEqual(Locator.all(s.root, Locator.attr('data-part', 'section-count')).length, 1)
      // Said once for the whole list, in its foot.
      s.expect(Locator.attr('data-part', 'list-checking')).toHaveText('Checking status…')
      assert.strictEqual(Locator.all(s.root, Locator.attr('data-part', 'list-checking')).length, 1)
      assert.deepStrictEqual(
        Locator.all(s.root, Locator.attr('data-section')).map(node => node.attrs?.['data-section']),
        ['needs-you', 'pinned', 'running', 'earlier'],
      )
      // The facts win over what was kept: one that finished since leaves Running.
      s.subscription(
        Subscription.keyOf('facts', ['asks,fresh,kept,quiet,sub,works', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('asks', false), state: 'waiting', activity: 'Waiting for you', waitingOn: 'question' },
            { ...fact('fresh', false), state: 'working', activity: 'Thinking' },
            { ...fact('kept', false), pinned: true },
            fact('works', false),
            fact('quiet', false),
            { ...fact('sub', false), parent: 'quiet' },
          ],
        }),
      )
      s.expect(inSection('needs-you', 'asks')).toExist()
      s.expect(inSection('running', 'fresh')).toExist()
      s.expect(inSection('earlier', 'works')).toExist()
      s.expect(Locator.attr('data-part', 'list-checking')).toBeAbsent()
      const kept = { fresh: 'active', asks: 'needs-you', kept: 'pinned', works: 'idle', quiet: 'idle', sub: 'child' }
      assert.include(s.subscriptions, Subscription.keyOf('last-sections', JSON.stringify(kept)))
      globalThis.localStorage.clear()
    }),
  )

  it.effect('scene: a row under Earlier is marked not checked until its facts are read, so a waiting run lands under Needs you (codex-ask10 #2)', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('asks', 2)], { facts: 'pending' })
      s.expect(Locator.inside(Locator.attr('data-thread', 'asks'), Locator.attr('data-state', 'unchecked'))).toExist()
      s.subscription(
        Subscription.keyOf('facts', ['asks', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('asks', false), state: 'waiting', activity: 'Waiting for you', waitingOn: 'question' }] }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'asks'))).toExist()
      s.expect(Locator.attr('data-section', 'earlier')).toBeAbsent()
    }),
  )

  it.effect('scene: a facts read that failed still draws the rows, under Earlier', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('quiet', 2)])
      s.subscription(Subscription.keyOf('facts', ['quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'quiet'))).toExist()
    }),
  )

  it.effect('scene: a pinned thread waiting on the person is counted under Needs you only, and every section counts its rows', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('asks', 2), thread('works', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['asks,works', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('asks', false), state: 'waiting', activity: 'Waiting for you', waitingOn: 'question', pinned: true },
            { ...fact('works', false), state: 'working', activity: 'Thinking' },
          ],
        }),
      )
      // The server counts the pinned one as pinned and only the other as working; its sections place them as the list does.
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({
          counts: counts({ all: 2, pinned: 1, working: 1, sections: { 'needs-you': 1, active: 1 }, runningThreads: [{ thread: 'works', ancestors: [] }] }),
        }),
      )
      s.expect(Locator.inside(Locator.attr('id', 'section-needs-you'), Locator.text('1'))).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-running'), Locator.text('1'))).toExist()
      s.expect(Locator.attr('data-section', 'pinned')).toBeAbsent()
      s.expect(Locator.attr('data-section', 'earlier')).toBeAbsent()
    }),
  )

  // Owner 2026-12-15: Idle 52 over 2 rows. The list took Idle as every thread minus the other sections, so the subagents and
  // empty drafts of the pages not loaded yet were counted in Idle. Each section's count is now `threads.counts`' own, and a
  // group that gathers several sections (Needs you: waiting and failed; Earlier: idle and done) draws their sum.
  it.effect(
    'scene: each group draws the sum of threads.counts’ counts for its sections, also over rows not loaded yet, never every thread minus the others',
    () =>
      Effect.gen(function* () {
        const s = yield* loadedScene([thread('works', 2), thread('quiet', 1)])
        s.subscription(
          Subscription.keyOf('facts', ['quiet,works', 0]),
          ThreadListMessage.LoadedFacts({ facts: [{ ...fact('works', false), state: 'working', activity: 'Thinking' }, fact('quiet', false)] }),
        )
        // 52 threads: 2 loaded rows, 17 done, 3 failed, and 30 subagents and empty drafts drawn in no section.
        s.subscription(
          Subscription.keyOf('counts', ['', '', '']),
          ThreadListMessage.LoadedCounts({
            counts: counts({
              all: 52,
              done: 17,
              working: 1,
              sections: { active: 1, waiting: 0, failed: 3, idle: 1, done: 17 },
              runningThreads: [{ thread: 'works', ancestors: [] }],
            }),
          }),
        )
        s.expect(Locator.inside(Locator.attr('id', 'section-running'), Locator.text('1'))).toExist()
        s.expect(Locator.inside(Locator.attr('id', 'section-needs-you'), Locator.text('3'))).toExist()
        // Earlier is the rest: the design counts only the groups that ask for attention.
        s.expect(Locator.inside(Locator.attr('id', 'section-earlier'), Locator.text('18'))).toBeAbsent()
        s.expect(Locator.attr('id', 'section-earlier')).toHaveText('Earlier')
      }),
  )

  // Owner 2026-12-20: a subagent two levels under a folded lead ran and drew nowhere: no Active section, no row.
  it.effect('a pinned parent keeps its twenty workers inside a manual fold', () =>
    Effect.gen(function* () {
      const workers = Array.from({ length: 20 }, (_, i) => thread(`worker-${i}`, 20 - i))
      const s = yield* loadedScene([thread('lead', 21), ...workers], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(key => key.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), pinned: true, subagents: workers.length },
            ...workers.map(({ id }) => ({ ...fact(id, false), state: 'working' as const, parent: 'lead' })),
          ],
        }),
      )
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({
          counts: counts({ all: 21, working: 20, sections: { pinned: 1 }, activeSubagents: workers.map(({ id }) => ({ thread: id, ancestors: ['lead'] })) }),
        }),
      )
      const header = Locator.attr('id', 'section-running')
      for (const folded of [true, false, true]) {
        s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
        s.expect(header).toBeAbsent()
        for (const { id } of workers) {
          const row = Locator.attr('data-thread', id)
          s.expect(row).toHaveCount(folded ? 0 : 1)
          if (!folded) s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), row)).toExist()
        }
      }
    }),
  )

  // Owner 2026-12-26: folding the lead drew it again as a row under Running, with its parents' names on a second line.
  it.effect('scene: a manual fold keeps a running grandchild inside and reopening restores its place', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([{ ...thread('lead', 2), title: 'Lead plan' }])
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'lead'))).toExist()
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({
          counts: counts({ all: 3, sections: { idle: 1 }, activeSubagents: [{ thread: 'grand', ancestors: ['lead', 'mid'] }] }),
        }),
      )
      s.subscription(
        Subscription.keyOf('active-subagents', 'grand,mid'),
        ThreadListMessage.LoadedActiveSubagents({
          threads: [
            { ...thread('grand', 1), title: 'Grand task' },
            { ...thread('mid', 1), title: 'Mid step' },
          ],
          gone: [],
        }),
      )
      s.subscription(
        s.subscriptions.find(key => key.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('grand', false), state: 'working', parent: 'mid' },
            { ...fact('mid', false), parent: 'lead' },
          ],
        }),
      )
      const lead = Locator.attr('data-thread', 'lead')
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), lead)).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-running'), Locator.text('1'))).toExist()
      s.expect(Locator.attr('data-thread', 'mid')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'grand')).toHaveAttribute('data-child-of', 'mid')
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'mid')).toBeAbsent()
      const grand = Locator.attr('data-thread', 'grand')
      s.expect(grand).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('id', 'section-running'), Locator.text('1'))).toExist()
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(grand).toHaveCount(1)
      s.expect(grand).toHaveAttribute('data-child-of', 'mid')
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(grand).toBeAbsent()
      s.expect(Locator.inside(lead, Locator.attr('data-part', 'row-detail'))).toHaveText('1 running')
    }),
  )

  // Owner 2026-12-21: usage › Tools counted `threads.get` in the hundreds an hour with no one clicking a row. The Active
  // section keys its read on the ids `threads.counts` names, so every counts push that named one more id closed that key
  // and restarted the read, cancelling every `threads.get` it had sent before any answered.
  it.effect('scene: a counts read naming one more active subagent keeps the read in flight, then asks only what is missing', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([{ ...thread('lead', 2), title: 'Lead plan' }])
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 3, sections: { idle: 1 }, activeSubagents: [{ thread: 'mid', ancestors: ['lead'] }] }) }),
      )
      assert.strictEqual(activeSubagentKey(s), Subscription.keyOf('active-subagents', 'mid'))
      s.subscription(Subscription.keyOf('active-subagents', 'mid'), ThreadListMessage.ReadingActiveSubagents({ ids: 'mid' }))
      // A turn starts a grandchild while that read runs: its key holds, so nothing it sent is cancelled.
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 4,
            sections: { idle: 1 },
            activeSubagents: [
              { thread: 'mid', ancestors: ['lead'] },
              { thread: 'grand', ancestors: ['lead', 'mid'] },
            ],
          }),
        }),
      )
      assert.strictEqual(activeSubagentKey(s), Subscription.keyOf('active-subagents', 'mid'), 'the read in flight holds its key')
      s.subscription(
        Subscription.keyOf('active-subagents', 'mid'),
        ThreadListMessage.LoadedActiveSubagents({ threads: [{ ...thread('mid', 1), title: 'Mid step' }], gone: [] }),
      )
      assert.strictEqual(activeSubagentKey(s), Subscription.keyOf('active-subagents', 'grand'), 'then only the id still missing')
    }),
  )

  // A thread purged while its subagent ran stayed in the key: every later counts push asked `threads.get` for it again, and
  // every answer was the same not found.
  it.effect('scene: an active subagent the server says is gone is not asked again by a later counts read', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 2)])
      const activeSubagents = [{ thread: 'purged', ancestors: ['lead'] }]
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 3, sections: { idle: 1 }, activeSubagents }) }),
      )
      assert.strictEqual(activeSubagentKey(s), Subscription.keyOf('active-subagents', 'purged'))
      s.subscription(Subscription.keyOf('active-subagents', 'purged'), ThreadListMessage.ReadingActiveSubagents({ ids: 'purged' }))
      s.subscription(Subscription.keyOf('active-subagents', 'purged'), ThreadListMessage.LoadedActiveSubagents({ threads: [], gone: ['purged'] }))
      assert.isUndefined(activeSubagentKey(s), 'the list asks nothing for a thread the server no longer has')
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 3, sections: { idle: 1 }, activeSubagents }) }),
      )
      assert.isUndefined(activeSubagentKey(s), 'a later counts read naming it again asks nothing')
    }),
  )

  // Access taken away (a `Removed` with no cursor). Planted fault: take the thread out of the pages only, and the row
  // Running read by itself stays drawn.
  it.effect('scene: an active subagent taken away leaves Running', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)])
      const running = (id: string) => Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', id))
      const activeSubagents = ['one', 'two'].map(id => ({ thread: id, ancestors: ['lead'] }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 3, sections: { idle: 1 }, activeSubagents }) }),
      )
      s.subscription(
        Subscription.keyOf('active-subagents', 'one,two'),
        ThreadListMessage.LoadedActiveSubagents({ threads: [thread('one', 2), thread('two', 1)], gone: [] }),
      )
      readAtWork(s, ['one', 'two'])
      s.expect(running('one')).toExist()
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'one' } }))
      s.expect(Locator.attr('data-thread', 'one')).toBeAbsent()
      s.expect(running('two')).toExist()
    }),
  )

  // Planted fault: draw what the read answers as it comes, and the thread taken away meanwhile is back in Running.
  it.effect('scene: an active subagent taken away while Running reads it stays out when the read answers', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)])
      const running = (id: string) => Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', id))
      const activeSubagents = ['one', 'two'].map(id => ({ thread: id, ancestors: ['lead'] }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 3, sections: { idle: 1 }, activeSubagents }) }),
      )
      const reading = Subscription.keyOf('active-subagents', 'one,two')
      s.subscription(reading, ThreadListMessage.ReadingActiveSubagents({ ids: 'one,two' }))
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'one' } }))
      s.subscription(reading, ThreadListMessage.LoadedActiveSubagents({ threads: [thread('one', 2), thread('two', 1)], gone: [] }))
      readAtWork(s, ['one', 'two'])
      s.expect(running('two')).toExist()
      s.expect(Locator.attr('data-thread', 'one')).toBeAbsent()
      // The next read asks after the removal: what it answers this person reads now. Planted fault: drop every thread
      // ever taken away, and one shared again never shows.
      s.subscription(
        Subscription.keyOf('active-subagents', 'one'),
        ThreadListMessage.LoadedActiveSubagents({ threads: [thread('one', 2)], gone: [], asked: 1 }),
      )
      s.expect(running('one')).toExist()
    }),
  )

  // Archived elsewhere: that `Removed` has a cursor, and this read has none to order the two by. Planted fault: count
  // only the removals without a cursor, and the archived subagent is back in Running.
  it.effect('scene: an active subagent archived while Running reads it stays out when the read answers', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)])
      const activeSubagents = ['one', 'two'].map(id => ({ thread: id, ancestors: ['lead'] }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 3, sections: { idle: 1 }, activeSubagents }) }),
      )
      const reading = Subscription.keyOf('active-subagents', 'one,two')
      s.subscription(reading, ThreadListMessage.ReadingActiveSubagents({ ids: 'one,two' }))
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'one', cursor: 'g:5' } }))
      s.subscription(reading, ThreadListMessage.LoadedActiveSubagents({ threads: [thread('one', 2), thread('two', 1)], gone: [] }))
      readAtWork(s, ['one', 'two'])
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'two'))).toExist()
      s.expect(Locator.attr('data-thread', 'one')).toBeAbsent()
    }),
  )

  // The page answers before the feed tells the archive it already holds. Planted fault: drop every change older than the
  // page, though Running read its rows apart from it, and the archived subagent stays there.
  it.effect('scene: an active subagent archived before a newer page leaves Running when the feed says so', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)])
      const running = (id: string) => Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', id))
      const activeSubagents = ['one', 'two'].map(id => ({ thread: id, ancestors: ['lead'] }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 3, sections: { idle: 1 }, activeSubagents }) }),
      )
      s.subscription(
        Subscription.keyOf('active-subagents', 'one,two'),
        ThreadListMessage.LoadedActiveSubagents({ threads: [thread('one', 2), thread('two', 1)], gone: [] }),
      )
      readAtWork(s, ['one', 'two'])
      relist(s, [thread('lead', 3)], 'g:6')
      s.expect(running('one')).toExist()
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'one', cursor: 'g:5' } }))
      s.expect(Locator.attr('data-thread', 'one')).toBeAbsent()
      s.expect(running('two')).toExist()
    }),
  )

  it.effect('scene: a section holding a row a live run moved there is drawn, also before threads.counts reads it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('cli', 2), thread('quiet', 1)])
      s.subscription(Subscription.keyOf('facts', ['cli,quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('cli', false), fact('quiet', false)] }))
      s.subscription(Subscription.keyOf('counts', ['', '', '']), ThreadListMessage.LoadedCounts({ counts: counts({ all: 2, sections: { idle: 2 } }) }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'cli', state: 'running' } }))
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'cli'))).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-running'), Locator.text('1'))).toExist()
    }),
  )

  it.effect("scene: a turn step reads that row's facts again, never the other rows'", () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3), thread('b', 2), thread('c', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['a,b,c', 0]),
        ThreadListMessage.LoadedFacts({ facts: [fact('a', false), fact('b', false), fact('c', false)] }),
      )
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'b', state: 'running' } }))
      s.subscription(Subscription.keyOf('facts', ['b', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('b', false), state: 'working' }] }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'b', state: null } }))
      s.subscription(Subscription.keyOf('facts', ['b', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('b', false)] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'b'))).toExist()
    }),
  )

  // QF1: the approval answer can be the last live update until the CLI tool returns.
  it.effect('scene: an approved CLI tool shows Working before and after the sidebar refreshes its facts', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('cli', 2), thread('quiet', 1)])
      const row = Locator.attr('data-thread', 'cli')
      const waiting = Locator.inside(Locator.attr('data-section', 'needs-you'), row)
      const running = Locator.inside(Locator.attr('data-section', 'running'), row)
      const chip = Locator.inside(row, Locator.attr('data-part', 'run-state'))
      const expectRunning = () => {
        s.expect(waiting).toBeAbsent()
        s.expect(running).toExist()
        s.expect(chip).toHaveAttribute('data-state', 'running')
        s.expect(chip).toHaveAttribute('aria-label', 'A turn is running')
      }
      const facts = Subscription.keyOf('facts', ['cli', 0])
      s.subscription(Subscription.keyOf('facts', ['cli,quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('cli', false), fact('quiet', false)] }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'cli', state: 'waiting' } }))
      s.subscription(facts, ThreadListMessage.LoadedFacts({ facts: [{ ...fact('cli', false), state: 'waiting', waitingOn: 'approval' }] }))
      s.expect(waiting).toExist()
      s.expect(chip).toHaveAttribute('aria-label', 'Waiting for you')

      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'cli', state: 'running' } }))
      expectRunning()
      s.subscription(facts, ThreadListMessage.LoadedFacts({ facts: [{ ...fact('cli', false), state: 'working', activity: 'Working' }] }))
      expectRunning()

      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'cli', state: null } }))
      // Without a live chip the last facts carry the row until the final read settles it.
      s.expect(chip).toBeAbsent()
      s.expect(waiting).toBeAbsent()
      s.expect(running).toExist()
      s.expect(Locator.inside(row, Locator.attr('data-part', 'row-glyph'))).toHaveAttribute('data-state', 'working')
      s.subscription(facts, ThreadListMessage.LoadedFacts({ facts: [fact('cli', false)] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), row)).toExist()
    }),
  )

  // Seen 2026-12-24 in the frames of the held-turn picture test: after Trust the row read running, Waits for you, running,
  // Waits for you, Finished, because a gap in the live state uncovered the facts read before the hold ended.
  it.effect('scene: a hold that is over never comes back from facts read before its run went on', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('strict', 2), thread('quiet', 1)])
      const held = { ...fact('strict', false), state: 'waiting' as const, waitingOn: 'held' }
      const waits = Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'strict'))
      const works = Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'strict'))
      const reading = Subscription.keyOf('facts', ['strict', 0])
      s.subscription(Subscription.keyOf('facts', ['quiet,strict', 0]), ThreadListMessage.LoadedFacts({ facts: [held, fact('quiet', false)] }))
      s.expect(waits).toExist()
      // Its facts are asked for again, and the run goes on before they answer.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'strict', state: null } }))
      s.subscription(reading, ThreadListMessage.ReadingFacts({ wanted: 'strict', version: 0 }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'strict', state: 'running' } }))
      s.expect(works).toExist()
      // The run's own event that the hold is over drops the live state for a moment, and the older answer comes in.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'strict', state: null } }))
      s.expect(waits).toBeAbsent()
      s.subscription(reading, ThreadListMessage.LoadedFacts({ facts: [held] }))
      s.expect(waits).toBeAbsent()
      // An answer asked for since is believed again: the run ended, or was held back once more.
      const again = Subscription.keyOf('facts', ['strict', 0, 1])
      s.subscription(again, ThreadListMessage.ReadingFacts({ wanted: 'strict', version: 0 }))
      s.subscription(again, ThreadListMessage.LoadedFacts({ facts: [held] }))
      s.expect(waits).toExist()
    }),
  )
})

describe('the thread list rows', () => {
  it.effect('scene: a rename field with an empty name stays open and says why Enter saves nothing', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      pick(s, 'a', 'rename')
      s.expect(Locator.attr('id', 'rename-a')).toExist()
      s.mounted(SelectRenameTitle)
      s.expect(Locator.attr('id', 'rename-a')).toHaveValue('a')
      s.type(Locator.attr('id', 'rename-a'), '   ')
      s.keydown(Locator.attr('id', 'rename-a'), 'Enter')
      s.expect(Locator.attr('id', 'rename-a')).toExist()
      s.expect(Locator.attr('id', 'rename-empty-a')).toExist()
      s.expect(HtmlLocator.role('alert')).toHaveText('A thread needs a title.')
    }),
  )

  it.effect('scene: Cmd/Ctrl-click and middle-click open a row in a background tab, Shift-click splits beside it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      const pointer = { button: 0, shift: false, ctrl: false, alt: false, meta: false, pointerType: 'mouse' }
      s.fire(Locator.attr('id', 'select-a'), 'click', { ...pointer, meta: true }).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'a', newTab: true, background: true } }),
      )
      s.fire(Locator.attr('id', 'select-a'), 'click', { ...pointer, ctrl: true }).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'a', newTab: true, background: true } }),
      )
      s.fire(Locator.attr('id', 'select-a'), 'pointerdown', { ...pointer, button: 1 }).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'a', newTab: true, background: true } }),
      )
      s.fire(Locator.attr('id', 'select-a'), 'click', { ...pointer, shift: true }).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'a', beside: true } }),
      )
    }),
  )

  it.effect('a thread waiting on a background job its CLI named says that name', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('bg', 1)])
      const waitReason = 'Run the unit tests and 1 more background job'
      s.subscription(
        Subscription.keyOf('facts', ['bg', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('bg', false), state: 'waiting', activity: 'Waiting', backgroundJobs: 2, waitReason }] }),
      )
      const badge = Locator.inside(Locator.attr('data-thread', 'bg'), Locator.attr('data-part', 'row-background-jobs'))
      s.expect(badge).toHaveAttribute('aria-label', `Waiting · ${waitReason}`)
    }),
  )

  it.effect('a thread waiting on its background jobs reads as waiting with the background-jobs icon and count', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('bg', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['bg', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('bg', false), state: 'waiting', activity: 'Waiting', backgroundJobs: 2 }] }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'bg'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'bg'), Locator.attr('data-part', 'row-glyph'))).toHaveAttribute('data-state', 'background')
      const badge = Locator.inside(Locator.attr('data-thread', 'bg'), Locator.attr('data-part', 'row-background-jobs'))
      s.expect(badge).toHaveText('2')
      s.expect(badge).toHaveAttribute('aria-label', 'Waiting · 2 background commands')
    }),
  )

  it.effect('scene: a double-click on a row keeps the thread open in its tab, and does not start a rename', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.fire(Locator.attr('id', 'select-a'), 'dblclick').emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'a' } }))
      s.expect(Locator.attr('id', 'rename-a')).toBeAbsent()
    }),
  )

  it.effect('scene: F2 renames in place, Finder and VS Code style: the glyph stays beside the field and Enter saves', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.keydown(Locator.attr('id', 'select-a'), 'F2')
      s.mounted(SelectRenameTitle)
      s.expect(Locator.attr('id', 'rename-a')).toHaveValue('a')
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-part', 'row-glyph'))).toExist()
      s.type(Locator.attr('id', 'rename-a'), 'Plan the launch')
      s.keydown(Locator.attr('id', 'rename-a'), 'Enter')
      s.resolve(RenameThread, ThreadListMessage.Renamed({ threadId: 'a', title: 'Plan the launch' }))
      s.expect(Locator.attr('id', 'rename-a')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-part', 'row-title'))).toHaveText('Plan the launch')
    }),
  )

  it.effect('scene: the row menu pins, marks done, snoozes with the configured presets and marks unread; hover Done is one press', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      for (const mark of ['pin', 'done', 'unread'] as const) {
        pick(s, 'a', mark)
        s.expectExact(MarkThread.make({ threadId: 'a', mark })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'a' }))
      }
      // The Snooze submenu's default presets: an hour from now, then tomorrow at 09:00 local time.
      const presets = resolveSnoozePresets(DEFAULT_SNOOZE_PRESETS, 10_000)
      for (const [index, preset] of presets.entries()) {
        pick(s, 'a', `snooze:${index}`)
        s.expectExact(MarkThread.make({ threadId: 'a', mark: 'snooze-preset', until: preset.snoozedUntil })).resolve(
          MarkThread,
          ThreadListMessage.Marked({ threadId: 'a' }),
        )
      }
      // The keys a focused row answers (DSH's P, E, H, U) still send the fixed marks.
      for (const [key, mark] of [
        ['p', 'pin'],
        ['e', 'done'],
        ['h', 'snooze-hour'],
        ['u', 'unread'],
      ] as const) {
        s.keydown(Locator.attr('id', 'select-a'), key)
        s.expectExact(MarkThread.make({ threadId: 'a', mark })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'a' }))
      }
      // Hover Done is the same mark in one press.
      s.click(Locator.attr('data-row-done', 'a'))
      s.expectExact(MarkThread.make({ threadId: 'a', mark: 'done' })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'a' }))
      pick(s, 'a', 'copy-link')
      s.expectExact(CopyLink.make({ threadId: 'a' })).resolve(CopyLink, ThreadListMessage.CopiedLink({ copied: true }))
    }),
  )

  it.effect('scene: the Snooze submenu lists the configured presets (later today, tomorrow, next week) and picks one', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      const presets: ReadonlyArray<SnoozePreset> = [
        { kind: 'after', minutes: 60 },
        { kind: 'after', minutes: 180 },
        { kind: 'at', day: 'today', time: '18:00' },
        { kind: 'at', day: 'tomorrow', time: '09:00' },
        { kind: 'at', day: 'monday', time: '09:00' },
      ]
      s.subscription('snooze-presets', ThreadListMessage.LoadedSnoozePresets({ presets: [...presets] }))
      const resolved = resolveSnoozePresets(presets, 10_000)
      s.click(Locator.attr('data-row-actions', 'a'))
      for (const [index, preset] of resolved.entries()) {
        const label = preset.whenLabel === '' ? preset.label : `${preset.label} ${preset.whenLabel}`
        s.expect(Locator.attr('data-row-menu-item', `snooze:${index}`)).toHaveText(label)
      }
      const picked = resolved.find(preset => preset.id === 'at:monday:09:00')
      assert.isDefined(picked)
      const index = resolved.findIndex(preset => preset.id === 'at:monday:09:00')
      s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: `snooze:${index}` }))
      s.expectExact(MarkThread.make({ threadId: 'a', mark: 'snooze-preset', until: picked?.snoozedUntil ?? -1 })).resolve(
        MarkThread,
        ThreadListMessage.Marked({ threadId: 'a' }),
      )
    }),
  )

  it.effect('scene: Unpin thread shows at once in the list, while threads.mark is still in flight, and reconciles on its answer', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.subscription(Subscription.keyOf('facts', ['a', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('a', false), pinned: true }] }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, pinned: 1, sections: { pinned: 1 } }) }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'a'))).toExist()
      s.click(Locator.attr('data-row-actions', 'a'))
      s.expect(Locator.attr('data-row-menu-item', 'unpin')).toHaveText(/Unpin thread/u)
      s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'unpin' }))
      // No resolve yet: the row has already left Pinned and its count moved, not a minute later.
      s.expect(Locator.attr('data-section', 'pinned')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'a'))).toExist()
      s.expectExact(MarkThread.make({ threadId: 'a', mark: 'unpin' })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'a', mark: 'unpin' }))
      s.subscription(Subscription.keyOf('facts', ['a', 1]), ThreadListMessage.LoadedFacts({ facts: [fact('a', false)] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'a'))).toExist()
    }),
  )

  // Owner 2026-12-18: a right click on a row opens its menu at the mouse (a desktop context menu); the context-menu key,
  // which reports no pointer (0, 0), and the row's ⋯ hang it under the ⋯.
  it.effect("scene: a right click opens the row menu at the pointer, the context-menu key under the row's ⋯", () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      const row = Locator.attr('data-thread', 'a')
      s.fire(row, 'contextmenu', { x: 90, y: 260 })
      s.expect(row).toHaveAttribute('data-open', 'true')
      s.expect(row).toHaveAttribute('data-menu-point', '90,260')
      s.fire(row, 'contextmenu', { x: 90, y: 260 })
      s.expect(row).toHaveAttribute('data-open', 'false')
      s.fire(row, 'contextmenu', { x: 0, y: 0 })
      s.expect(row).toHaveAttribute('data-open', 'true')
      assert.isUndefined(s.current.get(row).attrs?.['data-menu-point'], 'no pointer: under the ⋯')
      s.click(Locator.attr('data-row-actions', 'a'))
      s.click(Locator.attr('data-row-actions', 'a'))
      s.expect(row).toHaveAttribute('data-open', 'true')
      assert.isUndefined(s.current.get(row).attrs?.['data-menu-point'], 'the ⋯: under the ⋯')
    }),
  )

  it.effect('scene: a failed unpin puts the row back in Pinned at once and names the failure', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.subscription(Subscription.keyOf('facts', ['a', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('a', false), pinned: true }] }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, pinned: 1, sections: { pinned: 1 } }) }),
      )
      pick(s, 'a', 'unpin')
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'a'))).toExist()
      s.resolve(MarkThread, ThreadListMessage.MarkFailed({ threadId: 'a', mark: 'unpin', message: 'Could not mark the thread: offline' }))
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'a'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'a'))).toBeAbsent()
    }),
  )

  it.effect('scene: Mark all read empties the Unread preset at the press; a refused write puts the rows back and says why (owner 2026-12-19)', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      s.subscription(Subscription.keyOf('facts', ['a,b', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('a', true), fact('b', true)] }))
      listOption(s, 'filter:unread')
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      listOption(s, 'read-all')
      // No resolve yet: the rows left the Unread preset at the press.
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'b')).toBeAbsent()
      s.expectExact(MarkAllRead.make({ project: '' })).resolve(
        MarkAllRead,
        ThreadListMessage.MarkAllReadFailed({ message: 'Could not mark the threads read: offline' }),
      )
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      s.expect(Locator.attr('data-thread', 'b')).toExist()
      s.expect(Locator.attr('id', 'thread-list-error')).toHaveText(/offline/u)
      listOption(s, 'read-all')
      s.resolve(MarkAllRead, ThreadListMessage.MarkedAllRead())
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'b')).toBeAbsent()
    }),
  )

  it.effect("scene: a pin toggled from a thread tab's own menu moves the row at once and reconciles", () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.subscription(Subscription.keyOf('facts', ['a', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('a', false)] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'a'))).toExist()
      const guess = { _tag: 'Marked', threadId: 'a', mark: { pinned: true } } as const
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'guessed', at: 0 } }))
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'a'))).toExist()
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'held', at: 0 } }))
      s.subscription(Subscription.keyOf('facts', ['a', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('a', false), pinned: true }] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'a'))).toExist()
    }),
  )

  // Fault: treating the end of a refused mark like a kept one, which leaves the row in Pinned.
  it.effect('scene: a pin refused in another view puts the row back', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.subscription(Subscription.keyOf('facts', ['a', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('a', false)] }))
      const guess = { _tag: 'Marked', threadId: 'a', mark: { pinned: true } } as const
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'guessed', at: 0 } }))
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'refused', at: 0 } }))
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'a'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'a'))).toBeAbsent()
    }),
  )

  // Fault: writing the guess into the rows: the refusal then has no server title to go back to.
  it.effect('scene: a rename pressed in another view shows at once, and a refusal brings the old title back', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      const row = Locator.attr('data-thread', 'a')
      const guess = { _tag: 'Renamed', threadId: 'a', title: 'Ship the login' } as const
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'guessed', at: 0 } }))
      s.expect(Locator.inside(row, Locator.text('Ship the login'))).toExist()
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'refused', at: 0 } }))
      s.expect(Locator.inside(row, Locator.text('Ship the login'))).toBeAbsent()
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 2, guess, step: 'guessed', at: 0 } }))
      // Held and no feed event yet: the title must not blink back to the old one.
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 2, guess, step: 'held', at: 9 } }))
      s.expect(Locator.inside(row, Locator.text('Ship the login'))).toExist()
    }),
  )

  // Fault: waiting for the feed's removal, or dropping the row for good on a press the server refuses.
  it.effect('scene: an archive pressed in another view leaves at once, comes back when refused and stays away when held', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      const guess = { _tag: 'Archived', threadId: 'a' } as const
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'guessed', at: 0 } }))
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'b')).toExist()
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'refused', at: 0 } }))
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 2, guess, step: 'guessed', at: 0 } }))
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 2, guess, step: 'held', at: 9 } }))
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
    }),
  )

  // Fault: leaving the other list's rows unread until its next facts read.
  it.effect('scene: Mark all read pressed in another list empties the Unread preset here, and a refusal refills it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      s.subscription(Subscription.keyOf('facts', ['a,b', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('a', true), fact('b', true)] }))
      listOption(s, 'filter:unread')
      const guess = { _tag: 'ReadAll', project: '' } as const
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'guessed', at: 0 } }))
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'b')).toBeAbsent()
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'refused', at: 0 } }))
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      s.expect(Locator.attr('data-thread', 'b')).toExist()
    }),
  )

  // Fault: taking this list's own press a second time from the page. The row to go back to is then the pinned one, and a
  // refused pin stays in Pinned.
  it.effect("scene: the list's own pin, heard back from the page, still goes back when the server refuses it", () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      const row = (section: string) => Locator.inside(Locator.attr('data-section', section), Locator.attr('data-thread', 'a'))
      s.subscription(Subscription.keyOf('facts', ['a', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('a', false)] }))
      pick(s, 'a', 'pin')
      // The page tells of the press while `threads.mark` is still on its way.
      s.keepPending(MarkThread)
      const guess = { _tag: 'Marked', threadId: 'a', mark: { pinned: true } } as const
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'guessed', at: 0 } }))
      s.expect(row('pinned')).toExist()
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'refused', at: 0 } }))
      s.resolve(MarkThread, ThreadListMessage.MarkFailed({ threadId: 'a', mark: 'pin', message: 'Could not mark the thread: offline' }))
      s.expect(row('earlier')).toExist()
      s.expect(row('pinned')).toBeAbsent()
    }),
  )

  // Access taken away (a `Removed` with no cursor) while the server searches. Planted fault: draw the hits as they come,
  // and the thread is back in the results.
  it.effect('scene: a thread taken away while a search runs stays out of its hits', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      const hits = ['a', 'b'].map(id => ({ thread: thread(id, 2), snippet: 'plan', matches: 1 }))
      s.type(Locator.attr('id', 'thread-search'), 'plan')
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'a' } }))
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits }))
      s.expect(hit('b')).toExist()
      s.expect(hit('a')).toBeAbsent()
      // Searched again after the removal: what it finds this person reads now. Planted fault: leave `asked` out of the
      // search, and a thread shared again is never found.
      s.type(Locator.attr('id', 'thread-search'), 'plans')
      s.expectExact(SearchThreads.make({ query: 'plans', asked: 1 })).resolve(SearchThreads, ThreadListMessage.FoundHits({ hits, asked: 1 }))
      s.expect(hit('a')).toExist()
    }),
  )

  // Archived elsewhere while the server searches (a `Removed` with a cursor). Planted fault: count only the removals
  // without one, and the hit draws the thread as it was before the archive.
  it.effect('scene: a thread archived while a search runs stays out of its hits', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      const hits = ['a', 'b'].map(id => ({ thread: thread(id, 2), snippet: 'plan', matches: 1 }))
      s.type(Locator.attr('id', 'thread-search'), 'plan')
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'a', cursor: 'g:5' } }))
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits }))
      s.expect(hit('b')).toExist()
      s.expect(hit('a')).toBeAbsent()
    }),
  )

  // The page answers before the feed tells the archive it already holds. Planted faults: drop every change older than the
  // page, and the hit of the archived thread stays; apply it whatever the page says, and a thread restored since leaves.
  it.effect('scene: a thread archived before a newer page leaves the hits, unless that page lists it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      const hits = ['a', 'b'].map(id => ({ thread: thread(id, 2), snippet: 'plan', matches: 1 }))
      s.type(Locator.attr('id', 'thread-search'), 'plan')
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits }))
      relist(s, [thread('b', 1)], 'g:6')
      s.expect(hit('a')).toExist()
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'b', cursor: 'g:4' } }))
      s.expect(hit('b')).toExist()
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'a', cursor: 'g:5' } }))
      s.expect(hit('a')).toBeAbsent()
      s.expect(hit('b')).toExist()
    }),
  )

  // Archived on this page: the server answered, its `Removed` is still on its way. Planted fault: take the row out
  // without telling the feed, and a page or a search asked for before the archive draws it again until the event comes.
  it.effect('scene: a thread archived here stays out of a page and a search asked for before', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      const guess = { _tag: 'Archived', threadId: 'a' } as const
      const hits = ['a', 'b'].map(id => ({ thread: thread(id, 2), snippet: 'plan', matches: 1 }))
      s.type(Locator.attr('id', 'thread-search'), 'plan')
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Snapshot', threads: [] } }))
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'held', at: 9 } }))
      s.resolve(
        LoadThreadsPage,
        ThreadListMessage.ReceivedPage({ threads: [thread('a', 2), thread('b', 1)], next: null, append: false, empty: [], since: 'g:4' }),
      )
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits }))
      s.expect(hit('b')).toExist()
      s.expect(hit('a')).toBeAbsent()
      // The page, once the search is cleared.
      s.type(Locator.attr('id', 'thread-search'), '')
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('data-thread', 'b')).toExist()
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
    }),
  )

  // Planted fault: draw a page's rows alone, and the thread made while it was on its way is gone until it changes.
  it.effect('scene: a thread created after a late page was read stays', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Snapshot', threads: [] } }))
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: thread('new', 3), cursor: 'g:5' } }))
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('a', 2)], next: null, append: false, empty: [], since: 'g:4' }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      s.expect(Locator.attr('data-thread', 'new')).toExist()
    }),
  )

  // Planted fault: leave `asked` out after a purge, and the page read right after it counts as asked for before.
  it.effect('a purge confirmed here is a removal the next page is asked for after', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2), thread('b', 1)])
      s.send(ThreadListMessage.Purged({ threadId: 'a', purged: ['a'], reason: '', forksLeft: 0 }))
        .expectExact(LoadThreadsPage.make({ append: false, asked: 1 }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 1)], next: null, append: false, empty: [], asked: 1 }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    }),
  )

  it.effect('scene: a search with no hit offers Clear search, which empties the field', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.type(Locator.attr('id', 'thread-search'), 'nothing-matches')
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [] }))
      s.expect(Locator.text('No threads found.')).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Clear search' })).toExist()
      s.click(HtmlLocator.role('button', { name: 'Clear search' }))
      s.expect(Locator.attr('id', 'thread-search')).toHaveValue('')
    }),
  )

  it.effect('scene: marks a thread from another installation, and leaves a local row as it was', () =>
    Effect.gen(function* () {
      const remote = 'notre://peer/thread-9'
      const s = yield* loadedScene([thread('a', 2), thread(remote, 1)])
      const localRow = Locator.attr('data-thread', 'a')
      const remoteRow = Locator.attr('data-thread', remote)
      const marker = HtmlLocator.label('On another installation')
      s.expect(localRow).toExist()
      s.expect(remoteRow).toExist()
      // The marker sits beside the title, never instead of it: the row is still the thread's own name and actions.
      s.expect(Locator.inside(remoteRow, Locator.text(remote))).toExist()
      s.expect(Locator.inside(remoteRow, marker)).toExist()
      s.expect(Locator.inside(remoteRow, marker)).toHaveText('remote')
      // A thread this installation hosts wears nothing, so the marker means exactly one thing.
      s.expect(Locator.inside(localRow, marker)).toBeAbsent()
      // The actions are the same on both rows: a remote row opens, renames and archives like a local one.
      s.expect(HtmlLocator.role('button', { name: `Thread actions for ${remote}` })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Thread actions for a' })).toExist()
    }),
  )

  it.effect('scene: the row of the thread the shell shows reads as current', () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => shellChannel.publish({ activeThreadId: '', openThreadIds: [] })))
      shellChannel.publish({ activeThreadId: 'a', openThreadIds: [] })
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      s.expect(Locator.attr('aria-current', 'page')).toExist()
    }),
  )
})

/**
 * Inspiration 13: Paseo's batch affordance without a new domain operation. A component-local selection mode, one
 * existing `threads.archive` call per picked row, the rows it archived folding into one stack, and one notice that
 * restores exactly the rows that succeeded.
 */
describe('the thread list archives a selection', () => {
  const count = Locator.attr('id', 'selection-count')
  const pick = (title: string) => HtmlLocator.role('checkbox', { name: `Select ${title}` })
  const row = (id: string) => Locator.attr('data-thread', id)

  it('counts nested selections once, plus own turns and background commands, and skips quiet threads', () => {
    const ids = new Set(['lead', 'mid', 'leaf'])
    const activeSubagents = [{ thread: 'leaf', ancestors: ['lead', 'mid'] }]
    const subagents = ['lead', 'mid'].map(thread => ({ thread, working: 1, asks: 0, inLine: 0, waiting: 0 }))
    const quiet = { activeSubagents: [], subagents: [] }
    assert.strictEqual(DoneCheck.words(ids, quiet, [fact('lead', false)]), '')
    assert.strictEqual(DoneCheck.words(ids, quiet, [{ ...fact('lead', false), jobs: 1 }]), '1 background command is still running.')
    assert.strictEqual(
      DoneCheck.words(ids, { activeSubagents, subagents }, [
        { ...fact('lead', false), state: 'working', jobs: 1 },
        { ...fact('mid', false), backgroundJobs: 2 },
        { ...fact('leaf', false), state: 'working' },
      ]),
      '1 turn, 1 subagent, 3 background commands are still running.',
    )
  })

  it.effect('keeps visible rows picked while their first status read is in flight and when it answers', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3), thread('b', 2)], { facts: 'pending' })
      s.expect(Locator.attr('data-part', 'list-checking')).toHaveText('Checking status…')
      s.click(Locator.attr('id', 'thread-select-start')).click(pick('a')).click(pick('b'))
      s.expect(count).toHaveText('2 selected')
      s.subscription(Subscription.keyOf('facts', ['a,b', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('a', false), fact('b', false)] }))
      s.expect(count).toHaveText('2 selected')
    }),
  )

  for (const action of ['archive', 'done'] as const) {
    it.effect(`${action} checks pending rows and sends only the idle one`, () =>
      Effect.gen(function* () {
        const threadIds = ['busy', 'waiting', 'missing', 'quiet']
        const s = yield* loadedScene(
          threadIds.map((id, index) => thread(id, 4 - index)),
          { facts: 'pending' },
        )
        s.click(Locator.attr('id', 'thread-select-start'))
        for (const id of threadIds) s.click(pick(id))
        s.click(Locator.attr('id', `${action}-selected`))
          .expectExact(CheckSelection.make({ action, threadIds, missing: threadIds }))
          .resolve(
            CheckSelection,
            ThreadListMessage.CheckedSelection({
              action,
              threadIds,
              facts: [{ ...fact('busy', false), state: 'working' }, { ...fact('waiting', false), state: 'waiting' }, fact('quiet', false)],
            }),
          )
        s.expect(Locator.attr('id', 'selection-error')).toHaveText(
          'busy is working. waiting is waiting. Could not check status for missing. Left selected. Retry later.',
        )
        if (action === 'archive') {
          s.expectExact(ArchiveSelected.make({ threadIds: ['quiet'] })).resolve(
            ArchiveSelected,
            ThreadListMessage.ArchivedSelected({ archived: [], refusedThreadId: 'quiet', refusedReason: 'Thread not found' }),
          )
        } else {
          s.expectExact(MarkThread.make({ threadId: 'quiet', mark: 'done', selection: ['quiet'] })).resolve(
            MarkThread,
            ThreadListMessage.FinishedSelection({ threads: ['quiet'] }),
          )
          s.expect(count).toHaveText('3 selected')
        }
      }),
    )
  }

  it.effect('checks the entire selection once and keeps it on cancellation', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3), thread('b', 2)])
      s.click(Locator.attr('id', 'thread-select-start')).click(pick('a')).click(pick('b'))
      s.click(Locator.attr('id', 'done-selected'))
        .resolve(CheckSelection, ThreadListMessage.CheckedSelection({ action: 'done', threadIds: ['a', 'b'], facts: [fact('a', false), fact('b', false)] }))
        .expectExact(MarkThread.make({ threadId: 'a', mark: 'done', selection: ['a', 'b'] }))
        .resolve(MarkThread, ThreadListMessage.RemoteMarked())
      s.expect(count).toHaveText('2 selected')
    }),
  )

  it.effect('scene: offers a selection mode with one accessible checkbox per drawn row, and only the rows agree', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3), thread('b', 2), thread('c', 1)])
      s.click(Locator.attr('id', 'thread-select-start'))
      s.expect(Locator.attr('id', 'thread-select')).toHaveAttribute('aria-pressed', 'true')
      for (const title of ['a', 'b', 'c']) s.expect(pick(title)).toExist()
      s.click(pick('a')).expect(pick('a')).toBeChecked().expect(pick('b')).toBeChecked(false).expect(count).toHaveText('1 selected')
      // Picking the same row again drops it: the checkbox is the whole state, not a one-way switch.
      s.click(pick('a')).expect(count).toHaveText('Select threads')
      // Leaving the mode forgets the picks and the checkboxes.
      s.click(pick('b')).click(Locator.attr('id', 'thread-select'))
      s.expect(Locator.attr('id', 'thread-select')).toBeAbsent()
      s.expect(count).toBeAbsent()
    }),
  )

  // Owner, 2026-12-18: pressing Select threads made the button vanish, so the toolbar jumped and the way out moved.
  it.effect('scene: Select threads stays in the toolbar, pressed, and a second press leaves the mode', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3), thread('b', 2)])
      const start = Locator.attr('id', 'thread-select-start')
      s.expect(start).toHaveAttribute('aria-pressed', 'false')
      s.click(start)
      s.expect(start).toHaveAttribute('aria-pressed', 'true')
      s.expect(count).toHaveText('Select threads')
      s.click(start)
      s.expect(start).toHaveAttribute('aria-pressed', 'false')
      s.expect(count).toBeAbsent()
    }),
  )

  it.effect('scene: folds the rows a batch archived into one stack, then says the count once with their Undo', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3), thread('b', 2), thread('c', 1)])
      const raised = raisedToasts()
      s.click(Locator.attr('id', 'thread-select-start'))
      s.click(pick('a'))
        .click(pick('c'))
        .expect(count)
        .toHaveText('2 selected')
        // The explicit action carries the two picked ids, in the order the list drew them, and nothing else.
        .click(Locator.attr('id', 'archive-selected'))
        .resolve(CheckSelection, ThreadListMessage.CheckedSelection({ action: 'archive', threadIds: ['a', 'c'], facts: [fact('a', false), fact('c', false)] }))
        .expectExact(ArchiveSelected.make({ threadIds: ['a', 'c'] }))
        // `threads.archive` refuses the second row (`ThreadNotFound`): the batch reports it instead of pretending.
        .resolve(ArchiveSelected, ThreadListMessage.ArchivedSelected({ archived: ['a'], refusedThreadId: 'c', refusedReason: 'ThreadNotFound: no thread c' }))
      // The count is said with the answer, not after the fold: the list may close while the rows fold, and the person
      // still hears what went and still has its Undo.
      assert.deepStrictEqual(
        raised.seen.map(toast => toast.message),
        ['1 thread archived, but “c” could not be: ThreadNotFound: no thread c'],
        'the notice comes with the answer, while the rows still wait for their fold',
      )
      // The pointer that pressed is still on the list: the fold's end takes the row away all the same.
      s.mounted(RowPrefetch, ThreadListMessage.ListHeld({ held: true }))
      s
        // The row that went folds into the stack first: it is still drawn, marked with its place in the pile, while the
        // refused one stays picked.
        .expectExact(FoldRows.make({ millis: DragBand.foldMillis() }))
        .expect(row('a'))
        .toExist()
        .expect(row('a'))
        .toHaveAttribute('data-folding', '')
        .expect(count)
        .toHaveText('1 selected')
        .resolve(FoldRows, ThreadListMessage.RowsFolded())
        .expect(row('a'))
        .toBeAbsent()
        .expect(row('b'))
        .toExist()
        .expect(row('c'))
        .toExist()
        .expectExact(LoadThreadsPage.make({ append: false, asked: 1 }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 2), thread('c', 1)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        .expectNone()
      raised.off()
      // One notice for the whole batch, naming the count once and the Undo of exactly the ids that were archived.
      assert.deepStrictEqual(raised.seen, [
        {
          message: '1 thread archived, but “c” could not be: ThreadNotFound: no thread c',
          action: { label: 'Undo', command: 'thread.unarchive', input: { threadIds: ['a'] } },
        },
      ])
    }),
  )

  it.effect('scene: a batch that archived nothing says why at once, with no stack to fold and no Undo', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3), thread('b', 2)])
      const raised = raisedToasts()
      s.click(Locator.attr('id', 'thread-select-start'))
      s.click(pick('a'))
        .click(Locator.attr('id', 'archive-selected'))
        .resolve(CheckSelection, ThreadListMessage.CheckedSelection({ action: 'archive', threadIds: ['a'], facts: [fact('a', false)] }))
        .expectExact(ArchiveSelected.make({ threadIds: ['a'] }))
        .resolve(ArchiveSelected, ThreadListMessage.ArchivedSelected({ archived: [], refusedThreadId: 'a', refusedReason: 'ThreadNotFound: no thread a' }))
        .expectNone()
        // Nothing left the list, and the row that could not go is still picked, so the person can try again.
        .expect(row('a'))
        .toExist()
        .expect(row('a'))
        .toHaveAttribute('data-folding', false)
        .expect(count)
        .toHaveText('1 selected')
      raised.off()
      assert.deepStrictEqual(raised.seen, [{ message: 'Could not archive “a”: ThreadNotFound: no thread a' }])
    }),
  )

  /**
   * The band takes the rows the person sees, in the order they see them: the list is drawn by state, by project, by host or
   * by whoever started each thread, with sections and groups folded away, and a drag never reaches a row drawn elsewhere or
   * one hidden in a folded group — a batch archive would take those for rows nobody pointed at.
   */
  describe('the band over the drawn rows', () => {
    const count = Locator.attr('id', 'selection-count')
    const row = (id: string) => Locator.attr('data-thread', id)
    /** The rows a person can pick, in the order the list draws them: the pick label each drawn row carries. */
    const drawn = (s: HtmlScene.Steps<typeof ThreadListNoDeps>) => s.all(Locator.attr('data-pick')).map(node => node.attrs?.['data-pick'] ?? '')
    const bandKey = (s: HtmlScene.Steps<typeof ThreadListNoDeps>) => {
      const key = s.subscriptions.find(each => each.startsWith('band'))
      assert.isDefined(key, 'the list listens for a band while its selection mode is on')
      return key ?? ''
    }
    /** One press and one pass, as `drag-select.ts` sends them: the rows come from the drawn list it reads. */
    const bandTo = (s: HtmlScene.Steps<typeof ThreadListNoDeps>, from: string, to: string, add = false) => {
      s.subscription(bandKey(s), ThreadListMessage.BeganBand({ row: from }))
      s.subscription(bandKey(s), ThreadListMessage.PassedRow({ rows: DragBand.between(drawn(s), from, to), add }))
    }

    /** Five threads of two projects, drawn by state: two under Needs you, one running, two under Earlier. */
    const five = (): ReadonlyArray<Thread> => [
      { ...thread('n1', 6), project: '/one' },
      { ...thread('n2', 5), project: '/two' },
      { ...thread('r1', 4), project: '/one' },
      { ...thread('e1', 3), project: '/two' },
      { ...thread('e2', 2), project: '/one' },
    ]
    /**
     * A grouping picked in the View menu. Grouping by project reads the page again, since a thread started in another
     * project is drawn as a row of its own there (`rootsPerProject`); the answer is the same five threads.
     */
    const chooseGroup = (s: HtmlScene.Steps<typeof ThreadListNoDeps>, group: string) => {
      listOption(s, group)
      if (group !== 'group:project') return
      s.expectExact(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [...five()], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    }

    const crossing = () =>
      Effect.gen(function* () {
        const s = yield* loadedScene([...five()])
        s.subscription(
          Subscription.keyOf('facts', ['e1,e2,n1,n2,r1', 0]),
          ThreadListMessage.LoadedFacts({
            facts: [
              { ...fact('n1', false), state: 'waiting', waitingOn: 'question' },
              { ...fact('n2', false), state: 'waiting', waitingOn: 'question' },
              { ...fact('r1', false), state: 'working', activity: 'Thinking' },
              { ...fact('e1', false), settled: true },
              { ...fact('e2', false), settled: true },
            ],
          }),
        )
        s.click(Locator.attr('id', 'thread-select-start'))

        return s
      })

    it.effect('scene: takes the drawn rows between its ends, never a row of a folded section nor one drawn elsewhere', () =>
      Effect.gen(function* () {
        const s = yield* crossing()
        // Two projects interleaved by state: each section holds one row of each project.
        assert.deepStrictEqual(drawn(s), ['n1', 'n2', 'r1', 'e1', 'e2'], 'the drawn order is the state order, not the projects’')
        // The running row is folded away: in the project order it sits between the two ends, on no screen at all.
        s.click(Locator.attr('id', 'section-running')).resolve(RememberListFolds, Component.noop)
        assert.deepStrictEqual(drawn(s), ['n1', 'n2', 'e1', 'e2'], 'the folded section draws no row')
        // A drag from the first row to the Earlier one takes the rows between them on the screen, and only those.
        bandTo(s, 'n1', 'e1')
        s.expect(count).toHaveText('3 selected')
        s.expect(row('r1')).toBeAbsent()
        s.expect(Locator.attr('data-pick', 'r1')).toBeAbsent()
        // The two waiting rows stay selected. Only the quiet row can be archived.
        s.click(Locator.attr('id', 'archive-selected'))
          .expectExact(ArchiveSelected.make({ threadIds: ['e1'] }))
          // The archived row folds, then the page is read again for the rows that are left.
          .resolve(ArchiveSelected, ThreadListMessage.ArchivedSelected({ archived: ['e1'], refusedThreadId: null, refusedReason: '' }))
          .expectExact(FoldRows.make({ millis: DragBand.foldMillis() }))
          .resolve(FoldRows, ThreadListMessage.RowsFolded())
          .expectExact(LoadThreadsPage.make({ append: false, asked: 1 }))
          .resolve(
            LoadThreadsPage,
            ThreadListMessage.ReceivedPage({
              threads: five().filter(each => each.id !== 'e1'),
              next: null,
              append: false,
              empty: [],
            }),
          )
          .expectExact(ReadClock.make())
          .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      }),
    )

    it.effect('scene: the whole list, from its first drawn row to its last, is the band under every grouping and sort', () =>
      Effect.gen(function* () {
        for (const grouping of ['group:project', 'group:host', 'group:creator', 'group:none'] as const)
          for (const sort of ['sort:oldest', 'sort:title'] as const) {
            // The list keeps its grouping and order in the address, and on this device, both outliving a scene: each
            // case starts from none.
            window.history.replaceState(null, '', '/')
            globalThis.localStorage.removeItem('notrecode.thread-list.last-scope')
            const s = yield* crossing()
            chooseGroup(s, grouping)
            listOption(s, sort)
            const order = drawn(s)
            assert.isAtLeast(order.length, 5, `${grouping} ${sort} draws every row`)
            // From the first drawn row to the last: the band is exactly the drawn rows, in their order, so a row the list
            // draws elsewhere in its own model cannot slip in.
            bandTo(s, order[0] ?? '', order[order.length - 1] ?? '')
            s.expect(count).toHaveText(`${order.length} selected`)
          }
        // Folded, whatever the grouping draws: a project's rows leave the screen and the band with them.
        window.history.replaceState(null, '', '/')
        globalThis.localStorage.removeItem('notrecode.thread-list.last-scope')
        const folded = yield* crossing()
        chooseGroup(folded, 'group:project')
        folded.click(Locator.attr('id', 'project-/one')).resolve(RememberListFolds, Component.noop)
        const left = drawn(folded)
        assert.notInclude(left, 'n1')
        assert.notInclude(left, 'r1')
        assert.notInclude(left, 'e2')
        bandTo(folded, left[0] ?? '', left[left.length - 1] ?? '')
        folded.expect(count).toHaveText(`${left.length} selected`)
      }),
    )
  })
})

/**
 * A row a run is working on sorts first and says which state it is in: the two facts a person scanning the sidebar
 * needs, drawn from the events the list already reads (`agent.events`) instead of a second poll.
 */
describe('the thread list puts the rows a run is working on first', () => {
  const chip = (id: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', 'run-state'))
  const drawn = (s: HtmlScene.Steps<typeof ThreadListNoDeps>) => s.all(Locator.attr('data-thread')).map(node => node.attrs?.['data-thread'])

  // 2026-12-19, live :7340 with agents running: each turn's first step and its end read the first page again, though
  // threads.watch had already put the row's new age in place; the step itself says the draft was used.
  it.effect("a turn's first step and its end change the rows in place and never read the page again", () =>
    Effect.gen(function* () {
      const s = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('draft', 2), thread('b', 1)], next: null, append: false, empty: ['draft'] }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'draft', state: 'running' } }))
        .expectNone()
        .check(current => assert.deepStrictEqual(current.model.empty, [], 'a thread a turn runs on is no draft'))
        .subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: thread('b', 9) } }))
        .subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'b', state: null } }))
        .expectNone()
        .check(current =>
          assert.deepStrictEqual(
            current.model.threads.find(row => row.id === 'b'),
            thread('b', 9),
          ),
        )
    }),
  )

  it.effect('scene: a running row sorts above a newer idle one and wears its state in words', () =>
    Effect.gen(function* () {
      // `busy` is the older thread, so the sort alone would draw it second.
      const s = yield* loadedScene([thread('busy', 1), thread('idle', 2)])
      assert.deepStrictEqual(drawn(s), ['idle', 'busy'])
      // A step of its turn reaches the list on the stream it already reads, and the row moves above the idle one.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'busy', state: 'running' } }))
      assert.deepStrictEqual(drawn(s), ['busy', 'idle'])
      // The word carries the state: a colour alone would not reach a screen reader or a monochrome screen.
      s.expect(chip('busy')).toHaveText('running')
      s.expect(chip('busy')).toHaveAttribute('aria-label', 'A turn is running')
      s.expect(chip('idle')).toBeAbsent()
      // A turn parked on an approval waits for the person, and keeps its place above the idle row.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'busy', state: 'waiting' } }))
      s.expect(chip('busy')).toHaveText('waiting')
      s.expect(chip('busy')).toHaveAttribute('aria-label', 'Waiting for you')
      assert.deepStrictEqual(drawn(s), ['busy', 'idle'])
      // The turn ended: the row goes back where its age puts it and the chip goes with it, without a page read.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'busy', state: null } })).expectNone()
      assert.deepStrictEqual(drawn(s), ['idle', 'busy'])
      s.expect(chip('busy')).toBeAbsent()
    }),
  )

  it.effect('keeps siblings in creation order across a message and a short gap between turns', () =>
    Effect.gen(function* () {
      const first = { ...thread('first', 3), createdAt: 1 }
      const second = { ...thread('second', 4), createdAt: 2 }
      const s = yield* loadedScene([thread('lead', 5), first, second], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(key => key.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', subagents: 2 },
            { ...fact('first', false), parent: 'lead' },
            { ...fact('second', false), parent: 'lead', state: 'working' },
          ],
        }),
      )
      const nested = () => s.all(Locator.attr('data-child-of', 'lead')).map(node => node.attrs?.['data-thread'])
      const turn = (state: 'running' | null) => s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'first', state } }))
      turn('running')
      assert.deepStrictEqual(nested(), ['second', 'first'])
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: { ...first, updatedAt: 9 } } }))
      assert.deepStrictEqual(nested(), ['second', 'first'])
      turn(null)
      s.subscription('clock', ThreadListMessage.Ticked({ now: 129_999 }))
      assert.deepStrictEqual(nested(), ['second', 'first'])
      turn('running')
      turn(null)
      s.subscription('clock', ThreadListMessage.Ticked({ now: 130_000 }))
      assert.deepStrictEqual(nested(), ['second', 'first'])
      s.subscription('clock', ThreadListMessage.Ticked({ now: 250_000 }))
      assert.deepStrictEqual(nested(), ['second'])
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('1 finished')
    }),
  )

  it.effect('a fresh turn clears the old stalled mark and Running accounts for work under Pinned', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3), thread('sub', 2), thread('other', 1)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(key => key.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), pinned: true, subagents: 1 },
            { ...fact('sub', false), parent: 'lead', state: 'working' },
            { ...fact('other', false), settled: true },
          ],
        }),
      )
      s.subscription(
        s.subscriptions.find(key => key.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({ working: 1, sections: { pinned: 1 }, activeSubagents: [{ thread: 'sub', ancestors: ['lead'] }] }),
        }),
      )
      s.expect(Locator.attr('data-thread', 'sub')).toHaveAttribute('data-child-of', 'lead')
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'other', state: 'running' } }))
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'other'))).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-running'), Locator.attr('data-part', 'section-count'))).toHaveText('1 · 1 pinned')
      s.expect(Locator.attr('data-thread', 'sub')).toHaveCount(1)
    }),
  )

  // Owner 2026-12-13: "Active threads should not change order." A row someone is watching must not jump because a message
  // landed in it or because its turn paused on a tool; only a thread starting or ending its run moves a row.
  it.effect('scene: running rows keep their places when one gets a message or flips between running and waiting', () =>
    Effect.gen(function* () {
      const first = { ...thread('first', 5), createdAt: 1 }
      const second = { ...thread('second', 4), createdAt: 2 }
      const s = yield* loadedScene([first, second])
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'first', state: 'running' } }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'second', state: 'running' } }))
      const active = () => s.all(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread'))).map(node => node.attrs?.['data-thread'])
      // The newer thread first, as a new row lands on top; from here on the two stay put.
      assert.deepStrictEqual(active(), ['second', 'first'])
      // A turn pauses on a tool in the newer one: it waits, and keeps its place.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'second', state: 'waiting' } }))
      assert.deepStrictEqual(active(), ['second', 'first'])
      // A message lands in the older one: the watch moves its `updatedAt` past the other's, and it still keeps its place.
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: { ...first, updatedAt: 9 } } }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'first', state: 'running' } })).expectNone()
      assert.deepStrictEqual(active(), ['second', 'first'])
    }),
  )
})

/**
 * VISION 418's archived half: the filter the list already offered drew nothing, because `threads.list` hides archived
 * threads unless it is asked for them. The Archived view asks, and its rows offer Restore — the one action an archived
 * thread can take — instead of Archive.
 */
describe('the thread list generates a title from a row', () => {
  it.effect(
    'scene: Generate title sits in the row menu while the operation is served, keeps the row busy until the result, then shows the new title and Undo',
    () =>
      Effect.gen(function* () {
        pageOperations.provide(new Set(['threads.generateTitle']))
        const s = yield* loadedScene([thread('a', 2)])
        const row = Locator.attr('data-thread', 'a')
        const raised = raisedToasts()
        s.click(Locator.attr('data-row-actions', 'a'))
        s.expect(Locator.attr('data-row-menu-item', 'generate-title')).toHaveText(/Generate title/u)
        s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'generate-title' }))
          .expect(row)
          .toHaveAttribute('aria-busy', 'true')
          .expect(Locator.attr('data-shimmer'))
          .toExist()
          .expect(Locator.inside(row, Locator.attr('data-part', 'row-title')))
          .toHaveText('a')
          .expectExact(GenerateTitle.make({ threadId: 'a' }))
          .keepPending(GenerateTitle)
        s.click(Locator.attr('data-row-actions', 'a'))
          .childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'generate-title' }))
          .expectExact(GenerateTitle.make({ threadId: 'a' }))
        s.resolve(
          GenerateTitle,
          ThreadListMessage.TitleGenerationDone({ outcome: { _tag: 'Renamed', threadId: 'a', title: 'Plan the launch', previousTitle: 'a' } }),
        )
        raised.off()
        s.expect(Locator.attr('data-shimmer')).toBeAbsent()
        s.expect(Locator.inside(row, Locator.attr('data-part', 'row-title'))).toHaveText('Plan the launch')
        assert.deepStrictEqual(raised.seen, [
          {
            message: 'Renamed thread to “Plan the launch”',
            action: { label: 'Undo', command: 'thread.rename', input: { threadId: 'a', title: 'a', expectedTitle: 'Plan the launch' } },
          },
        ])
      }).pipe(Effect.ensuring(Effect.sync(() => pageOperations.provide(null)))),
  )

  it.effect('scene: no Generate title on an archived row, on a row while the operation is not served, and G runs it when served', () =>
    Effect.gen(function* () {
      pageOperations.provide(new Set(['threads.generateTitle']))
      const served = yield* loadedScene([thread('live', 2)])
      served.keydown(Locator.attr('id', 'select-live'), 'g').expectExact(GenerateTitle.make({ threadId: 'live' }))
      served.resolve(GenerateTitle, ThreadListMessage.TitleGenerationDone({ outcome: { _tag: 'Unchanged', threadId: 'live' } }))
      pageOperations.provide(new Set(['models.list']))
      const unserved = yield* loadedScene([thread('a', 2)])
      unserved.click(Locator.attr('data-row-actions', 'a'))
      unserved.expect(Locator.attr('data-row-menu-item', 'generate-title')).toBeAbsent()
      pageOperations.provide(new Set(['threads.generateTitle']))
      const archived = yield* loadedScene([thread('a', 2)])
      listOption(archived, 'filter:archived')
      archived
        .expectExact(LoadThreadsPage.make({ append: false, includeArchived: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('gone', 1, 900)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      archived.click(Locator.attr('data-row-actions', 'gone'))
      archived.expect(Locator.attr('data-row-menu-item', 'generate-title')).toBeAbsent()
    }).pipe(Effect.ensuring(Effect.sync(() => pageOperations.provide(null)))),
  )

  it.effect('the list asks once for two picks while one runs and turns unchanged, failed and no-model outcomes into the page toast', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      const raised = raisedToasts()
      s.send(ThreadListMessage.GenerateTitle({ threadId: 'a' }))
        .keepPending(GenerateTitle)
        .send(ThreadListMessage.GenerateTitle({ threadId: 'a' }))
        .expectExact(GenerateTitle.make({ threadId: 'a' }))
        .check(current => assert.deepStrictEqual(current.model.generatingTitles, ['a']))
        .resolve(
          GenerateTitle,
          ThreadListMessage.TitleGenerationDone({ outcome: { _tag: 'Renamed', threadId: 'a', title: 'Plan the launch', previousTitle: 'a' } }),
        )
      assert.strictEqual(s.model.threads[0]?.title, 'Plan the launch')
      assert.deepStrictEqual(s.model.generatingTitles, [])
      assert.deepStrictEqual(raised.seen, [
        {
          message: 'Renamed thread to “Plan the launch”',
          action: { label: 'Undo', command: 'thread.rename', input: { threadId: 'a', title: 'a', expectedTitle: 'Plan the launch' } },
        },
      ])
      raised.seen.length = 0
      s.send(ThreadListMessage.GenerateTitle({ threadId: 'a' }))
        .expectExact(GenerateTitle.make({ threadId: 'a' }))
        .resolve(GenerateTitle, ThreadListMessage.TitleGenerationDone({ outcome: { _tag: 'Unchanged', threadId: 'a' } }))
      assert.deepStrictEqual(raised.seen, [{ message: 'The title still fits' }])
      assert.strictEqual(s.model.threads[0]?.title, 'Plan the launch')
      raised.seen.length = 0
      s.send(ThreadListMessage.GenerateTitle({ threadId: 'a' }))
        .expectExact(GenerateTitle.make({ threadId: 'a' }))
        .resolve(
          GenerateTitle,
          ThreadListMessage.TitleGenerationDone({
            outcome: {
              _tag: 'Failed',
              threadId: 'a',
              reason: 'no title model is chosen — Choose one in Settings › Plugins › Generated titles.',
              modelNotChosen: true,
            },
          }),
        )
      assert.deepStrictEqual(raised.seen, [
        {
          message: 'Could not generate a title: no title model is chosen — Choose one in Settings › Plugins › Generated titles.',
          action: { label: 'Open settings', command: 'settings.section', input: { section: 'config:thread-titles' } },
        },
      ])
      raised.off()
    }),
  )

  it.effect('a lost connection, a removed thread and an archived thread each clear the busy mark, and a failed result keeps the old title', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2), thread('b', 1), thread('c', 0)])
      const raised = raisedToasts()
      s.send(ThreadListMessage.GenerateTitle({ threadId: 'a' }))
        .keepPending(GenerateTitle)
        .send(ThreadListMessage.TitleGeneratingChanged({ threads: [] }))
        .check(current => assert.deepStrictEqual(current.model.generatingTitles, []))
        .resolve(
          GenerateTitle,
          ThreadListMessage.TitleGenerationDone({ outcome: { _tag: 'Failed', threadId: 'a', reason: 'the connection dropped', modelNotChosen: false } }),
        )
      s.send(ThreadListMessage.GenerateTitle({ threadId: 'b' }))
        .keepPending(GenerateTitle)
        .send(ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'b' } }))
        .check(current => assert.deepStrictEqual(current.model.generatingTitles, []))
        .resolve(
          GenerateTitle,
          ThreadListMessage.TitleGenerationDone({ outcome: { _tag: 'Failed', threadId: 'b', reason: 'the thread is gone', modelNotChosen: false } }),
        )
      s.send(ThreadListMessage.GenerateTitle({ threadId: 'c' }))
        .keepPending(GenerateTitle)
        .send(ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: { ...thread('c', 0), archivedAt: 500 } } }))
        .check(current => assert.deepStrictEqual(current.model.generatingTitles, []))
        .resolve(
          GenerateTitle,
          ThreadListMessage.TitleGenerationDone({ outcome: { _tag: 'Failed', threadId: 'c', reason: 'the thread is archived', modelNotChosen: false } }),
        )
      raised.off()
      assert.strictEqual(s.model.threads.find(thread => thread.id === 'a')?.title, 'a')
      assert.deepStrictEqual(
        raised.seen.map(toast => toast.message),
        [
          'Could not generate a title: the connection dropped',
          'Could not generate a title: the thread is gone',
          'Could not generate a title: the thread is archived',
        ],
      )
    }),
  )
})

describe('the thread list archived view', () => {
  it.effect('scene: the Archived filter reads the archived page and a row there offers Restore, which restores it once', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('open', 2)])
      listOption(s, 'filter:archived')
      s.expectExact(LoadThreadsPage.make({ append: false, includeArchived: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('gone', 1, 900), thread('open', 2)], next: null, append: false, empty: [] }),
        )
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      // The scope is the filter's, not the page's: only the archived thread is drawn.
      s.expect(Locator.attr('data-thread', 'gone')).toExist()
      s.expect(Locator.attr('data-thread', 'open')).toBeAbsent()
      // An archived row cannot be archived again, and cannot be picked for a batch: it offers its one way back.
      s.expect(Locator.attr('id', 'thread-select')).toBeAbsent()
      pick(s, 'gone', 'restore')
      s.expectExact(UnarchiveThread.make({ threadId: 'gone' }))
        .resolve(UnarchiveThread, ThreadListMessage.Unarchived({ threadId: 'gone' }))
        .expectExact(LoadThreadsPage.make({ append: false, includeArchived: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('open', 2)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      // Restored, the row leaves the Archived view: the page it comes back on no longer holds it.
      s.expect(Locator.attr('data-thread', 'gone')).toBeAbsent()
      // Leaving the view asks for the plain page again, so an unarchived thread is not drawn from a stale archive.
      listOption(s, 'filter:all')
      s.expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('open', 2), thread('gone', 1)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('data-thread', 'gone')).toExist()
    }),
  )

  it.effect('a restore reads the page again and raises no notice of its own', () =>
    Effect.gen(function* () {
      // The page's toast is not the list's to take away: a restore only says nothing here, and the page's notice keeps
      // its own time (`shell-toast.ts`).
      const s = yield* loaded([thread('gone', 1, 900), thread('b', 0)])
      const raised = raisedToasts()
      s.send(ThreadListMessage.RestoreThread({ threadId: 'gone' }))
        .expectExact(UnarchiveThread.make({ threadId: 'gone' }))
        .resolve(UnarchiveThread, ThreadListMessage.Unarchived({ threadId: 'gone' }))
        .expectHas(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 0)], next: null, append: false, empty: [] }))
        .expectHas(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      raised.off()
      assert.lengthOf(raised.seen, 0)
    }),
  )

  it("the page's undo key is Ctrl or Cmd+Z, unshifted, and never from a text field, where it is the field's own undo", () => {
    const key = (init: KeyboardEventInit, target?: HTMLElement): boolean => {
      const event = new KeyboardEvent('keydown', { bubbles: true, ...init })
      if (target === undefined) return isToastUndoKey(event)
      let seen = false
      const read = (e: Event) => {
        seen = e instanceof KeyboardEvent && isToastUndoKey(e)
      }
      document.addEventListener('keydown', read)
      document.body.append(target)
      target.dispatchEvent(event)
      target.remove()
      document.removeEventListener('keydown', read)
      return seen
    }
    assert.isTrue(key({ key: 'z', ctrlKey: true }, document.createElement('button')))
    assert.isTrue(key({ key: 'z', metaKey: true }))
    assert.isFalse(key({ key: 'z', ctrlKey: true, shiftKey: true }), 'Shift is redo')
    assert.isFalse(key({ key: 'z' }), 'a plain z types')
    assert.isFalse(key({ key: 'z', ctrlKey: true }, document.createElement('input')))
    assert.isFalse(key({ key: 'z', ctrlKey: true }, document.createElement('textarea')))
  })
})

/** A plugin's `thread.row` MenuItem is an entry of a row's menu, after the list's own, run with that row's thread. */
describe("a row's menu lists the plugins' entries", () => {
  it.effect('a contributed entry is drawn and runs its page command with the row', () =>
    Effect.gen(function* () {
      pageMenuItems.provide(() => [
        {
          _tag: 'MenuItem',
          plugin: 'share',
          id: 'row',
          menu: 'thread.row',
          title: 'Share thread',
          command: 'page.share.thread',
          input: { threadId: '{threadId}' },
        },
      ])
      yield* Effect.addFinalizer(() => Effect.sync(() => pageMenuItems.provide(() => [])))
      const s = yield* loadedScene([thread('a', 2)])
      s.click(Locator.attr('data-row-actions', 'a'))
      s.expect(Locator.attr('data-row-menu-item', 'plugin:share/row')).toHaveText('Share thread')
      s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'plugin:share/row' })).emitted(
        IslandEvents.RunCommand({ command: 'share.thread', input: { threadId: 'a' } }),
      )
    }).pipe(Effect.scoped),
  )
})

describe('the thread list keyboard walk', () => {
  // Owner 2026-12-16: Arrow up/down moves between rows including subagent rows, Enter opens the row, Right/Left expand and
  // collapse, and focus is visible.
  it.effect('scene: Right expands a row’s subagent threads and arrows walk into them, Left folds them, Enter opens the row', () =>
    Effect.gen(function* () {
      yield* foldedSubagents
      const s = yield* loadedScene([thread('lead', 3), thread('sub', 2)])
      s.subscription(
        Subscription.keyOf('facts', ['lead,sub', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('sub', false), state: 'working', parent: 'lead' },
          ],
        }),
      )
      const settleMove = () => s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true }).resolve(HtmlCommand.ScrollIntoView, { found: true })
      s.expect(Locator.attr('data-thread', 'sub')).toBeAbsent()
      s.keydown(Locator.attr('id', 'select-lead'), 'ArrowRight').resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'sub')).toExist()
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'true')
      // Right again steps into the first subagent row, whose button takes the row tab stop.
      s.keydown(Locator.attr('id', 'select-lead'), 'ArrowRight')
      settleMove()
      s.expect(Locator.attr('id', 'select-sub')).toHaveAttribute('tabindex', '0')
      // Down and up walk between the subagent row and its parent.
      s.keydown(Locator.attr('id', 'select-sub'), 'ArrowUp')
      settleMove()
      s.expect(Locator.attr('id', 'select-lead')).toHaveAttribute('tabindex', '0')
      s.keydown(Locator.attr('id', 'select-lead'), 'ArrowDown')
      settleMove()
      s.expect(Locator.attr('id', 'select-sub')).toHaveAttribute('tabindex', '0')
      // Left from a subagent row goes back to its parent; Left on the parent folds it again.
      s.keydown(Locator.attr('id', 'select-sub'), 'ArrowLeft')
      settleMove()
      s.expect(Locator.attr('id', 'select-lead')).toHaveAttribute('tabindex', '0')
      s.keydown(Locator.attr('id', 'select-lead'), 'ArrowLeft').resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'sub')).toBeAbsent()
      s.keydown(Locator.attr('id', 'select-lead'), 'Enter').emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'lead', title: 'lead', focus: true } }),
      )
    }).pipe(Effect.scoped),
  )
})

describe("a thread's sub-threads in the list", () => {
  it.effect('all projects grouped by state: J/K walks a parent then its opened children once, as before, not its opened grandchild', () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => {
        globalThis.localStorage.clear()
        globalThis.history.replaceState(null, '', '/')
      })
      yield* foldedSubagents
      yield* Effect.addFinalizer(() => Effect.sync(() => threadOrderChannel.keep([])))
      const s = yield* loadedScene([thread('p', 3), thread('c', 2), thread('g', 1)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['c,g,p', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('p', false), state: 'working' },
            { ...fact('c', false), state: 'working', parent: 'p' },
            { ...fact('g', false), state: 'working', parent: 'c' },
          ],
        }),
      )
      s.click(Locator.attr('data-row-children', 'p')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'c')).toExist()
      s.click(Locator.attr('data-row-children', 'c')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'p')).toExist()
      s.expect(Locator.attr('data-child-of', 'p')).toHaveAttribute('data-thread', 'c')
      s.expect(Locator.attr('data-child-of', 'c')).toHaveAttribute('data-thread', 'g')
      assert.deepStrictEqual(threadOrderChannel.current(), ['p', 'c'], 'the walk is the parent and its opened child, as the parent revision had it')
      s.keydown(Locator.attr('id', 'select-p'), 'j')
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true }).resolve(HtmlCommand.ScrollIntoView, { found: true })
      s.expect(Locator.attr('id', 'select-c')).toHaveAttribute('tabindex', '0')
      s.keydown(Locator.attr('id', 'select-c'), 'j').expectIgnored()
    }),
  )

  // Owner 2026-12-14: under a working thread each running subagent read twice, a line of its subagent list and a nested
  // thread row. The list's line stays (the owner's pick); a sub-thread nests only once it settled, so each reads once.
  // Owner 2026-12-17: that running list showed under a pinned row with its chevron closed. Closed draws no child at all.
  // Owner 2026-12-18: a subagent parked on a question (`waiting`) still runs for its parent's list, and read twice too.
  // Expand subagents is on by default: the parent's subagents are drawn under it until its `⌄ 3` folds them.
  it.effect("lists a running sub-thread once, on its parent's subagent list, and nests the settled ones", () =>
    Effect.gen(function* () {
      const before = pageRegistry.of()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageRegistry.provide(before)))
      pageRegistry.provide({ ...before, hasItems: slot => slot === 'thread.row.children' })
      const slotsBefore = slotSource()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(slotsBefore)))
      pageSlots.provide({
        ordered: slot => (slot === 'thread.row.children' ? [{ id: 'delegation.row' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      const s = yield* loadedScene([thread('lead', 3), thread('sub-a', 2), thread('sub-b', 1), thread('sub-c', 1)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['lead,sub-a,sub-b,sub-c', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('sub-a', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            { ...fact('sub-b', false), parent: 'lead' },
            { ...fact('sub-c', false), state: 'waiting', activity: 'Waiting', parent: 'lead' },
          ],
        }),
      )
      // The count holds the running ones too: the running row opens by itself and draws them, on delegation's own line.
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-label', 'Hide 3 subagent threads of lead')
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveText('3')
      s.expect(Locator.attr('data-slot-item', 'delegation.row')).toHaveCount(1)
      const item = slotItemChild('thread.row.children', 'delegation.row', { threadId: 'lead', active: 'true' })
      const drawn = (ids: ReadonlyArray<string>) => s.childEmit(item, 'children:lead:delegation.row', IslandEvents.RowsDrawn({ ids }))
      // Owner 2026-12-23: busy children were drawn by neither list. Until delegation's list says what it draws, this one draws them.
      s.expect(Locator.attr('data-thread', 'sub-a')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'sub-c')).toHaveAttribute('data-child-of', 'lead')
      drawn(['sub-a'])
      s.expect(Locator.attr('data-thread', 'sub-a')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'sub-c')).toHaveAttribute('data-child-of', 'lead')
      drawn(['sub-a', 'sub-c'])
      s.expect(Locator.attr('data-thread', 'sub-a')).toBeAbsent()
      // Only running subagents (on by default) leaves the settled one out until asked for.
      s.expect(Locator.attr('data-thread', 'sub-b')).toBeAbsent()
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('1 finished')
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.expect(Locator.attr('data-thread', 'sub-b')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'sub-c')).toBeAbsent()
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('1 finished')
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-thread', 'sub-b')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'sub-a')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'sub-c')).toBeAbsent()
      s.expect(Locator.attr('data-slot-item', 'delegation.row')).toBeAbsent()
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-slot-item', 'delegation.row')).toHaveCount(1)
    }).pipe(Effect.scoped),
  )

  // Owner 2026-12-26: "our compact rows used to be .. actually compact": a folded parent's running subagents were rows of
  // their own under Running, each with the parent's name on a second line and "N finished" on a third.
  it.effect('scene: a compact subagent row is one line, under its parent or away from it', () =>
    Effect.gen(function* () {
      const works = ['works-a', 'works-b']
      const s = yield* loadedScene([{ ...thread('lead', 9), title: 'Lead plan' }, thread('asks', 8), ...works.map((id, index) => thread(id, 7 - index))], {
        facts: 'pending',
      })
      const facts = s.subscriptions.find(each => each.startsWith('facts:')) ?? ''
      s.subscription(
        facts,
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), pinned: true, state: 'working' },
            { ...fact('asks', false), parent: 'lead', state: 'waiting', waitingOn: 'shell.run' },
            ...works.map(id => ({ ...fact(id, false), parent: 'lead', state: 'working' as const, activity: 'Using Bash', subagents: 6 })),
          ],
        }),
      )
      s.subscription(
        s.subscriptions.find(each => each.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 4,
            working: 3,
            sections: { pinned: 1 },
            activeSubagents: ['asks', ...works, 'orphan'].map(id => ({ thread: id, ancestors: [id === 'orphan' ? 'gone' : 'lead'] })),
          }),
        }),
      )
      s.subscription(
        s.subscriptions.find(each => each.startsWith('active-subagents:')) ?? '',
        ThreadListMessage.LoadedActiveSubagents({
          threads: [thread('orphan', 1), { ...thread('gone', 1), title: 'Archived lead', archivedAt: 5 }],
          gone: [],
        }),
      )
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('orphan', false), parent: 'gone', state: 'working', activity: 'Using Bash' }] }),
      )
      for (const id of works) answerChildren(s, id)
      const inRow = (id: string, part: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', part))
      const oneLine = (id: string) => {
        s.expect(inRow(id, 'row-parents')).toBeAbsent()
        s.expect(inRow(id, 'row-detail')).toBeAbsent()
      }
      for (const id of [...works, 'asks']) {
        s.expect(Locator.attr('data-thread', id)).toHaveAttribute('data-child-of', 'lead')
        oneLine(id)
      }
      // A running subagent with nothing but finished ones below it draws no line for them: its count says it.
      s.expect(Locator.attr('data-row-children', 'works-a')).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-row-children-finished', 'works-a')).toBeAbsent()
      // Its parent is not on the list: the name stands beside the title.
      oneLine('orphan')
      s.expect(inRow('orphan', 'row-note')).toHaveText('Archived lead')

      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      for (const id of works) s.expect(Locator.attr('data-thread', id)).toBeAbsent()
      s.expect(inRow('lead', 'row-detail')).toHaveText('2 running')
      // One that asks for the person is never folded away.
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'asks'))).toExist()
      oneLine('asks')
      s.expect(inRow('asks', 'row-note')).toHaveText('Lead plan')
    }),
  )

  // Orchestrator 2026-12-24, on the visual council's finding: opened, the parent sat under Earlier with an idle dot and
  // Running vanished while two of its subagents worked.
  it.effect('a parent with working subagents stands under Running with the same numbers, folded or opened', () =>
    Effect.gen(function* () {
      const works = ['works-a', 'works-b']
      const waits = ['waits-a', 'waits-b', 'waits-c']
      const s = yield* loadedScene([thread('lead', 9), ...[...works, ...waits].map((id, index) => thread(id, 8 - index)), thread('quiet', 1)], {
        facts: 'pending',
      })
      const key = s.subscriptions.find(each => each.startsWith('facts:')) ?? ''
      s.subscription(
        key,
        ThreadListMessage.LoadedFacts({
          facts: [
            fact('lead', false),
            fact('quiet', false),
            ...works.map(id => ({ ...fact(id, false), parent: 'lead', state: 'working' as const, activity: 'Using Bash' })),
            ...waits.map(id => ({ ...fact(id, false), parent: 'lead', state: 'waiting' as const, wake: { on: 'a timer', at: 4_000_000_000_000 } })),
          ],
        }),
      )
      s.subscription(
        s.subscriptions.find(each => each.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 7,
            working: 2,
            sections: { active: 1, idle: 1 },
            activeSubagents: [...works, ...waits].map(id => ({ thread: id, ancestors: ['lead'] })),
          }),
        }),
      )
      const lead = Locator.attr('data-thread', 'lead')
      const same = (expanded: 'true' | 'false') => {
        s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', expanded)
        s.expect(Locator.inside(Locator.attr('data-section', 'running'), lead)).toExist()
        s.expect(Locator.inside(Locator.attr('id', 'section-running'), Locator.attr('data-part', 'section-count'))).toHaveText('2')
        s.expect(Locator.inside(lead, Locator.attr('data-part', 'row-detail'))).toHaveText(/2 running · 3 waiting$/)
        // The solid dot is a turn that runs: as many as the number says. The parent's own turn rests, so its mark differs.
        const mark = (id: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', 'row-glyph'))
        s.expect(mark('lead')).toHaveAttribute('data-state', 'subagents')
        s.expect(mark('lead')).toHaveText('Its subagents are running')
        for (const id of waits) s.expect(Locator.attr('data-thread', id)).toBeAbsent()
        for (const id of works) {
          if (expanded === 'false') s.expect(Locator.attr('data-thread', id)).toBeAbsent()
          else {
            s.expect(mark(id)).toHaveAttribute('data-state', 'working')
            s.expect(Locator.attr('data-thread', id)).toHaveAttribute('data-child-of', 'lead')
          }
        }
        s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'quiet'))).toExist()
      }
      // Its subagents work, so it is open by itself.
      same('true')
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      same('false')
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      // Opening reads the subagents a second time, beside the ones the list already held: they count once.
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [...works, ...waits].map((id, index) => thread(id, 8 - index)), next: null }),
      )
      same('true')
    }),
  )

  // Display › Running shows: the same threads, with each working subagent of a folded parent in Running, or on its parent's line.
  const mixedTree = Effect.gen(function* () {
    const s = yield* loadedScene([thread('lead', 9), thread('works', 8), thread('mid', 7), thread('grand', 6), thread('alone', 5), thread('rests', 4)], {
      facts: 'pending',
    })
    s.subscription(
      s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
      ThreadListMessage.LoadedFacts({
        facts: [
          fact('lead', false),
          { ...fact('works', false), parent: 'lead', state: 'working' },
          { ...fact('mid', false), parent: 'lead' },
          { ...fact('grand', false), parent: 'mid', state: 'working' },
          { ...fact('alone', false), state: 'working' },
          fact('rests', false),
        ],
      }),
    )
    s.subscription(
      s.subscriptions.find(each => each.startsWith('counts:')) ?? '',
      ThreadListMessage.LoadedCounts({
        counts: counts({
          all: 6,
          working: 3,
          inLine: 1,
          elsewhere: [{ name: 'build-box', working: 1, inLine: 0, waiting: 0 }],
          sections: { active: 2, idle: 1 },
          activeSubagents: [
            { thread: 'works', ancestors: ['lead'] },
            { thread: 'grand', ancestors: ['lead', 'mid'] },
          ],
          runningThreads: [
            { thread: 'works', ancestors: ['lead'] },
            { thread: 'grand', ancestors: ['lead', 'mid'] },
            { thread: 'alone', ancestors: [] },
          ],
        }),
      }),
    )
    const fold = () => s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
    const says = (words: string, card: string) => {
      s.expect(Locator.inside(Locator.attr('id', 'section-running'), Locator.attr('data-part', 'section-count'))).toHaveText(words)
      // A phone's card over the list, beside Earlier's, has room for the first number.
      s.expect(Locator.attr('data-summary', 'running')).toHaveText(`${card}Running`)
    }
    const drawn = (rows: number) => {
      for (const id of ['works', 'grand']) s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', id))).toHaveCount(rows)
    }
    const choose = (shows: 'subagents' | 'parents') =>
      s.childEmit(Menu, 'view-menu-running', MenuEvents.Picked({ value: `running:${shows}` })).resolve(RememberListDisplay, Component.noop)

    return { s, fold, says, drawn, choose }
  })

  it.effect('scene: Running shows redraws one tree at once: a row per subagent or the parents alone, with one number', () =>
    Effect.gen(function* () {
      const { s, fold, says, drawn, choose } = yield* mixedTree
      // Never chosen on this device: every subagent.
      s.expect(Locator.attr('data-list-option', 'view:running')).toHaveText('Running showsEvery subagent')
      const nested = () => {
        drawn(1)
        s.expect(Locator.attr('data-thread', 'works')).toHaveAttribute('data-child-of', 'lead')
        s.expect(Locator.attr('data-thread', 'grand')).toHaveAttribute('data-child-of', 'mid')
      }
      nested()
      says('3 · 1 in line · 1 on build-box', '3')
      fold()
      drawn(0)
      says('3 · 1 in line · 1 on build-box', '3')

      choose('parents')
      drawn(0)
      says('3 · 1 in line · 1 on build-box', '3')
      fold()
      nested()
      says('3 · 1 in line · 1 on build-box', '3')

      choose('subagents')
      says('3 · 1 in line · 1 on build-box', '3')
      fold()
      drawn(0)
      says('3 · 1 in line · 1 on build-box', '3')
    }),
  )

  it.effect('scene: Running shows is kept on this device, and a subagent it takes off the list leaves the selection', () =>
    Effect.gen(function* () {
      yield* foldedSubagents
      const { s, drawn } = yield* mixedTree
      drawn(1)
      const picked = Locator.attr('id', 'selection-count')
      s.click(Locator.attr('id', 'thread-select-start'))
      for (const id of ['alone', 'works']) s.click(Locator.inside(Locator.attr('data-thread', id), Locator.attr('type', 'checkbox')))
      s.expect(picked).toHaveText('2 selected')
      s.childEmit(Menu, 'view-menu-running', MenuEvents.Picked({ value: 'running:parents' }))
      s.expectExact(RememberListDisplay.make({ display: { dense: true, modelNames: false, expandSubagents: false, runningShows: 'parents' } })).resolve(
        RememberListDisplay,
        Component.noop,
      )
      s.expect(picked).toHaveText('1 selected')
    }),
  )

  it.effect('scene: folding a parent takes its hidden subagent out of the selection, and Done leaves the working row selected', () =>
    Effect.gen(function* () {
      const { s, fold } = yield* mixedTree
      // Its subagents work, so lead is open by itself: mid is a row on screen.
      s.expect(Locator.attr('data-thread', 'mid')).toHaveAttribute('data-child-of', 'lead')
      const picked = Locator.attr('id', 'selection-count')
      s.click(Locator.attr('id', 'thread-select-start'))
      for (const id of ['mid', 'alone']) s.click(Locator.inside(Locator.attr('data-thread', id), Locator.attr('type', 'checkbox')))
      s.expect(picked).toHaveText('2 selected')
      // mid does not run, so the fold draws it nowhere: it leaves the batch with the screen.
      fold()
      s.expect(Locator.attr('data-thread', 'mid')).toBeAbsent()
      s.expect(picked).toHaveText('1 selected')
      s.click(Locator.attr('id', 'done-selected')).expectNone()
      s.expect(Locator.attr('id', 'selection-error')).toHaveText('alone is working. Left selected. Retry later.')
    }),
  )

  it.effect('scene: closing "N finished" takes the subagents it hides out of the selection', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('works', 8), thread('settled', 7), thread('alone', 6)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('works', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            { ...fact('settled', false), parent: 'lead' },
            { ...fact('alone', false), state: 'working', activity: 'Thinking' },
          ],
        }),
      )
      // Its subagent works, so lead is open by itself; the settled one stays behind its line.
      s.expect(Locator.attr('data-thread', 'settled')).toBeAbsent()
      const line = Locator.attr('data-row-children-finished', 'lead')
      s.click(line)
      s.expect(Locator.attr('data-thread', 'settled')).toHaveAttribute('data-child-of', 'lead')
      const picked = Locator.attr('id', 'selection-count')
      s.click(Locator.attr('id', 'thread-select-start'))
      for (const id of ['settled', 'alone']) s.click(Locator.inside(Locator.attr('data-thread', id), Locator.attr('type', 'checkbox')))
      s.expect(picked).toHaveText('2 selected')
      // Closing the line draws it nowhere: it leaves the batch with the screen.
      s.click(line)
      s.expect(Locator.attr('data-thread', 'settled')).toBeAbsent()
      s.expect(picked).toHaveText('1 selected')
    }),
  )

  it.effect('scene: a selected subagent that finishes by itself leaves the selection', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('works', 8), thread('ends', 7), thread('alone', 6)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('works', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            { ...fact('ends', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            fact('alone', false),
          ],
        }),
      )
      s.expect(Locator.attr('data-thread', 'ends')).toHaveAttribute('data-child-of', 'lead')
      const picked = Locator.attr('id', 'selection-count')
      s.click(Locator.attr('id', 'thread-select-start'))
      for (const id of ['ends', 'alone']) s.click(Locator.inside(Locator.attr('data-thread', id), Locator.attr('type', 'checkbox')))
      s.expect(picked).toHaveText('2 selected')
      // The row stays selected until it actually moves behind the finished line.
      s.subscription(Subscription.keyOf('facts', ['', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('ends', false), parent: 'lead' }] }))
      s.expect(picked).toHaveText('2 selected')
      s.subscription('clock', ThreadListMessage.Ticked({ now: 130_000 }))
      s.expect(Locator.attr('data-thread', 'ends')).toBeAbsent()
      s.expect(picked).toHaveText('1 selected')
      s.click(Locator.attr('id', 'done-selected'))
        .expectExact(MarkThread.make({ threadId: 'alone', mark: 'done', selection: ['alone'] }))
        .resolve(MarkThread, ThreadListMessage.RemoteMarked())
    }),
  )

  it.effect('scene: a selected subagent whose last step ends leaves the selection', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('works', 8), thread('ends', 7), thread('alone', 6)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('works', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            { ...fact('ends', false), parent: 'lead' },
            fact('alone', false),
          ],
        }),
      )
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'ends', state: 'running' } }))
      s.expect(Locator.attr('data-thread', 'ends')).toHaveAttribute('data-child-of', 'lead')
      const picked = Locator.attr('id', 'selection-count')
      s.click(Locator.attr('id', 'thread-select-start'))
      for (const id of ['ends', 'alone']) s.click(Locator.inside(Locator.attr('data-thread', id), Locator.attr('type', 'checkbox')))
      s.expect(picked).toHaveText('2 selected')
      // Even at expiry, a press in progress keeps its target.
      s.mounted(RowPrefetch, ThreadListMessage.ListHeld({ held: true }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'ends', state: null } }))
      s.subscription('clock', ThreadListMessage.Ticked({ now: 130_000 }))
      s.expect(Locator.attr('data-thread', 'ends')).toHaveAttribute('data-child-of', 'lead')
      s.expect(picked).toHaveText('2 selected')
      s.mounted(RowPrefetch, ThreadListMessage.ListHeld({ held: false }))
      s.expect(Locator.attr('data-thread', 'ends')).toBeAbsent()
      s.expect(picked).toHaveText('1 selected')
      s.click(Locator.attr('id', 'done-selected'))
        .expectExact(MarkThread.make({ threadId: 'alone', mark: 'done', selection: ['alone'] }))
        .resolve(MarkThread, ThreadListMessage.RemoteMarked())
    }),
  )

  it.effect('scene: a row archived here leaves at once, with the pointer still on the list', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 9), thread('b', 8)])
      s.mounted(RowPrefetch, ThreadListMessage.ListHeld({ held: true }))
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      s.subscription('clock', ThreadListMessage.Archived({ threadId: 'a', also: [] }))
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
      // The next change that comes by itself holds the rows as they are now.
      s.subscription('clock', ThreadListMessage.Ticked({ now: 130_000 }))
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'b')).toExist()
    }),
  )

  it.effect('scene: a row purged here leaves at once, with the pointer still on the list', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 9), thread('b', 8)])
      s.mounted(RowPrefetch, ThreadListMessage.ListHeld({ held: true }))
      s.subscription('clock', ThreadListMessage.Purged({ threadId: 'a', purged: ['a'], reason: '', forksLeft: 0 }))
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'b')).toExist()
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 8)], next: null, append: false, empty: [], asked: 1 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    }),
  )

  it.effect('scene: closing "N waiting" takes the subagents it hides out of the selection', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('works', 8), thread('parked', 7), thread('alone', 6)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('works', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            // It waits on a timer, so it goes on by itself: behind the line, drawn once that line opened.
            { ...fact('parked', false), state: 'waiting', wake: { on: 'a timer', at: 4_000_000_000_000 }, parent: 'lead' },
            { ...fact('alone', false), state: 'working', activity: 'Thinking' },
          ],
        }),
      )
      s.expect(Locator.attr('data-thread', 'parked')).toBeAbsent()
      const line = Locator.attr('data-row-children-waiting', 'lead')
      s.expect(line).toHaveText('1 waiting · resumes by itself')
      s.click(line)
      s.expect(Locator.attr('data-thread', 'parked')).toHaveAttribute('data-child-of', 'lead')
      const picked = Locator.attr('id', 'selection-count')
      s.click(Locator.attr('id', 'thread-select-start'))
      for (const id of ['parked', 'alone']) s.click(Locator.inside(Locator.attr('data-thread', id), Locator.attr('type', 'checkbox')))
      s.expect(picked).toHaveText('2 selected')
      s.click(line)
      s.expect(Locator.attr('data-thread', 'parked')).toBeAbsent()
      s.expect(picked).toHaveText('1 selected')
    }),
  )

  it.effect('scene: a subagent that asks for the person is drawn with either choice', () =>
    Effect.gen(function* () {
      const { s, fold, choose } = yield* mixedTree
      fold()
      choose('parents')
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('works', false), parent: 'lead', state: 'waiting', waitingOn: 'question' }] }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'works'))).toExist()
    }),
  )

  // Orchestrator 2026-12-23: one count, one place. The numbers are those `threads.counts` gives the shared scene
  // (`plugins/agent-loop/test/thread-facts.test.ts`, "the bar, the list and a folded parent say the same numbers").
  it.effect('scene: Running says what the status bar says: running, in line, and a paired server apart', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('works', 8), thread('next', 7), thread('later', 6), thread('alone', 5), thread('third', 4)], {
        facts: 'pending',
      })
      const queued = (id: string, place: string) => ({ ...fact(id, false), state: 'waiting' as const, inLine: true, activity: `Waiting to start, ${place}` })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'waiting', wake: { on: '2 runs to finish', at: null } },
            { ...fact('works', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            { ...queued('next', 'next'), parent: 'lead' },
            { ...queued('later', '1 ahead'), parent: 'lead' },
            { ...fact('alone', false), state: 'working', activity: 'Using Bash' },
            queued('third', '2 ahead'),
          ],
        }),
      )
      s.subscription(
        s.subscriptions.find(each => each.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 6,
            working: 2,
            inLine: 3,
            elsewhere: [{ name: 'build-box', working: 1, inLine: 0, waiting: 0 }],
            subagents: [{ thread: 'lead', working: 1, inLine: 2, waiting: 1, asks: 1 }],
            sections: { active: 3 },
            runningThreads: ['alone', 'works'].map(id => ({ thread: id, ancestors: [] })),
          }),
        }),
      )
      const header = Locator.inside(Locator.attr('id', 'section-running'), Locator.attr('data-part', 'section-count'))
      s.expect(header).toHaveText('2 · 3 in line · 1 on build-box')
      // Folded or opened, the parent's own line reads the counts, also for a subagent this list holds no row for.
      s.expect(Locator.inside(Locator.attr('data-thread', 'lead'), Locator.attr('data-part', 'row-detail'))).toHaveText(/1 running · 2 in line · 1 waiting$/)
      s.childEmit(Menu, 'view-menu-running', MenuEvents.Picked({ value: 'running:parents' })).resolve(RememberListDisplay, Component.noop)
      s.expect(header).toHaveText('2 · 3 in line · 1 on build-box')
    }),
  )

  it.effect("scene: a phone's card over the list says the number Running's header starts with, and Waiting when nothing runs", () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('works', 9), thread('next', 8), thread('rests', 7)], { facts: 'pending' })
      const read = (state: 'working' | 'idle', working: number) => {
        s.subscription(
          s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
          ThreadListMessage.LoadedFacts({
            facts: [
              { ...fact('works', false), state },
              { ...fact('next', false), state: 'waiting', inLine: true, activity: 'Waiting to start, next' },
              fact('rests', false),
            ],
          }),
        )
        s.subscription(
          s.subscriptions.find(each => each.startsWith('counts:')) ?? '',
          ThreadListMessage.LoadedCounts({
            counts: counts({
              all: 3,
              working,
              inLine: 1,
              sections: { active: working + 1, idle: 1 },
              runningThreads: working === 0 ? [] : [{ thread: 'works', ancestors: [] }],
            }),
          }),
        )
      }
      const card = Locator.attr('data-summary', 'running')
      read('working', 1)
      s.expect(card).toHaveText('1Running')
      s.childEmit(Menu, 'view-menu-running', MenuEvents.Picked({ value: 'running:parents' })).resolve(RememberListDisplay, Component.noop)
      s.expect(card).toHaveText('1Running')
      read('idle', 0)
      s.expect(card).toHaveText('1Waiting')
    }),
  )

  // Owner 2026-12-23: two threads that only waited were "shown as running", "just plain wrong".
  it.effect('scene: a thread that only waits leaves Running for Waiting after two minutes, by the list clock alone', () =>
    Effect.gen(function* () {
      const minute = 60_000
      const s = yield* loadedScene([thread('works', 9), thread('waits', 8)], { facts: 'pending' })
      const read = (waits: 'waiting' | 'working') => {
        s.subscription(
          s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
          ThreadListMessage.LoadedFacts({
            facts: [
              { ...fact('works', false), state: 'working' },
              waits === 'working'
                ? { ...fact('waits', false), state: 'working' }
                : { ...fact('waits', false), state: 'waiting', backgroundJobs: 1, waitReason: 'pnpm build', startedAt: 1, endedAt: 10_000 },
            ],
          }),
        )
      }
      read('waiting')
      s.subscription(
        s.subscriptions.find(each => each.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({ all: 2, working: 1, sections: { active: 2 }, runningThreads: [{ thread: 'works', ancestors: [] }] }),
        }),
      )
      const under = (section: string) => Locator.inside(Locator.attr('data-section', section), Locator.attr('data-thread', 'waits'))
      const header = (section: string) => Locator.inside(Locator.attr('id', `section-${section}`), Locator.attr('data-part', 'section-count'))
      s.expect(under('running')).toExist()
      s.expect(Locator.attr('data-section', 'waiting')).toBeAbsent()
      // The words say that it waits from the first moment, only its place comes later.
      s.expect(Locator.inside(Locator.attr('data-thread', 'waits'), Locator.attr('data-part', 'row-glyph'))).toHaveText('Waiting · pnpm build')

      s.subscription('clock', ThreadListMessage.Ticked({ now: 10_000 + 2 * minute }))
      s.expect(under('waiting')).toExist()
      s.expect(under('running')).toBeAbsent()
      s.expect(header('waiting')).toHaveText('1')
      s.expect(header('running')).toHaveText('1')
      assert.deepStrictEqual(
        Locator.all(s.root, Locator.attr('data-section')).map(node => node.attrs?.['data-section']),
        ['running', 'waiting'],
      )

      s.click(Locator.attr('id', 'section-waiting')).resolve(RememberListFolds, Component.noop)
      s.expect(under('waiting')).toBeAbsent()
      s.expect(Locator.attr('id', 'section-waiting')).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('scene: with nothing at work, an older count draws no empty Running over the rows that wait', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('waits', 9), thread('rests', 8)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('waits', false), state: 'waiting', backgroundJobs: 1, startedAt: 1, endedAt: 10_000 }, fact('rests', false)],
        }),
      )
      s.subscription(
        s.subscriptions.find(each => each.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 2, sections: { active: 1, idle: 1 } }) }),
      )
      s.subscription('clock', ThreadListMessage.Ticked({ now: 200_000 }))
      s.expect(Locator.attr('data-section', 'running')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('id', 'section-waiting'), Locator.attr('data-part', 'section-count'))).toHaveText('1')
      s.expect(Locator.attr('data-summary', 'waiting')).toHaveText('1Waiting')
    }),
  )

  it.effect('scene: a parent whose own turn ended stands with its subagents that only wait, and a wake that will never come needs the person', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('child', 8), thread('stuck', 7)], { facts: 'pending' })
      const child = (state: 'working' | 'waiting') =>
        s.subscription(
          s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
          ThreadListMessage.LoadedFacts({
            facts: [
              fact('lead', false),
              { ...fact('child', false), parent: 'lead', state, ...(state === 'waiting' ? { wake: { on: 'a landing', at: null }, endedAt: 1 } : {}) },
              { ...fact('stuck', false), state: 'waiting', wake: { on: 'a message', at: null, dead: 'its sender is archived' }, endedAt: 1 },
            ],
          }),
        )
      child('waiting')
      const counted = (working: number) =>
        s.subscription(
          s.subscriptions.find(each => each.startsWith('counts:')) ?? '',
          ThreadListMessage.LoadedCounts({
            counts: counts({
              all: 3,
              working,
              subagents: [{ thread: 'lead', working, inLine: 0, waiting: 1 - working, asks: 0 }],
              sections: { 'needs-you': 1, waiting: 1 - working, active: working },
              activeSubagents: [{ thread: 'child', ancestors: ['lead'] }],
            }),
          }),
        )
      counted(0)
      s.subscription('clock', ThreadListMessage.Ticked({ now: 200_000 }))
      const under = (section: string, id: string) => Locator.inside(Locator.attr('data-section', section), Locator.attr('data-thread', id))
      s.expect(under('waiting', 'lead')).toExist()
      s.expect(under('needs-you', 'stuck')).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'lead'), Locator.attr('data-part', 'row-glyph'))).toHaveText('Its subagents are waiting')
    }),
  )

  // PR #153 group 3, found while chasing a phone list jump that had another cause: a subagent made a moment ago came
  // back on a re-read first page, still empty, before its facts named its parent. It was counted as an empty draft for
  // that moment, and the folded Empty drafts line under every row could lift a list whose newest rows sit at the bottom.
  it.effect('scene: a new subagent a re-read page brings before its facts is never an empty draft while a tree is at work', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('works', 8)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({ facts: [fact('lead', false), { ...fact('works', false), state: 'working', parent: 'lead' }] }),
      )
      s.subscription(
        s.subscriptions.find(each => each.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 2,
            working: 1,
            subagents: [{ thread: 'lead', working: 1, inLine: 0, waiting: 0, asks: 0 }],
            sections: { active: 1 },
            activeSubagents: [{ thread: 'works', ancestors: ['lead'] }],
          }),
        }),
      )
      s.expect(Locator.attr('data-thread', 'works')).toHaveAttribute('data-child-of', 'lead')
      const fresh = [thread('fresh', 10), thread('lead', 9), thread('works', 8)]
      // The feed restarts: the list reads its first page again, and the subagent made a moment ago is on it, still empty.
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Snapshot', threads: fresh } }))
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: fresh, next: null, append: false, empty: ['fresh'] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 12_000 }))
      s.expect(Locator.attr('data-extra-group', 'drafts')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'fresh')).toBeAbsent()
      // Its facts place it under its parent: still no draft.
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [fact('lead', false), { ...fact('works', false), state: 'working', parent: 'lead' }, { ...fact('fresh', false, true), parent: 'lead' }],
        }),
      )
      s.expect(Locator.attr('data-extra-group', 'drafts')).toBeAbsent()
    }),
  )

  // A parent's facts can count a subagent made a moment ago before its row is read. Taken for a finished one, it drew a
  // "1 finished" line under the running ones that lifted a phone list, and the line stayed as "0 finished".
  it.effect('scene: a subagent counted before its row is read is never drawn as a finished line', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('works', 8)], { facts: 'pending' })
      const facts = (subagents: number, made = false) =>
        s.subscription(
          s.subscriptions.findLast(each => each.startsWith('facts:')) ?? '',
          ThreadListMessage.LoadedFacts({
            facts: [
              { ...fact('lead', false), state: 'working', activity: 'Thinking', subagents },
              { ...fact('works', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
              ...(made ? [{ ...fact('fresh', false), state: 'working' as const, activity: 'Thinking', parent: 'lead' }] : []),
            ],
          }),
        )
      facts(1)
      s.subscription(
        s.subscriptions.find(each => each.startsWith('children::lead')) ?? '',
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [thread('works', 8)], next: null }),
      )
      s.expect(Locator.attr('data-thread', 'works')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toBeAbsent()
      // The lead's page is whole: the second one its facts count is new, not one of its finished ones.
      facts(2)
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toBeAbsent()
      const fresh = [thread('fresh', 10), thread('lead', 9), thread('works', 8)]
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Snapshot', threads: fresh } }))
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: fresh, next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 12_000 }))
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toBeAbsent()
      facts(2, true)
      s.expect(Locator.attr('data-thread', 'fresh')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toBeAbsent()
    }),
  )

  // The counts come with their next read, a turn's end at once: an older count must not hold the parent under Running.
  it.effect('scene: a parent leaves Running when its last subagent ends, while the counts still say one works', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('works', 8)], { facts: 'pending' })
      const facts = (state: 'working' | 'idle') =>
        s.subscription(
          s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
          ThreadListMessage.LoadedFacts({ facts: [fact('lead', false), { ...fact('works', false), state, parent: 'lead' }] }),
        )
      const counted = (activeSubagents: ReadonlyArray<string>, working: number) =>
        s.subscription(
          s.subscriptions.find(each => each.startsWith('counts:')) ?? '',
          ThreadListMessage.LoadedCounts({
            counts: counts({
              all: 2,
              working,
              subagents: [{ thread: 'lead', working, inLine: 0, waiting: 0, asks: 0 }],
              sections: { active: 1 },
              activeSubagents: activeSubagents.map(id => ({ thread: id, ancestors: ['lead'] })),
            }),
          }),
        )
      const lead = Locator.attr('data-thread', 'lead')
      facts('working')
      counted(['works'], 1)
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), lead)).toExist()
      facts('idle')
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), lead)).toExist()
      s.expect(Locator.inside(lead, Locator.attr('data-part', 'row-detail'))).toHaveText('0 running')
      // One this list read nothing about is known by the counts alone: it holds the parent there.
      counted(['works', 'unread'], 1)
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), lead)).toExist()
      s.expect(Locator.inside(lead, Locator.attr('data-part', 'row-detail'))).toHaveText(/1 running$/)
    }),
  )

  it.effect('scene: a turn in line says its place, also once it is live, and never that it waits for the person', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('third', 4), thread('asks', 3)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('third', false), state: 'waiting', inLine: true, activity: 'Waiting to start, 2 ahead' },
            { ...fact('asks', false), state: 'waiting', waitingOn: 'Bash' },
          ],
        }),
      )
      const third = Locator.attr('data-thread', 'third')
      const says = () => {
        s.expect(Locator.inside(Locator.attr('data-section', 'running'), third)).toExist()
        // A compact row has one line: the place stands in the column that is never cut, so a long title gives way first.
        s.expect(Locator.inside(third, Locator.attr('data-part', 'row-detail'))).toBeAbsent()
        s.expect(Locator.inside(third, Locator.attr('data-part', 'row-age'))).toHaveText('2 ahead')
        s.expect(Locator.inside(third, Locator.attr('data-part', 'row-glyph'))).toHaveAttribute('data-state', 'background')
        s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'asks'))).toExist()
      }
      says()
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'third', state: 'waiting' } }))
      says()
      // Its second line has room for the sentence, so the age is an age again.
      listOption(s, 'display:dense')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.inside(third, Locator.attr('data-part', 'row-detail'))).toHaveText('Waiting to start, 2 ahead')
      s.expect(Locator.inside(third, Locator.attr('data-part', 'row-age'))).toHaveText(/^(?!2 ahead)/)
    }),
  )

  // Owner 2026-12-23: a parent with 438 finished subagents drew one of its two working ones.
  it.effect('draws every busy child among 400 finished ones, with no other list to draw them', () =>
    Effect.gen(function* () {
      const finished = Array.from({ length: 400 }, (_, index) => `done-${String(index).padStart(3, '0')}`)
      const s = yield* loadedScene([thread('lead', 900), ...finished.map((id, index) => thread(id, 800 - index)), thread('late', 2), thread('parked', 1)], {
        facts: 'pending',
      })
      const key = s.subscriptions.find(each => each.startsWith('facts:')) ?? ''
      s.subscription(
        key,
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            ...finished.map(id => ({ ...fact(id, false), parent: 'lead' })),
            { ...fact('late', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            { ...fact('parked', false), state: 'waiting', wake: { on: '2 runs to finish', at: null }, parent: 'lead' },
          ],
        }),
      )
      s.expect(Locator.attr('data-thread', 'late')).toHaveAttribute('data-child-of', 'lead')
      // The one parked on a wake goes on by itself: it is counted on its line, and drawn once that line is opened.
      s.expect(Locator.attr('data-thread', 'parked')).toBeAbsent()
      s.expect(Locator.attr('data-row-children-waiting', 'lead')).toHaveText('1 waiting')
      s.click(Locator.attr('data-row-children-waiting', 'lead'))
      s.expect(Locator.attr('data-thread', 'parked')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.inside(Locator.attr('data-thread', 'parked'), Locator.text('Waiting · 2 runs to finish'))).toExist()
      s.expect(Locator.attr('data-thread', 'done-000')).toBeAbsent()
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('400 finished')
    }),
  )

  // Owner 2026-12-23: "we went from not enough to too many", 11 at work among far more rows. One that waits on its own is
  // one counted line; one that works, asks for the person or failed is always drawn.
  it.effect('scene: folds the subagents that wait on their own into one counted line, and no other', () =>
    Effect.gen(function* () {
      const ids = ['works', 'asks', 'unsaid', 'failed', 'on-wake', 'on-jobs', 'on-quota', 'done']
      const s = yield* loadedScene([thread('lead', 20), ...ids.map((id, index) => thread(id, index + 1))], { facts: 'pending' })
      const child = (id: string) => ({ ...fact(id, false), parent: 'lead' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...child('works'), state: 'working', activity: 'Using Bash', startedAt: 10_000 - 300_000 },
            { ...child('asks'), state: 'waiting', waitingOn: 'Bash', wake: { on: '2 runs to finish', at: null } },
            { ...child('unsaid'), state: 'waiting' },
            { ...child('failed'), state: 'failed' },
            { ...child('on-wake'), state: 'waiting', wake: { on: 'a timer', at: 4_000_000_000_000 } },
            { ...child('on-jobs'), state: 'waiting', backgroundJobs: 2, startedAt: 10_000 - 300_000, endedAt: 10_000 - 120_000 },
            { ...child('on-quota'), state: 'waiting', waitingOn: 'quota' },
            child('done'),
          ],
        }),
      )
      const nested = () => s.all(Locator.attr('data-child-of', 'lead')).map(node => node.attrs?.['data-thread'])
      const line = Locator.attr('data-row-children-waiting', 'lead')
      assert.deepStrictEqual(nested(), ['asks', 'failed', 'unsaid', 'works'])
      // A job and a quota name no time they go on: the line promises nothing for the three.
      s.expect(line).toHaveText('3 waiting')
      s.expect(line).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('1 finished')
      s.click(line)
      assert.deepStrictEqual(nested(), ['asks', 'failed', 'unsaid', 'works', 'on-jobs', 'on-quota', 'on-wake'])
      s.expect(line).toHaveText('3 waiting')
      s.expect(line).toHaveAttribute('aria-expanded', 'true')
      // A timer's row says when it goes on, where the others say how long ago they moved.
      s.expect(Locator.inside(Locator.attr('data-thread', 'on-wake'), Locator.attr('data-part', 'row-age'))).toHaveText(/2096$/)
      // Owner 2026-12-24: a row gives the time in its present state, not since the thread last changed.
      const ageOf = (id: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', 'row-age'))
      s.expect(ageOf('works')).toHaveText('5m')
      s.expect(ageOf('on-jobs')).toHaveText('2m')
      // Folding the row folds the line with it, as its finished ones; its own second line then counts them.
      const split = Locator.inside(Locator.attr('data-thread', 'lead'), Locator.attr('data-part', 'row-detail'))
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(split).toHaveText(/1 running · 3 waiting$/)
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(line).toHaveText('3 waiting')
      // What it waited for came: it works again, and leaves the line at once.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'on-wake', state: 'running' } }))
      s.expect(Locator.attr('data-thread', 'on-wake')).toHaveAttribute('data-child-of', 'lead')
      s.expect(line).toHaveText('2 waiting')
    }),
  )

  it.effect('scene: the waiting line says they resume by themselves only when each one has a wake set for a known time', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('first', 8), thread('second', 7)], { facts: 'pending' })
      const timer = { on: 'a timer', at: 4_000_000_000_000 }
      const read = (second: Partial<ThreadFacts>) =>
        s.subscription(
          s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
          ThreadListMessage.LoadedFacts({
            facts: [
              { ...fact('lead', false), state: 'working', activity: 'Thinking' },
              { ...fact('first', false), state: 'waiting', wake: timer, parent: 'lead' },
              { ...fact('second', false), parent: 'lead', ...second },
            ],
          }),
        )
      const line = Locator.attr('data-row-children-waiting', 'lead')
      read({ state: 'waiting', wake: timer })
      s.expect(line).toHaveText('2 waiting · resume by themselves')
      read({ state: 'waiting', wake: { on: '1 run to finish', at: null } })
      s.expect(line).toHaveText('2 waiting')
      read({ state: 'waiting', backgroundJobs: 1 })
      s.expect(line).toHaveText('2 waiting')
      read({ state: 'idle' })
      s.expect(line).toHaveText('1 waiting · resumes by itself')
    }),
  )

  it.effect('scene: a waiting subagent stays drawn while one below it works or failed, and folds once that one finished', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('middle', 8), thread('below', 7)], { facts: 'pending' })
      const wake = { on: '1 run to finish', at: null }
      const read = (below: 'working' | 'failed' | 'idle') =>
        s.subscription(
          s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
          ThreadListMessage.LoadedFacts({
            facts: [
              { ...fact('lead', false), state: 'waiting', wake },
              { ...fact('middle', false), state: 'waiting', wake, parent: 'lead' },
              { ...fact('below', false), state: below, parent: 'middle' },
            ],
          }),
        )
      for (const below of ['working', 'failed'] as const) {
        read(below)
        s.expect(Locator.attr('data-thread', 'middle')).toHaveAttribute('data-child-of', 'lead')
        s.expect(Locator.attr('data-thread', 'below')).toHaveAttribute('data-child-of', 'middle')
        s.expect(Locator.attr('data-row-children-waiting', 'lead')).toBeAbsent()
      }
      read('idle')
      s.expect(Locator.attr('data-thread', 'middle')).toBeAbsent()
      s.expect(Locator.attr('data-row-children-waiting', 'lead')).toHaveText('1 waiting')
    }),
  )

  // Owner 2026-12-18: the running subagents under a working row blinked away and back. The row's island is cached by its
  // params, and they carried the subagent count: every new or settled subagent mounted a new island, which draws nothing
  // until its first read. It now takes whether the row has anything to list, which a new subagent leaves alone.
  it.effect('keeps one subagents island under a row while its subagents change', () =>
    Effect.gen(function* () {
      const before = pageRegistry.of()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageRegistry.provide(before)))
      pageRegistry.provide({ ...before, hasItems: slot => slot === 'thread.row.children' })
      const slotsBefore = slotSource()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(slotsBefore)))
      const drawn = new Set<string>()
      pageSlots.provide({
        ordered: (slot, params) => {
          if (slot !== 'thread.row.children') return []
          drawn.add(JSON.stringify(params))
          return [{ id: 'delegation.row' }]
        },
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      const s = yield* loadedScene([thread('lead', 3), thread('sub-a', 2), thread('sub-b', 1)], { facts: 'pending' })
      const facts = Subscription.keyOf('facts', ['lead,sub-a,sub-b', 0])
      s.subscription(
        facts,
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking', subagents: 1 },
            { ...fact('sub-a', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            fact('sub-b', false),
          ],
        }),
      )
      s.expect(Locator.attr('data-slot-item', 'delegation.row')).toHaveCount(1)
      // A second subagent starts: the next facts read says so.
      s.subscription(
        s.subscriptions.find(key => key.startsWith('facts:')) ?? facts,
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking', subagents: 2 },
            { ...fact('sub-a', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            { ...fact('sub-b', false), state: 'working', activity: 'Thinking', parent: 'lead' },
          ],
        }),
      )
      s.expect(Locator.attr('data-slot-item', 'delegation.row')).toHaveCount(1)
      assert.deepStrictEqual([...drawn], [JSON.stringify({ threadId: 'lead', active: 'true' })], 'one island input, so one island')
    }).pipe(Effect.scoped),
  )

  // Owner 2026-12-17: every old parent drew its finished subagents. Expand subagents opens a running or waiting parent
  // alone, and Only running subagents (a View option, on by default) draws just its running ones.
  it.effect('scene: a settled parent stays folded, a running one draws its running subagents, and the option draws them all', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene(
        [thread('lead', 6), thread('busy-sub', 5), thread('broke-sub', 4), thread('done-sub', 3), thread('old', 2), thread('old-sub', 1)],
        { facts: 'pending' },
      )
      s.subscription(
        Subscription.keyOf('facts', ['broke-sub,busy-sub,done-sub,lead,old,old-sub', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('busy-sub', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            { ...fact('done-sub', false), parent: 'lead' },
            { ...fact('broke-sub', false), state: 'failed', parent: 'lead' },
            fact('old', false),
            { ...fact('old-sub', false), parent: 'old' },
          ],
        }),
      )
      s.expect(Locator.attr('data-row-children', 'old')).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-thread', 'old-sub')).toBeAbsent()
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-thread', 'busy-sub')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'done-sub')).toBeAbsent()
      // A failed subagent still asks for the person: it stays drawn, and only the finished one is behind Show.
      s.expect(Locator.attr('data-thread', 'broke-sub')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('1 finished')
      listOption(s, 'display:runningSubagentsOnly')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.attr('data-thread', 'done-sub')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'old-sub')).toBeAbsent()
    }),
  )

  // Owner 2026-12-20: a failed subagent folded behind "Show N finished" under its running parent; once drawn whether
  // marked done or not, its Dismiss could not clear it.
  it.effect('scene: a failed subagent stays drawn under its running parent until Dismiss marks it done', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3), thread('broke-sub', 2), thread('done-sub', 1)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['broke-sub,done-sub,lead', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('done-sub', false), parent: 'lead' },
            { ...fact('broke-sub', false), state: 'failed', parent: 'lead' },
          ],
        }),
      )
      s.expect(Locator.attr('data-thread', 'broke-sub')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'done-sub')).toBeAbsent()
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('1 finished')
      // The failure sits with the running ones, above the line that holds the finished ones back.
      const lines = s.all(Locator.tag('li')).map(node => Locator.textOf(node))
      const failedAt = lines.findIndex(line => line.includes('broke-sub'), 1)
      const showAt = lines.indexOf('1 finished')
      assert.isTrue(failedAt !== -1 && showAt !== -1 && failedAt < showAt, `failed at ${failedAt}, Show at ${showAt}`)
      // Dismiss shares Done's check, so the row stays until the write succeeds.
      s.click(Locator.attr('data-row-dismiss', 'broke-sub'))
      s.expect(Locator.attr('data-thread', 'broke-sub')).toExist()
      s.expectExact(MarkThread.make({ threadId: 'broke-sub', mark: 'done' })).resolve(
        MarkThread,
        ThreadListMessage.Marked({ threadId: 'broke-sub', mark: 'done' }),
      )
      s.expect(Locator.attr('data-thread', 'broke-sub')).toBeAbsent()
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('2 finished')
    }),
  )

  // Owner 2026-12-28: opening a row with hundreds of subagents read 200 of them with their facts; the first page it draws is what
  // it reads now (`web.subagentsShown`), the count coming from the list's own facts.
  it.effect('scene: an opened row reads only its first subagent page, also a parent that holds its finished ones back', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['lead', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), state: 'working', activity: 'Thinking', subagents: 51 }] }),
      )
      assert.include(s.subscriptions, Subscription.keyOf('children:lead', ['lead', 8]))
    }),
  )

  // Owner 2026-12-20: after a reload the failed subagents sat in "Show 51 finished" for 12 to 30 s, then jumped out.
  it.effect('scene: a subagent page brings its facts, so a failed subagent is drawn as one at once', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['lead', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), state: 'working', activity: 'Thinking', subagents: 2 }] }),
      )
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({
          parent: 'lead',
          threads: [thread('broke-sub', 2), thread('done-sub', 1)],
          next: null,
          facts: [
            { ...fact('broke-sub', false), state: 'failed', parent: 'lead' },
            { ...fact('done-sub', false), parent: 'lead' },
          ],
        }),
      )
      s.expect(Locator.attr('data-thread', 'broke-sub')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'done-sub')).toBeAbsent()
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('1 finished')
    }),
  )

  // Owner 2026-12-17 (asked before): opening "92 subagents" drew all 92. An opened row draws `web.subagentsShown` (8),
  // running first then the latest, and each Show more reads and draws `web.subagentsMore` (20) more from the server.
  it.effect('draws the first eight subagents, running first, and Show more reads the next page by its cursor', () =>
    Effect.gen(function* () {
      yield* foldedSubagents
      const children = Array.from({ length: 12 }, (_, index) => ({ ...thread(`sub-${String(index + 1).padStart(2, '0')}`, 10 + index), createdAt: index + 1 }))
      const s = yield* loadedScene([thread('lead', 100), ...children], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', [['lead', ...children.map(child => child.id)].sort().join(','), 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            fact('lead', false),
            ...children.map(child => ({ ...fact(child.id, false), parent: 'lead', ...(child.id === 'sub-01' ? { state: 'working' as const } : {}) })),
          ],
        }),
      )
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.expect(Locator.attr('data-child-of', 'lead')).toHaveCount(8)
      s.expect(Locator.attr('data-thread', 'sub-01')).toExist()
      s.expect(Locator.attr('data-thread', 'sub-06')).toExist()
      s.expect(Locator.attr('data-thread', 'sub-05')).toBeAbsent()
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: children.slice(4).toReversed(), next: 'page-2' }),
      )
      s.click(Locator.attr('data-row-children-more', 'lead'))
      s.expectExact(LoadChildren.make({ parent: 'lead', limit: 20, cursor: 'page-2' })).resolve(
        LoadChildren,
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [...children.slice(0, 4).toReversed(), thread('sub-00', 5)], next: null }),
      )
      s.expect(Locator.attr('data-thread', 'sub-00')).toExist()
      s.expect(Locator.attr('data-child-of', 'lead')).toHaveCount(13)
      s.expect(Locator.attr('data-row-children-more', 'lead')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  // Owner 2026-12-19: the pinned orchestrator ("164 subagents") opened to rows finished 6 m to 5 h ago. An opened row
  // draws its running and waiting subagents; the finished ones wait behind "Show N finished", and the count stays whole.
  it.effect('scene: an opened row draws its running subagents and keeps the finished ones behind their counted line', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 9), thread('run', 8), thread('ask', 7), thread('old-a', 6), thread('old-b', 5)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['ask,lead,old-a,old-b,run', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), pinned: true, subagents: 164 },
            { ...fact('run', false), state: 'working', parent: 'lead' },
            { ...fact('ask', false), state: 'waiting', parent: 'lead' },
            { ...fact('old-a', false), parent: 'lead' },
            { ...fact('old-b', false), parent: 'lead' },
          ],
        }),
      )
      s.expect(Locator.attr('aria-label', 'Show 164 subagent threads of lead')).toExist()
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'run')).toExist()
      s.expect(Locator.attr('data-thread', 'ask')).toExist()
      s.expect(Locator.attr('data-thread', 'old-a')).toBeAbsent()
      // Until its subagent page answers, the count would be a guess (owner 2026-12-20: "Show 51 finished", then 49): the line keeps its place and names no number.
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText(/^Finished$/u)
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({
          parent: 'lead',
          threads: [thread('run', 8), thread('ask', 7), thread('old-a', 6), thread('old-b', 5)],
          next: 'page-2',
        }),
      )
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('162 finished')
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.expect(Locator.attr('data-thread', 'old-a')).toExist()
      s.expect(Locator.attr('data-thread', 'old-b')).toExist()
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveAttribute('aria-expanded', 'true')
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.expect(Locator.attr('data-thread', 'old-a')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  // Owner 2026-12-17: a sub-thread's own chevron flipped and drew none of its subagents.
  it.effect("scene: a sub-thread's chevron opens its own subagents under it", () =>
    Effect.gen(function* () {
      yield* foldedSubagents
      const s = yield* loadedScene([thread('lead', 3), thread('sub', 2), thread('grandchild', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['grandchild,lead,sub', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [fact('lead', false), { ...fact('sub', false), parent: 'lead' }, { ...fact('grandchild', false), parent: 'sub' }],
        }),
      )
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'grandchild')).toBeAbsent()
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.click(Locator.attr('data-row-children', 'sub')).resolve(RememberListFolds, Component.noop)
      s.click(Locator.attr('data-row-children-finished', 'sub'))
      s.expect(Locator.attr('data-child-of', 'sub')).toHaveAttribute('data-thread', 'grandchild')
    }).pipe(Effect.scoped),
  )

  // Owner 2026-12-17 (^qqr0hvsg): the list pages root threads only, so a sub-thread comes from its parent's subagent page;
  // its chevron flipped to "Hide finished" and never read its own subagents.
  it.effect("scene: a sub-thread read from its parent's subagent page opens its own subagents", () =>
    Effect.gen(function* () {
      yield* foldedSubagents
      const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 1 }] }))
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({
          parent: 'lead',
          threads: [thread('sub', 2)],
          next: null,
          facts: [{ ...fact('sub', false), parent: 'lead', subagents: 1 }],
        }),
      )
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.click(Locator.attr('data-row-children', 'sub')).resolve(RememberListFolds, Component.noop)
      s.subscription(
        Subscription.keyOf('children:sub', ['sub', 8]),
        ThreadListMessage.ReceivedChildren({
          parent: 'sub',
          threads: [thread('grandchild', 1)],
          next: null,
          facts: [{ ...fact('grandchild', false), parent: 'sub' }],
        }),
      )
      s.click(Locator.attr('data-row-children-finished', 'sub'))
      s.expect(Locator.attr('data-child-of', 'sub')).toHaveAttribute('data-thread', 'grandchild')
    }).pipe(Effect.scoped),
  )

  // Owner 2026-12-17: a subagent archived while its parent was open stayed under it until the page was reloaded.
  it.effect('scene: an archived subagent leaves its opened parent, from the watch feed and from its own row menu', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 100)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 2 }] }))
      // A settled parent stays folded: its chevron opens it.
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [thread('sub-a', 20), { ...thread('sub-b', 10), title: 'Second helper' }], next: null }),
      )
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.expect(Locator.attr('data-child-of', 'lead')).toHaveCount(2)
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'sub-a' } }))
      s.expect(Locator.attr('data-thread', 'sub-a')).toBeAbsent()
      const archived = raisedToasts()
      pick(s, 'sub-b', 'archive')
      s.resolve(ArchiveThread, ThreadListMessage.Archived({ threadId: 'sub-b', also: [] }))
      archived.off()
      s.expect(Locator.attr('data-thread', 'sub-b')).toBeAbsent()
      // The notice names the subagent by its title, not its id, and the page draws it (`shell-toast.ts`).
      assert.deepStrictEqual(archived.seen, [
        { message: 'Archived “Second helper”', action: { label: 'Undo', command: 'thread.unarchive', input: { threadIds: ['sub-b'] } } },
      ])
    }),
  )

  // Access taken away while the subagents of an opened row are being read (a `Removed` with no cursor: the thread did
  // not change, only who reads it). Planted fault: draw a subagent page's rows as they come, and the row is back.
  it.effect('scene: a subagent taken away while its page is read stays out when the page answers', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 100)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 2 }] }))
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'sub-a' } }))
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [thread('sub-a', 20), thread('sub-b', 10)], next: null }),
      )
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.expect(Locator.attr('data-thread', 'sub-b')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'sub-a')).toBeAbsent()
      // Opened again, the row asks after the removal: what that page holds this person reads now. Planted fault: leave
      // `asked` out of the read, and a subagent shared again never shows.
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expectExact(LoadChildren.make({ parent: 'lead', limit: 8, asked: 1 })).resolve(
        LoadChildren,
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [thread('sub-a', 20), thread('sub-b', 10)], next: null, asked: 1 }),
      )
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.expect(Locator.attr('data-thread', 'sub-a')).toHaveAttribute('data-child-of', 'lead')
    }),
  )

  // Archived elsewhere while the page is read (a `Removed` with a cursor; a subagent page has none). Planted fault: count
  // only the removals without a cursor, and the archived row is back.
  it.effect('scene: a subagent archived while its page is read stays out when the page answers', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 100)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 2 }] }))
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'sub-a', cursor: 'g:5' } }))
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [thread('sub-a', 20), thread('sub-b', 10)], next: null }),
      )
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.expect(Locator.attr('data-thread', 'sub-b')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'sub-a')).toBeAbsent()
    }),
  )

  // The list's page answers before the feed tells the archive it already holds. Planted fault: drop every change older
  // than that page, though the subagent page was read apart from it, and the archived row stays under its parent.
  it.effect('scene: a subagent archived before a newer page of the list leaves its opened parent when the feed says so', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 100)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 2 }] }))
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [thread('sub-a', 20), thread('sub-b', 10)], next: null }),
      )
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      relist(s, [thread('lead', 100)], 'g:6')
      s.expect(Locator.attr('data-child-of', 'lead')).toHaveCount(2)
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'sub-a', cursor: 'g:5' } }))
      s.expect(Locator.attr('data-thread', 'sub-a')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'sub-b')).toHaveAttribute('data-child-of', 'lead')
    }),
  )

  // Archived from its own tab while its parent's page is read, before the feed says so. Planted fault: take the row out
  // without telling the feed, and the page asked for before the archive draws it under its parent.
  it.effect('scene: a subagent archived here while its page is read stays out when the page answers', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 100)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 2 }] }))
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      const guess = { _tag: 'Archived', threadId: 'sub-a' } as const
      s.subscription('thread-guesses', ThreadListMessage.Guessed({ event: { id: 1, guess, step: 'held', at: 30 } }))
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [thread('sub-a', 20), thread('sub-b', 10)], next: null }),
      )
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.expect(Locator.attr('data-thread', 'sub-b')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'sub-a')).toBeAbsent()
    }),
  )
})

// Owner 2026-12-15: a reload opened every section again and folded every row's subagents.
describe('the thread list remembers what was folded on this device', () => {
  it.effect('scene: a folded group and a row whose subagents were folded come back after a reload', () =>
    Effect.gen(function* () {
      globalThis.localStorage.clear()
      const facts = [
        { ...fact('lead', false), state: 'working' as const, activity: 'Thinking' },
        { ...fact('sub', false), state: 'working' as const, parent: 'lead' },
        fact('quiet', false),
      ]
      const first = yield* loadedScene([thread('lead', 3), thread('sub', 2), thread('quiet', 1)])
      first.subscription(Subscription.keyOf('facts', ['lead,quiet,sub', 0]), ThreadListMessage.LoadedFacts({ facts }))
      first.click(Locator.attr('id', 'section-earlier'))
      const folded = RememberListFolds.make({ folds: { collapsed: ['section:earlier'], expandedParents: [], foldedParents: [] } })
      first.expectExact(folded).resolve(RememberListFolds, Component.noop)
      yield* folded.effect
      // A running row opens by itself: the press folds it, and the row is kept as folded.
      first.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'true')
      first.click(Locator.attr('data-row-children', 'lead'))
      const flipped = RememberListFolds.make({ folds: { collapsed: ['section:earlier'], expandedParents: [], foldedParents: ['lead'] } })
      first.expectExact(flipped).resolve(RememberListFolds, Component.noop)
      yield* flipped.effect

      const reloaded = yield* loadedScene([thread('lead', 3), thread('sub', 2), thread('quiet', 1)])
      reloaded.subscription(Subscription.keyOf('facts', ['lead,quiet,sub', 0]), ThreadListMessage.LoadedFacts({ facts }))
      reloaded.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('aria-expanded', 'false'))).toExist()
      reloaded.expect(Locator.attr('data-thread', 'quiet')).toBeAbsent()
      reloaded.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'false')
      reloaded.expect(Locator.attr('data-thread', 'sub')).toBeAbsent()
      globalThis.localStorage.clear()
    }).pipe(Effect.scoped),
  )

  // The flipped rows are thread ids that outlive their threads: the store keeps the most recent 200, not every one ever flipped.
  it.effect('scene: flipping one more row’s subagents past 200 forgets the oldest', () =>
    Effect.gen(function* () {
      const older = Array.from({ length: 200 }, (_, index) => `old-${index}`)
      globalThis.localStorage.setItem('notrecode.thread-list.folds', JSON.stringify({ collapsed: [], expandedParents: [], foldedParents: older }))
      const s = yield* loadedScene([thread('lead', 2), thread('sub', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['lead,sub', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('sub', false), parent: 'lead' },
          ],
        }),
      )
      s.click(Locator.attr('data-row-children', 'lead'))
      s.expectExact(RememberListFolds.make({ folds: { collapsed: [], expandedParents: [], foldedParents: [...older.slice(1), 'lead'] } })).resolve(
        RememberListFolds,
        Component.noop,
      )
      globalThis.localStorage.clear()
    }).pipe(Effect.scoped),
  )
})

// Owner 2026-12-19: after a reload the sidebar read ~95 idle threads and every subagent of a pinned thread, then drew 6.
// The end sentinel stayed in reach while new pages landed under the folded Done, so pages chained until every thread was
// loaded, and each page re-read the counts and every loaded row's facts. The list reads what it draws, when it draws it.
describe('the thread list reads only what it draws', () => {
  /** A first page in a scene, with the settle delay known (5 s at a clock of 10 s) and its facts answered. */
  const pagedScene = (threads: ReadonlyArray<Thread>, facts: ReadonlyArray<ReturnType<typeof fact>>, next: string | null = null) =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: {} }))
      const countsKey = s.subscriptions.find(key => key.startsWith('counts:'))
      if (countsKey === undefined) return assert.fail('a first page reads the counts')
      s.subscription(countsKey, ThreadListMessage.LoadedCounts({ counts: counts({ all: 40, settleAfter: 5_000, sections: { idle: 1, done: 39 } }) }))
      const factsKey = s.subscriptions.find(key => key.startsWith('facts:'))
      if (factsKey === undefined) return assert.fail('a first page reads its rows’ facts')
      s.subscription(factsKey, ThreadListMessage.LoadedFacts({ facts }))

      return s
    })

  it.effect('scene: a page whose rows all sit under the folded Earlier loads no next page by itself, Show older does', () =>
    Effect.gen(function* () {
      globalThis.localStorage.setItem('notrecode.thread-list.folds', JSON.stringify({ collapsed: ['section:earlier'], expandedParents: [] }))
      const s = yield* pagedScene(
        [thread('old-a', 2), thread('old-b', 1)],
        [
          { ...fact('old-a', false), settled: true },
          { ...fact('old-b', false), settled: true },
        ],
        'cursor-1',
      )
      const countsKey = s.subscriptions.find(key => key.startsWith('counts:'))
      s.expect(Locator.attr('data-thread', 'old-a')).toBeAbsent()
      s.expect(Locator.attr('id', 'threads-more')).toBeAbsent()
      s.click(Locator.attr('id', 'threads-older'))
      s.expectExact(LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('old-c', 0)], next: 'cursor-2', append: true, empty: [] }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      assert.include(s.subscriptions, countsKey, 'a next page is no change: the counts are not read again')
      assert.include(
        s.subscriptions,
        Subscription.keyOf('facts', ['old-c', 0]),
        'only the row never read is asked about, not the ones read under the folded Earlier',
      )
    }).pipe(Effect.ensuring(Effect.sync(() => globalThis.localStorage.clear()))),
  )

  // The first page's sentinel reads ahead two screens as before; a later page's sentinel reads on by itself only while
  // the end of the list is really in view, until the person scrolls.
  it.effect('scene: the first page’s end sentinel reads ahead as always, and a later page’s only until the person scrolls', () =>
    Effect.gen(function* () {
      /** Whether the scene renders exactly `mount`: a match acknowledges it, a mismatch throws naming the mounts it has. */
      const hasMount = (scene: HtmlScene.Steps<typeof ThreadListNoDeps>, mount: ReturnType<typeof ReachEdge>): boolean => {
        try {
          scene.expectMount(mount)
          return true
        } catch {
          return false
        }
      }
      const s = yield* pagedScene([thread('new-a', 2), thread('new-b', 1)], [fact('new-a', false), fact('new-b', false)], 'cursor-1')
      s.expectMount(ReachEdge({ edge: 'end' }))
      s.mounted(ReachEdge, undefined)
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('old-a', 0)], next: 'cursor-2', append: true, empty: [] }))
      // The sentinel of a page after the first is not the plain two-screen read-ahead: it waits for the end to be in view.
      assert.isFalse(hasMount(s, ReachEdge({ edge: 'end' })), 'a later page’s end sentinel is not the plain two-screen read-ahead')
      s.expectMount(ReachEdge({ edge: 'end', untilScroll: true }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    }),
  )

  it.effect('scene: a turn that moves reads the facts of the drawn rows again, not of the rows under the folded Earlier', () =>
    Effect.gen(function* () {
      globalThis.localStorage.setItem('notrecode.thread-list.folds', JSON.stringify({ collapsed: ['section:earlier'], expandedParents: [] }))
      // Pinned keeps the fresh row drawn while Earlier is folded.
      const s = yield* pagedScene(
        [thread('fresh', 9_000), thread('old', 1)],
        [
          { ...fact('fresh', false), pinned: true },
          { ...fact('old', false), settled: true },
        ],
      )
      s.click(Locator.attr('data-row-actions', 'fresh'))
      s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'done' }))
      s.resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'fresh', mark: 'done' }))
      const factsKey = s.subscriptions.find(key => key.startsWith('facts:'))
      assert.strictEqual(factsKey, Subscription.keyOf('facts', ['fresh', 1]))
    }).pipe(Effect.ensuring(Effect.sync(() => globalThis.localStorage.clear()))),
  )

  // Coordinator 2026-12-19: a row's age only guesses Done; the thread row does not say pinned or waiting. Its one facts
  // read still happens, so an old pinned orchestrator lands under Pinned.
  it.effect('scene: an old pinned row the settle delay placed under Done moves to Pinned once its facts are read', () =>
    Effect.gen(function* () {
      const s = yield* pagedScene([thread('fresh', 9_000), thread('lead', 1)], [fact('fresh', false), { ...fact('lead', false), pinned: true }])
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'lead'))).toExist()
    }),
  )

  it.effect('scene: after a reload only an opened row that is drawn reads its subagent page', () =>
    Effect.gen(function* () {
      globalThis.localStorage.setItem('notrecode.thread-list.folds', JSON.stringify({ collapsed: ['section:earlier'], expandedParents: ['lead', 'old-lead'] }))
      const s = yield* pagedScene(
        [thread('lead', 9_000), thread('old-lead', 1)],
        [
          { ...fact('lead', false), pinned: true, subagents: 164 },
          { ...fact('old-lead', false), settled: true, subagents: 40 },
        ],
      )
      assert.include(s.subscriptions, Subscription.keyOf('children:lead', ['lead', 8]))
      assert.notInclude(s.subscriptions, Subscription.keyOf('children:old-lead', ['old-lead', 8]), 'its row sits under the folded Earlier')
      globalThis.localStorage.clear()
    }).pipe(Effect.scoped),
  )
})

// Owner 2026-12-20, :7340: after a reload the sidebar re-arranged for seconds (every row under Earlier, then Running
// gaining and losing rows, one row drawn twice, the pinned row's subagents seconds later); folding a row's subagents
// dropped them and drew them again only once re-read; a subagent group named its parent by a raw id.
describe('the thread list first paint and subagent toggles', () => {
  it.effect('scene: a row stands once, unchecked until its facts are read, and a subagent is drawn only with the counts', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: {} }))
      // Both reads start before the first page lands.
      s.subscription(Subscription.keyOf('facts', ['', 0]), ThreadListMessage.ReadingFacts({ wanted: '', version: 0 }))
      const countsKey = s.subscriptions.find(key => key.startsWith('counts:')) ?? ''
      s.subscription(countsKey, ThreadListMessage.ReadingCounts())
      s.resolve(
        LoadThreadsPage,
        ThreadListMessage.ReceivedPage({ threads: [thread('lead', 3), thread('sub', 2), thread('quiet', 1)], next: null, append: false, empty: [] }),
      )
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      // The read that started before the page landed answers for no row: it says nothing of where they go.
      s.subscription(Subscription.keyOf('facts', ['', 0]), ThreadListMessage.LoadedFacts({ facts: [] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'quiet'))).toExist()
      s.expect(Locator.attr('data-part', 'list-checking')).toHaveText('Checking status…')
      s.subscription(
        Subscription.keyOf('facts', ['lead,quiet,sub', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('lead', false), pinned: true, subagents: 1 }, { ...fact('sub', false), state: 'working', parent: 'lead' }, fact('quiet', false)],
        }),
      )
      // The counts name the subagents at work: until then this one is listed nowhere, and only Pinned is counted.
      s.expect(Locator.inside(Locator.attr('data-section', 'earlier'), Locator.attr('data-thread', 'quiet'))).toExist()
      s.expect(Locator.attr('data-thread', 'quiet')).toHaveCount(1)
      s.expect(Locator.attr('data-thread', 'sub')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'section-count')).toHaveCount(1)
      s.expect(Locator.inside(Locator.attr('id', 'section-pinned'), Locator.text('1'))).toExist()
      s.subscription(
        countsKey,
        ThreadListMessage.LoadedCounts({
          counts: counts({ all: 2, pinned: 1, sections: { pinned: 1, idle: 1 }, activeSubagents: [{ thread: 'sub', ancestors: ['lead'] }] }),
        }),
      )
      // Its subagent works, so it is open by itself and reads its subagents before the sections are drawn.
      answerChildren(s, 'lead')
      s.expect(Locator.attr('data-threads-loading')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'lead'))).toExist()
      s.expect(Locator.attr('data-thread', 'sub')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-thread', 'sub')).toHaveCount(1)
    }),
  )

  it.effect('scene: a facts read that asked for no row leaves the rows not checked, also once the counts answered', () =>
    Effect.gen(function* () {
      globalThis.localStorage.clear()
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: {} }))
      s.subscription(Subscription.keyOf('facts', ['', 0]), ThreadListMessage.ReadingFacts({ wanted: '', version: 0 }))
      const countsKey = s.subscriptions.find(key => key.startsWith('counts:')) ?? ''
      s.subscription(countsKey, ThreadListMessage.ReadingCounts())
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('quiet', 1)], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription(countsKey, ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, sections: { idle: 1 } }) }))
      s.subscription(Subscription.keyOf('facts', ['', 0]), ThreadListMessage.LoadedFacts({ facts: [] }))
      const mark = Locator.inside(Locator.attr('data-thread', 'quiet'), Locator.attr('data-state', 'unchecked'))
      s.expect(mark).toExist()
      s.expect(Locator.attr('data-part', 'list-checking')).toHaveText('Checking status…')
      s.subscription(Subscription.keyOf('facts', ['quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('quiet', false)] }))
      s.expect(mark).toBeAbsent()
      s.expect(Locator.attr('data-part', 'list-checking')).toBeAbsent()
    }),
  )

  // Visual council pictures, 2026-12-24: a page just opened listed all eleven subagents under Running, nine of them waiting,
  // then dropped the nine once their states were read.
  it.effect('scene: subagents whose states are not read yet are not listed, and the waiting ones are never listed as running', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
      const factsKey = () => s.subscriptions.find(key => key.startsWith('facts:')) ?? ''
      const read = (wanted: string, facts: Extract<ThreadListMessage, { readonly _tag: 'LoadedFacts' }>['facts']) => {
        const key = factsKey()
        s.subscription(key, ThreadListMessage.ReadingFacts({ wanted, version: 0 }))
        s.subscription(factsKey(), ThreadListMessage.LoadedFacts({ facts }))
      }
      const countsKey = s.subscriptions.find(key => key.startsWith('counts:')) ?? ''
      s.subscription(countsKey, ThreadListMessage.ReadingCounts())
      read('lead', [{ ...fact('lead', false), subagents: 3 }])
      s.subscription(
        countsKey,
        ThreadListMessage.LoadedCounts({
          counts: counts({ all: 4, sections: { idle: 1 }, activeSubagents: ['works', 'waits', 'unanswered'].map(id => ({ thread: id, ancestors: ['lead'] })) }),
        }),
      )
      s.subscription(
        Subscription.keyOf('active-subagents', 'unanswered,waits,works'),
        ThreadListMessage.LoadedActiveSubagents({ threads: [thread('works', 2), thread('waits', 1), thread('unanswered', 1)], gone: [] }),
      )
      s.expect(Locator.attr('data-thread', 'lead')).toHaveCount(1)
      s.expect(Locator.attr('data-thread', 'waits')).toBeAbsent()
      // The read answers for two of them: the one it says nothing of is drawn rather than hidden for good.
      read('unanswered,waits,works', [
        { ...fact('works', false), parent: 'lead', state: 'working' },
        { ...fact('waits', false), parent: 'lead', state: 'waiting', wake: { on: '1 run to finish', at: null } },
      ])
      const running = (id: string) => Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', id))
      answerChildren(s, 'lead')
      s.expect(Locator.attr('data-threads-loading')).toBeAbsent()
      s.expect(running('works')).toExist()
      s.expect(running('unanswered')).toExist()
      s.expect(Locator.attr('data-thread', 'waits')).toBeAbsent()
      // One the counts name later waits for its own state too, unless a turn of it is seen running.
      s.subscription(
        s.subscriptions.find(key => key.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 6,
            sections: { idle: 1 },
            activeSubagents: ['works', 'waits', 'late', 'live'].map(id => ({ thread: id, ancestors: ['lead'] })),
          }),
        }),
      )
      s.subscription(activeSubagentKey(s) ?? '', ThreadListMessage.LoadedActiveSubagents({ threads: [thread('late', 1), thread('live', 1)], gone: [] }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'live', state: 'running' } }))
      s.expect(running('live')).toExist()
      s.expect(Locator.attr('data-thread', 'late')).toBeAbsent()
    }),
  )

  it.effect('scene: opened on the Running filter, the threads only the count names hold the skeleton until their states are read', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.threads.filter=working')
      const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
      const factsKey = () => s.subscriptions.find(key => key.startsWith('facts:')) ?? ''
      const read = (wanted: string, facts: Extract<ThreadListMessage, { readonly _tag: 'LoadedFacts' }>['facts']) => {
        s.subscription(factsKey(), ThreadListMessage.ReadingFacts({ wanted, version: 0 }))
        s.subscription(factsKey(), ThreadListMessage.LoadedFacts({ facts }))
      }
      const countsKey = s.subscriptions.find(key => key.startsWith('counts:')) ?? ''
      s.subscription(countsKey, ThreadListMessage.ReadingCounts())
      read('lead', [{ ...fact('lead', false), subagents: 1 }])
      s.subscription(
        countsKey,
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 3,
            sections: { idle: 1, active: 1, waiting: 0, failed: 1 },
            runningThreads: [
              { thread: 'stalled', ancestors: ['lead'] },
              { thread: 'older', ancestors: [] },
            ],
          }),
        }),
      )
      s.subscription(activeSubagentKey(s) ?? '', ThreadListMessage.LoadedActiveSubagents({ threads: [thread('stalled', 2), thread('older', 1)], gone: [] }))
      s.expect(Locator.attr('data-threads-loading')).toExist()
      read('older,stalled', [
        { ...fact('stalled', false), parent: 'lead', state: 'working', settled: true },
        { ...fact('older', false), state: 'working' },
      ])
      s.expect(Locator.attr('data-threads-loading')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'stalled')).toHaveCount(1)
      s.expect(Locator.attr('data-thread', 'older')).toHaveCount(1)
    }).pipe(Effect.scoped),
  )

  // Fault: a turn that ended while the page was offline sends no step, so a row read as working before it stayed under
  // Running, and its parent counted it, beside a status bar that did not (owner 2026-12-27: 8 against 13).
  it.effect('scene: a subagent the facts read as working leaves Running once the counts no longer name it, with no turn step', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3), thread('sub', 2), thread('solo', 1)], { facts: 'pending' })
      const factsKey = () => s.subscriptions.find(key => key.startsWith('facts:')) ?? ''
      const readWorking = (wanted: string) => {
        s.subscription(factsKey(), ThreadListMessage.ReadingFacts({ wanted, version: 0 }))
        s.subscription(
          factsKey(),
          ThreadListMessage.LoadedFacts({
            facts: [
              { ...fact('lead', false), subagents: 1 },
              { ...fact('sub', false), parent: 'lead', state: 'working' },
              { ...fact('solo', false), state: 'working' },
            ],
          }),
        )
      }
      const count = (running: boolean) => {
        const named = running
          ? [
              { thread: 'sub', ancestors: ['lead'] },
              { thread: 'solo', ancestors: [] },
            ]
          : []
        s.subscription(
          s.subscriptions.find(key => key.startsWith('counts:')) ?? '',
          ThreadListMessage.LoadedCounts({
            counts: counts({ all: 3, working: named.length, sections: { idle: 2 }, activeSubagents: named.slice(0, 1), runningThreads: named }),
          }),
        )
      }
      const running = Locator.attr('data-section', 'running')
      readWorking('lead,solo,sub')
      count(true)
      s.expect(running).toExist()
      assert.notInclude(factsKey(), 'solo')
      count(false)
      s.expect(running).toBeAbsent()
      // The drawn row is read again, and only it: how its turn ended is only in the facts.
      assert.include(factsKey(), 'solo')
      assert.notInclude(factsKey(), 'lead')
      // An answer read while the turn still ran lands after the counts: it does not bring the row back.
      readWorking('solo')
      s.expect(running).toBeAbsent()
      // The counts name it again: a new turn, and the row is back without a step.
      count(true)
      s.expect(running).toExist()
    }).pipe(Effect.scoped),
  )

  it.effect('scene: counts of one project say nothing of a running thread in another', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.threads.project=%2Fwork%2Falpha')
      const s = yield* loadedScene(
        [
          { ...thread('lead', 3), project: '/work/alpha' },
          { ...thread('sub', 2), project: '/work/beta' },
        ],
        { facts: 'pending' },
      )
      const factsKey = s.subscriptions.find(key => key.startsWith('facts:')) ?? ''
      s.subscription(
        factsKey,
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), subagents: 1 },
            { ...fact('sub', false), parent: 'lead', state: 'working' },
          ],
        }),
      )
      s.subscription(
        s.subscriptions.find(key => key.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, sections: { idle: 1 } }) }),
      )
      s.expect(Locator.attr('data-section', 'running')).toExist()
    }).pipe(Effect.scoped),
  )

  it.effect('scene: a running subagent whose facts are not read yet is drawn once, in Running, not also as a row of its own', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3), thread('sub', 2)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead,sub', 0]), ThreadListMessage.ReadingFacts({ wanted: 'lead,sub', version: 0 }))
      s.subscription(Subscription.keyOf('facts', ['lead,sub', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 1 }] }))
      s.subscription(
        s.subscriptions.find(key => key.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, sections: { idle: 1 }, activeSubagents: [{ thread: 'sub', ancestors: ['lead'] }] }) }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'sub'))).toExist()
      s.expect(Locator.attr('data-thread', 'sub')).toHaveCount(1)
    }),
  )

  it.effect('scene: folding and opening a row’s subagents keeps the page it read: they are drawn again at once, and read again behind', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 1 }] }))
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({
          parent: 'lead',
          threads: [thread('broke', 2)],
          next: null,
          facts: [{ ...fact('broke', false), state: 'failed', parent: 'lead' }],
        }),
      )
      s.expect(Locator.attr('data-thread', 'broke')).toHaveAttribute('data-child-of', 'lead')
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'broke')).toBeAbsent()
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'broke')).toHaveAttribute('data-child-of', 'lead')
      s.expectExact(LoadChildren.make({ parent: 'lead', limit: 8 })).resolve(
        LoadChildren,
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [thread('broke', 2)], next: null }),
      )
      s.expect(Locator.attr('data-thread', 'broke')).toHaveCount(1)
    }),
  )

  // Owner 2026-12-28: pressing "Show subagents" on a row with hundreds of children showed nothing for a few seconds. The press opens the
  // row and draws placeholder lines at once while the first page is read; the rows replace them when it answers.
  it.effect('scene: opening a row with no page yet turns its arrow and draws placeholder lines at once', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 600 }] }))
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'false')
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(3)
      s.expect(Locator.text('Loading subagents…')).toExist()
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toBeAbsent()
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({
          parent: 'lead',
          threads: [thread('broke', 2)],
          next: 'page-2',
          facts: [{ ...fact('broke', false), state: 'failed', parent: 'lead' }],
        }),
      )
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(0)
      s.expect(Locator.attr('data-thread', 'broke')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('599 finished')
    }),
  )

  // Owner 2026-12-28: a lead that opened by itself, because its subagent runs, drew "Loading subagents…" and grey bars under it while
  // the subagent it already drew stayed. Nothing is loading for a row the person did not open: its finished line reads "Finished"
  // until the page says how many, and the subagent drawn under it stays where it is.
  it.effect('scene: a row that opens by itself keeps its drawn subagent still while its first page is read', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3), thread('sub', 2)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), subagents: 5 },
            { ...fact('sub', false), parent: 'lead' },
          ],
        }),
      )
      s.subscription(Subscription.keyOf('counts', ['', '', '']), ThreadListMessage.LoadedCounts({ counts: counts({ all: 2, sections: { idle: 1 } }) }))
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'false')
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'lead', state: 'running' } }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'sub', state: 'running' } }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({
          counts: counts({ all: 2, working: 2, sections: { active: 1 }, activeSubagents: [{ thread: 'sub', ancestors: ['lead'] }] }),
        }),
      )
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-thread', 'sub')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(0)
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('Finished')
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({
          parent: 'lead',
          threads: [thread('sub', 2), thread('done-1', 1), thread('done-2', 1), thread('done-3', 1), thread('done-4', 1)],
          next: null,
        }),
      )
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(0)
      s.expect(Locator.attr('data-thread', 'sub')).toHaveCount(1)
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('4 finished')
    }),
  )

  // A row the person opens, with one subagent already known and its page unread: the placeholder never draws, not even while it reads.
  it.effect('scene: a row the person opens with a subagent already known draws no placeholder while its page is read', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3), thread('sub', 2)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), subagents: 5 },
            { ...fact('sub', false), parent: 'lead' },
          ],
        }),
      )
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(0)
      s.expect(Locator.text('Loading subagents…')).toBeAbsent()
    }),
  )

  // The same row as above stops running and runs again before its page came: still no placeholder under it.
  it.effect('scene: a row that opens by itself and runs again before its page came draws no placeholder', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3), thread('sub', 2)], { facts: 'pending' })
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), subagents: 5 },
            { ...fact('sub', false), parent: 'lead' },
          ],
        }),
      )
      s.subscription(Subscription.keyOf('counts', ['', '', '']), ThreadListMessage.LoadedCounts({ counts: counts({ all: 2, sections: { idle: 1 } }) }))
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'false')
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'lead', state: 'running' } }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'sub', state: 'running' } }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '']),
        ThreadListMessage.LoadedCounts({
          counts: counts({ all: 2, working: 2, sections: { active: 1 }, activeSubagents: [{ thread: 'sub', ancestors: ['lead'] }] }),
        }),
      )
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-thread', 'sub')).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(0)
      // The subagent stops before its page came: a stop marks its facts outdated, so the open facts read answers it idle.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'sub', state: null } }))
      s.subscription(
        s.subscriptions.find(each => each.startsWith('facts:')) ?? '',
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), subagents: 5, state: 'working' },
            { ...fact('sub', false), parent: 'lead' },
          ],
        }),
      )
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(0)
      // It runs again, the lead still runs, and its page is still unread: still no placeholder.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'sub', state: 'running' } }))
      s.expect(Locator.attr('data-thread', 'sub')).toHaveCount(1)
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(0)
    }),
  )

  // The count is the list's own (the parent's facts), not the first page's: it stays whole while 8 rows load.
  it.effect('scene: a failed subagent read says so in the row and Try again reads it once more', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 4 }] }))
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.subscription(Subscription.keyOf('children:lead', ['lead', 8]), ThreadListMessage.ChildrenFailed({ parent: 'lead', message: 'the server is down' }))
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(0)
      s.expect(Locator.inside(Locator.attr('data-row-children-failed', 'lead'), Locator.text('Could not read the subagents: the server is down'))).toExist()
      s.expect(Locator.attr('data-row-children-retry', 'lead')).toHaveText('Retry')
      s.click(Locator.attr('data-row-children-retry', 'lead'))
      s.expect(Locator.attr('data-row-children-failed', 'lead')).toBeAbsent()
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(3)
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [thread('broke', 2)], next: null }),
      )
      s.expect(Locator.attr('data-row-children-loading', 'lead')).toHaveCount(0)
      s.expect(Locator.attr('data-row-children-failed', 'lead')).toBeAbsent()
    }),
  )

  // 2026-12-28: a row with hundreds of subagents drew only its newest page, so a subagent that failed long ago was not drawn
  // at all. The first read brings the failed ones beside the newest page, drawn at once; Dismiss takes one out.
  it.effect('scene: a row with 600 subagents draws its three old failed ones at once, and Dismiss takes one out', () =>
    Effect.gen(function* () {
      yield* foldedSubagents
      const newest = Array.from({ length: 8 }, (_, index) => thread(`new-${String(index + 1).padStart(2, '0')}`, 200 - index))
      const old = ['old-1', 'old-2', 'old-3'].map((id, index) => thread(id, 10 + index))
      const s = yield* loadedScene([thread('lead', 1000), ...newest], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', [['lead', ...newest.map(child => child.id)].sort().join(','), 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('lead', false), subagents: 600 }, ...newest.map(child => ({ ...fact(child.id, false), parent: 'lead' }))],
        }),
      )
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({
          parent: 'lead',
          threads: newest.toReversed(),
          next: 'page-2',
          failed: old,
          facts: old.map(child => ({ ...fact(child.id, false), state: 'failed', parent: 'lead' })),
        }),
      )
      for (const child of old) s.expect(Locator.attr('data-thread', child.id)).toHaveAttribute('data-child-of', 'lead')
      s.expect(Locator.attr('data-row-children-finished', 'lead')).toHaveText('597 finished')
      s.click(Locator.attr('data-row-dismiss', 'old-2'))
      s.expectExact(MarkThread.make({ threadId: 'old-2', mark: 'done' })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'old-2', mark: 'done' }))
      s.expect(Locator.attr('data-thread', 'old-2')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'old-1')).toHaveAttribute('data-child-of', 'lead')
    }),
  )

  // A Show more whose read fails says so under the row, is not busy, and Try again asks that same page again.
  it.effect('scene: a failed Show more says so, is not busy, and Try again asks the same page with its cursor and limit', () =>
    Effect.gen(function* () {
      yield* foldedSubagents
      const children = Array.from({ length: 12 }, (_, index) => thread(`sub-${String(index + 1).padStart(2, '0')}`, 10 + index))
      const s = yield* loadedScene([thread('lead', 100), ...children], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', [['lead', ...children.map(child => child.id)].sort().join(','), 0]),
        ThreadListMessage.LoadedFacts({ facts: [fact('lead', false), ...children.map(child => ({ ...fact(child.id, false), parent: 'lead' }))] }),
      )
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: children.slice(4).toReversed(), next: 'page-2' }),
      )
      s.click(Locator.attr('data-row-children-more', 'lead'))
      s.expect(Locator.attr('data-row-children-more', 'lead')).toHaveAttribute('aria-busy', 'true')
      s.expectExact(LoadChildren.make({ parent: 'lead', limit: 20, cursor: 'page-2' })).resolve(
        LoadChildren,
        ThreadListMessage.ChildrenFailed({ parent: 'lead', message: 'the server is down', cursor: 'page-2', limit: 20 }),
      )
      s.expect(Locator.inside(Locator.attr('data-row-children-failed', 'lead'), Locator.text('Could not read the subagents: the server is down'))).toExist()
      s.expect(Locator.attr('aria-busy', 'true')).toBeAbsent()
      s.click(Locator.attr('data-row-children-retry', 'lead'))
      s.expectExact(LoadChildren.make({ parent: 'lead', limit: 20, cursor: 'page-2' })).resolve(
        LoadChildren,
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [...children.slice(0, 4).toReversed(), thread('sub-00', 5)], next: null }),
      )
      s.expect(Locator.attr('data-thread', 'sub-00')).toExist()
      s.expect(Locator.attr('data-row-children-failed', 'lead')).toBeAbsent()
    }),
  )

  it.effect('scene: Show more pressed again after a failed one asks the same page once more, and shown does not grow twice', () =>
    Effect.gen(function* () {
      yield* foldedSubagents
      const children = Array.from({ length: 12 }, (_, index) => thread(`sub-${String(index + 1).padStart(2, '0')}`, 10 + index))
      const s = yield* loadedScene([thread('lead', 100), ...children], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', [['lead', ...children.map(child => child.id)].sort().join(','), 0]),
        ThreadListMessage.LoadedFacts({ facts: [fact('lead', false), ...children.map(child => ({ ...fact(child.id, false), parent: 'lead' }))] }),
      )
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.click(Locator.attr('data-row-children-finished', 'lead'))
      s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: children.slice(4).toReversed(), next: 'page-2' }),
      )
      s.click(Locator.attr('data-row-children-more', 'lead'))
      s.expectExact(LoadChildren.make({ parent: 'lead', limit: 20, cursor: 'page-2' })).resolve(
        LoadChildren,
        ThreadListMessage.ChildrenFailed({ parent: 'lead', message: 'the server is down', cursor: 'page-2', limit: 20 }),
      )
      // Pressed again, the failed read is asked again as it was: the same cursor and the same limit, not a larger one.
      s.click(Locator.attr('data-row-children-more', 'lead'))
      s.expectExact(LoadChildren.make({ parent: 'lead', limit: 20, cursor: 'page-2' })).resolve(
        LoadChildren,
        ThreadListMessage.ReceivedChildren({ parent: 'lead', threads: [...children.slice(0, 4).toReversed(), thread('sub-00', 5)], next: null }),
      )
      s.expect(Locator.attr('data-row-children-failed', 'lead')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'sub-00')).toExist()
      s.expect(Locator.attr('data-row-children-more', 'lead')).toBeAbsent()
    }),
  )

  // Reading ahead on pointer-over or focus is one small read (the first page), and leaving cancels it.
  it.effect('scene: resting on a row’s chevron reads its first subagent page ahead, and leaving cancels it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['lead', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), subagents: 600 }] }))
      s.fire(Locator.attr('data-row-children', 'lead'), 'mouseenter')
      assert.include(s.subscriptions, Subscription.keyOf('children:lead', ['lead', 8]))
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'false')
      s.fire(Locator.attr('data-row-children', 'lead'), 'mouseleave')
      assert.notInclude(s.subscriptions, Subscription.keyOf('children:lead', ['lead', 8]))
    }),
  )

  it.effect('scene: subagents whose parent no page loaded are grouped under the parent’s title, read once', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('sub', 2)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('facts', ['sub', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('sub', false), parent: 'lead-48359446' }] }))
      s.expect(Locator.attr('data-extra-group', 'parent:lead-48359446')).toExist()
      s.subscription(
        Subscription.keyOf('active-subagents', 'lead-48359446'),
        ThreadListMessage.LoadedActiveSubagents({ threads: [{ ...thread('lead-48359446', 1), title: 'Megacook plan' }], gone: [] }),
      )
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'parent:lead-48359446'), Locator.text('Megacook plan'))).toExist()
      s.expect(Locator.text('Parent thread lead-483')).toBeAbsent()
    }),
  )
})

describe('a thread list about projects draws a thread started from another project', () => {
  const inProject = (id: string, project: string, updatedAt = 1): Thread => ({ ...thread(id, updatedAt), project })
  type IdNode = { readonly attrs?: Readonly<Record<string, string | undefined>> | undefined; readonly children?: ReadonlyArray<IdNode> | undefined }
  const idsIn = (node: IdNode): ReadonlyArray<string> => [...(node.attrs?.id === undefined ? [] : [node.attrs.id]), ...(node.children ?? []).flatMap(idsIn)]
  const settleMove = (s: LoadedScene) =>
    s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true }).resolve(HtmlCommand.ScrollIntoView, { found: true })
  /** Answers the Active section's read of a parent outside a project page, so the first paint settles. */
  const settleMissingParent = (s: LoadedScene, parent: Thread | string) => {
    const id = typeof parent === 'string' ? parent : parent.id
    const key = s.subscriptions.find(each => each === 'active-subagents' || each.startsWith('active-subagents:')) ?? ''
    if (key === '') return s
    const read = typeof parent === 'string' ? { threads: [], gone: [parent] } : { threads: [parent], gone: [] }
    return s.subscription(key, ThreadListMessage.ReadingActiveSubagents({ ids: id })).subscription(key, ThreadListMessage.LoadedActiveSubagents(read))
  }

  it.effect('a project list draws a lead whose parent is in no project as a top row and keeps its same-project executor nested', () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => globalThis.localStorage.clear())
      yield* foldedSubagents
      globalThis.history.replaceState(null, '', '/?p.threads.project=%2Fp%2Fbakery')
      let s = yield* loadedScene([inProject('lead', '/p/bakery', 3)], { facts: 'pending' })
      s = s.subscription(
        Subscription.keyOf('facts', ['lead', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('lead', false), parent: 'coord', parentElsewhere: true as const, subagents: 1 }] }),
      )
      s = settleMissingParent(s, thread('coord', 4))
      s.expect(Locator.attr('data-thread', 'lead')).toHaveCount(1)
      s = s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s = s.subscription(
        Subscription.keyOf('children:lead', ['lead', 8]),
        ThreadListMessage.ReceivedChildren({
          parent: 'lead',
          threads: [inProject('exec', '/p/bakery', 2)],
          next: null,
          facts: [{ ...fact('exec', false), state: 'working', parent: 'lead' }],
        }),
      )
      s.expect(Locator.attr('data-child-of', 'lead')).toHaveAttribute('data-thread', 'exec')
      s.expect(Locator.attr('id', 'select-exec@lead')).toExist()
      s.expect(Locator.attr('id', 'select-exec')).toBeAbsent()
      listOption(s, 'display:projectName')
      s.resolve(RememberListDisplay, Component.noop)
      s.expect(Locator.inside(Locator.attr('data-thread', 'lead'), Locator.attr('data-part', 'row-project'))).toHaveText(/bakery/u)
      s.expect(Locator.inside(Locator.attr('data-thread', 'exec'), Locator.attr('data-part', 'row-project'))).toBeAbsent()
      globalThis.history.replaceState(null, '', '/')
    }).pipe(Effect.scoped),
  )

  it.effect('a working lead in a project list grouped by state is drawn once and counted once', () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => globalThis.localStorage.clear())
      globalThis.history.replaceState(null, '', '/?p.threads.project=%2Fp%2Fbakery')
      let s = yield* loadedScene([inProject('lead', '/p/bakery', 3)], { facts: 'pending' })
      s = s.subscription(
        Subscription.keyOf('facts', ['lead', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('lead', false), state: 'working', parent: 'coord', parentElsewhere: true as const }],
        }),
      )
      s = settleMissingParent(s, thread('coord', 4))
      s = s.subscription(
        s.subscriptions.find(key => key.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 1,
            working: 1,
            sections: { active: 1 },
            activeSubagents: [{ thread: 'lead', ancestors: ['coord'] }],
          }),
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'lead'))).toExist()
      s.expect(Locator.attr('data-thread', 'lead')).toHaveCount(1)
      s.expect(Locator.inside(Locator.attr('data-thread', 'lead'), Locator.attr('data-part', 'row-parents'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('id', 'section-running'), Locator.attr('data-part', 'section-count'))).toHaveText('1')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('a pinned working lead in a project list grouped by state is drawn once unfolded, none folded, and never under Running', () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => globalThis.localStorage.clear())
      globalThis.history.replaceState(null, '', '/?p.threads.project=%2Fp%2Fbakery')
      let s = yield* loadedScene([inProject('lead', '/p/bakery', 3)], { facts: 'pending' })
      s = s.subscription(
        Subscription.keyOf('facts', ['lead', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            {
              ...fact('lead', false),
              state: 'working',
              pinned: true,
              parent: 'coord',
              parentElsewhere: true as const,
            },
          ],
        }),
      )
      s = settleMissingParent(s, thread('coord', 4))
      s = s.subscription(
        s.subscriptions.find(key => key.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 1,
            pinned: 1,
            working: 1,
            sections: { pinned: 1 },
            activeSubagents: [{ thread: 'lead', ancestors: ['coord'] }],
          }),
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'lead'))).toExist()
      s.expect(Locator.attr('data-thread', 'lead')).toHaveCount(1)
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'lead'))).toBeAbsent()
      s.expect(Locator.attr('data-section', 'running')).toBeAbsent()

      s.click(Locator.attr('id', 'section-pinned')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'lead')).toHaveCount(0)
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'lead'))).toBeAbsent()
      s.expect(Locator.attr('data-section', 'running')).toBeAbsent()

      s.click(Locator.attr('id', 'section-pinned')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'lead'))).toExist()
      s.expect(Locator.attr('data-thread', 'lead')).toHaveCount(1)
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'lead'))).toBeAbsent()
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('an open coordinator covers a working grandchild even when the pinned lead section is folded', () =>
    Effect.gen(function* () {
      globalThis.localStorage.clear()
      globalThis.history.replaceState(null, '', '/')
      document.documentElement.setAttribute('data-layout-projects', JSON.stringify(['/a@home', '/b']))
      yield* Effect.addFinalizer(() => Effect.sync(() => document.documentElement.removeAttribute('data-layout-projects')))
      const s = yield* loadedScene([inProject('coord@home', '/a@home', 4), inProject('lead', '/b', 3), inProject('child', '/b', 2)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['child,coord@home,lead', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('coord@home', false), subagents: 1 },
            { ...fact('lead', false), state: 'failed', pinned: true, subagents: 1, parent: 'coord@home', parentElsewhere: true as const },
            { ...fact('child', false), state: 'working', parent: 'lead' },
          ],
        }),
      )
      s.subscription(
        s.subscriptions.find(key => key.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 3,
            pinned: 1,
            working: 1,
            sections: { pinned: 1, idle: 1 },
            activeSubagents: [{ thread: 'child', ancestors: ['coord@home', 'lead'] }],
          }),
        }),
      )
      s.click(Locator.attr('id', 'section-pinned')).resolve(RememberListFolds, Component.noop)
      // Both have the working child below them, so both are open by themselves.
      s.expect(Locator.attr('id', 'row-child@lead@coord%40home')).toExist()
      s.expect(Locator.attr('data-thread', 'child')).toHaveCount(1)
    }),
  )

  it.effect('a working child of a folded pinned lead still shows under Running', () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => globalThis.localStorage.clear())
      globalThis.history.replaceState(null, '', '/?p.threads.project=%2Fp%2Fbakery')
      let s = yield* loadedScene([inProject('lead', '/p/bakery', 3), inProject('child', '/p/bakery', 2)], { facts: 'pending' })
      s = s.subscription(
        Subscription.keyOf('facts', ['child,lead', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            {
              ...fact('lead', false),
              state: 'working',
              pinned: true,
              subagents: 1,
              parent: 'coord',
              parentElsewhere: true as const,
            },
            { ...fact('child', false), state: 'working', parent: 'lead' },
          ],
        }),
      )
      s = settleMissingParent(s, thread('coord', 4))
      s = s.subscription(
        s.subscriptions.find(key => key.startsWith('counts:')) ?? '',
        ThreadListMessage.LoadedCounts({
          counts: counts({
            all: 2,
            pinned: 1,
            working: 2,
            sections: { pinned: 1 },
            activeSubagents: [
              { thread: 'lead', ancestors: ['coord'] },
              { thread: 'child', ancestors: ['coord', 'lead'] },
            ],
          }),
        }),
      )
      s.click(Locator.attr('id', 'section-pinned')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'lead')).toHaveCount(0)
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'child'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'running'), Locator.attr('data-thread', 'lead'))).toBeAbsent()
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('opening a coordinator next to its lead’s own project group keeps every DOM id unique and its menu, card and rename on the copy used', () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => globalThis.localStorage.clear())
      yield* hoverIntent.loadPreviewCard
      yield* Effect.addFinalizer(() => Effect.sync(() => threadOrderChannel.keep([])))
      const slotsBefore = slotSource()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(slotsBefore)))
      pageSlots.provide({
        ordered: slot => (slot === 'thread.row.badges' ? [{ id: 'presence.row-avatars' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      globalThis.history.replaceState(null, '', '/?p.threads.group=project')
      yield* Effect.addFinalizer(() => Effect.sync(() => shellChannel.publish({ activeThreadId: '', openThreadIds: [] })))
      shellChannel.publish({ activeThreadId: 'lead', openThreadIds: [] })
      const s = yield* loadedScene([thread('coord', 3), inProject('lead', '/p/bakery', 2)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['coord,lead', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('coord', false), subagents: 1 },
            { ...fact('lead', false), state: 'working', parent: 'coord', parentElsewhere: true as const },
          ],
        }),
      )
      s.click(Locator.attr('data-row-children', 'coord')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'lead')).toHaveCount(2)
      s.expect(Locator.inside(Locator.attr('data-thread', 'lead'), Locator.attr('data-slot-item', 'presence.row-avatars'))).toHaveCount(2)
      for (const id of ['row-lead', 'select-lead', 'row-actions-lead', 'row-lead@coord', 'select-lead@coord', 'row-actions-lead@coord'])
        s.expect(Locator.attr('id', id)).toExist()
      s.expect(Locator.attr('data-row-hover', 'lead')).toExist()
      s.expect(Locator.attr('data-row-hover', 'lead@coord')).toExist()
      const ids = idsIn(s.root)
      assert.lengthOf(ids, new Set(ids).size, `every DOM id is unique: ${ids.filter((id, index) => ids.indexOf(id) !== index).join(', ')}`)
      assert.deepStrictEqual(threadOrderChannel.current(), ['lead', 'coord'], 'the channel gets each thread id once, first place kept')

      // The menu, and the rename field, open on the nested copy only.
      s.click(Locator.attr('id', 'row-actions-lead@coord'))
      s.expect(Locator.attr('id', 'row-lead@coord')).toHaveAttribute('data-open', 'true')
      s.expect(Locator.attr('id', 'row-lead')).toHaveAttribute('data-open', 'false')
      s.expect(Locator.attr('data-row-menu-card', 'lead')).toExist()
      s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'rename' }))
      s.expect(Locator.attr('id', 'rename-lead@coord')).toExist()
      s.expect(Locator.attr('id', 'rename-lead')).toBeAbsent()
      s.mounted(SelectRenameTitle)
      s.type(Locator.attr('id', 'rename-lead@coord'), 'Bake bread')
        .keydown(Locator.attr('id', 'rename-lead@coord'), 'Enter')
        .expectExact(RenameThread.make({ threadId: 'lead', title: 'Bake bread' }))
        .resolve(RenameThread, ThreadListMessage.Renamed({ threadId: 'lead', title: 'Bake bread' }))

      // The top copy's own menu and rename field open there, never twice.
      s.click(Locator.attr('id', 'row-actions-lead'))
      s.expect(Locator.attr('id', 'row-lead')).toHaveAttribute('data-open', 'true')
      s.expect(Locator.attr('id', 'row-lead@coord')).toHaveAttribute('data-open', 'false')
      s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'rename' }))
      s.expect(Locator.attr('id', 'rename-lead')).toExist()
      s.expect(Locator.attr('id', 'rename-lead@coord')).toBeAbsent()
      s.mounted(SelectRenameTitle)
      s.keydown(Locator.attr('id', 'rename-lead'), 'Escape')
      s.expect(Locator.attr('id', 'rename-lead')).toBeAbsent()

      // The hover card opens for the row pointed at, and reads usage by the plain thread id.
      s.subscription(Subscription.keyOf('hover-capable'), ThreadListMessage.HoverCapable({ yes: true }))
      s.fire(Locator.attr('data-row-hover', 'lead@coord'), 'mouseenter')
      assert.include([...s.subscriptions], Subscription.keyOf('row-rest', 'lead@coord'))
      s.subscription(Subscription.keyOf('row-rest', 'lead@coord'), ThreadListMessage.RestedOnRow({ thread: 'lead@coord' }))
      s.expect(Locator.attr('data-row-card', 'lead')).toExist()
      assert.include([...s.subscriptions], Subscription.keyOf('row-usage', ['lead', '0:']))
      s.fire(Locator.attr('data-row-hover', 'lead@coord'), 'mouseleave')
      s.subscription(Subscription.keyOf('row-linger', 'lead@coord'), ThreadListMessage.ClosedRowCard())
      s.expect(Locator.attr('data-row-card')).toBeAbsent()
      s.fire(Locator.attr('data-row-hover', 'lead'), 'mouseenter')
      assert.include([...s.subscriptions], Subscription.keyOf('row-rest', 'lead'))
      s.subscription(Subscription.keyOf('row-rest', 'lead'), ThreadListMessage.RestedOnRow({ thread: 'lead' }))
      s.expect(Locator.attr('data-row-card', 'lead')).toExist()
      s.fire(Locator.attr('data-row-hover', 'lead'), 'mouseleave')
      s.subscription(Subscription.keyOf('row-linger', 'lead'), ThreadListMessage.ClosedRowCard())

      // J/K walk all three drawn rows once, and stop at either end instead of looping.
      s.expect(Locator.attr('id', 'select-lead')).toHaveAttribute('tabindex', '0')
      s.keydown(Locator.attr('id', 'select-lead'), 'j')
      settleMove(s)
      s.expect(Locator.attr('id', 'select-coord')).toHaveAttribute('tabindex', '0')
      s.keydown(Locator.attr('id', 'select-coord'), 'j')
      settleMove(s)
      s.expect(Locator.attr('id', 'select-lead@coord')).toHaveAttribute('tabindex', '0')
      s.keydown(Locator.attr('id', 'select-lead@coord'), 'j').expectIgnored()
      s.keydown(Locator.attr('id', 'select-lead@coord'), 'k')
      settleMove(s)
      s.expect(Locator.attr('id', 'select-coord')).toHaveAttribute('tabindex', '0')
      s.keydown(Locator.attr('id', 'select-coord'), 'k')
      settleMove(s)
      s.expect(Locator.attr('id', 'select-lead')).toHaveAttribute('tabindex', '0')
      s.keydown(Locator.attr('id', 'select-lead'), 'k').expectIgnored()
      s.fire(Locator.attr('id', 'select-lead@coord'), 'dblclick')
      s.emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'lead', title: 'Bake bread' } }))
      s.expect(Locator.attr('id', 'row-lead@coord')).toHaveAttribute('data-active', 'true')
      s.expect(Locator.attr('id', 'row-lead')).toHaveAttribute('data-active', 'false')
      s.expect(Locator.attr('aria-current', 'page')).toHaveCount(1)
      globalThis.history.replaceState(null, '', '/')
    }).pipe(Effect.scoped),
  )

  it.effect('a slot item under a row in a project list gets the row key, and its lines belong to that item, not the top row of the same thread', () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => globalThis.localStorage.clear())
      yield* hoverIntent.loadPreviewCard
      const before = pageRegistry.of()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageRegistry.provide(before)))
      pageRegistry.provide({ ...before, hasItems: slot => slot === 'thread.row.children' })
      const slotsBefore = slotSource()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(slotsBefore)))
      pageSlots.provide({
        ordered: slot => (slot === 'thread.row.children' ? [{ id: 'delegation.row' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      globalThis.history.replaceState(null, '', '/?p.threads.group=project')
      const s = yield* loadedScene([thread('coord', 3), inProject('lead', '/p/bakery', 2)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['coord,lead', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('coord', false), state: 'working', subagents: 2 },
            { ...fact('lead', false), parent: 'coord', parentElsewhere: true as const },
          ],
        }),
      )
      s.subscription(Subscription.keyOf('hover-capable'), ThreadListMessage.HoverCapable({ yes: true }))
      const item = slotItemChild('thread.row.children', 'delegation.row', { threadId: 'coord', active: 'true', rowKey: 'coord' })
      const said = (event: IslandEvents) => s.childEmit(item, 'children:coord:delegation.row', event)
      said(IslandEvents.RowsDrawn({ ids: ['lead'] }))
      const line = {
        id: 'lead@coord',
        thread: 'lead',
        title: 'Lead work',
        task: 'Bake the bread',
        doing: 'Run the oven',
        waitsFor: '',
        model: '',
        account: '',
        startedAt: 1_000,
        since: 1_000,
      }
      said(IslandEvents.RowHovered({ phase: 'on', row: line }))
      s.subscription(Subscription.keyOf('row-rest', 'lead@coord'), ThreadListMessage.RestedOnRow({ thread: 'lead@coord' }))
      s.expect(Locator.attr('data-row-card', 'lead')).toExist()
      assert.include([...s.subscriptions], Subscription.keyOf('row-usage', ['lead', '0:']))
      said(IslandEvents.RowMenuAsked({ id: 'lead@coord', x: 40, y: 50 }))
      s.expect(Locator.attr('data-row-menu-item', 'done')).toExist()
      s.expect(Locator.attr('data-row-menu-item', 'rename')).toBeAbsent()
      s.expect(Locator.attr('id', 'row-lead')).toHaveAttribute('data-open', 'false')
      // The same thread's top row is the list's own: its menu keeps Rename.
      s.click(Locator.attr('id', 'row-actions-lead'))
      s.expect(Locator.attr('data-row-menu-item', 'rename')).toExist()
      s.expect(Locator.attr('id', 'row-lead')).toHaveAttribute('data-open', 'true')
      globalThis.history.replaceState(null, '', '/')
    }).pipe(Effect.scoped),
  )
})

describe('the thread list follows a review waiting on the person', () => {
  it.effect('scene: a pending review puts its row under Needs you in words, and a review change moves it in and out with no reload', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const s = yield* loadedScene([thread('waiting-one', 2), thread('idle-one', 1)], { facts: 'pending' })
      s.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { dense: false } }))
      assert.include([...s.subscriptions], 'reviews', 'the list follows the reviews change signal')
      const factsKey = () => s.subscriptions.find(key => key.startsWith('facts:')) ?? ''
      const first = factsKey()
      s.subscription(first, ThreadListMessage.LoadedFacts({ facts: [fact('waiting-one', false), fact('idle-one', false)] }))

      // Opening a review fires the reviews signal: the drawn rows' facts are read again, and the row moves up.
      s.subscription('reviews', ThreadListMessage.ReviewsMoved())
      const moved = factsKey()
      assert.notStrictEqual(moved, first)
      s.subscription(
        moved,
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('waiting-one', false), state: 'waiting', activity: 'Waiting', waitingOn: 'review' }, fact('idle-one', false)],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'waiting-one'))).toExist()
      const detail = Locator.inside(Locator.attr('data-thread', 'waiting-one'), Locator.attr('data-part', 'row-detail'))
      s.expect(detail).toHaveText('Ready for your review')

      // The held turn's own step says running (its run only waits on an event): the row still asks the person.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'waiting-one', state: 'running' } }))
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'waiting-one'))).toExist()
      s.expect(detail).toHaveText('Ready for your review')

      // Deciding it fires the signal again: the row leaves Needs you with no reload.
      s.subscription('reviews', ThreadListMessage.ReviewsMoved())
      const decided = factsKey()
      assert.notStrictEqual(decided, moved)
      s.subscription(decided, ThreadListMessage.LoadedFacts({ facts: [fact('waiting-one', false), fact('idle-one', false)] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'waiting-one'))).toBeAbsent()
      globalThis.history.replaceState(null, '', '/')
    }),
  )
})

describe('the thread list pins its toolbar together with search', () => {
  it.effect('scene: New thread, Add project, Display, Select threads, All threads and Search threads share the sticky head', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('one', 1)])
      const head = Locator.inside(Locator.attr('id', 'thread-list'), Locator.attr('data-list-sticky-head'))
      s.expect(head).toExist()
      const toolbar = Locator.inside(head, Locator.attr('id', 'thread-list-toolbar'))
      s.expect(toolbar).toExist()
      s.expect(Locator.inside(toolbar, Locator.attr('id', 'new-thread'))).toExist()
      s.expect(Locator.inside(toolbar, Locator.attr('data-add-project'))).toExist()
      s.expect(Locator.inside(toolbar, Locator.attr('id', 'thread-display'))).toExist()
      s.expect(Locator.inside(toolbar, Locator.attr('id', 'thread-select-start'))).toExist()
      s.expect(Locator.inside(toolbar, Locator.attr('id', 'thread-filters'))).toExist()
      s.expect(Locator.inside(head, Locator.attr('id', 'thread-search'))).toExist()
    }),
  )
})
