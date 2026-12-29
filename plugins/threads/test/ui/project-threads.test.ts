// @vitest-environment happy-dom
import { Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, afterEach, describe, it } from '@effect/vitest'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Queue, Schema, Stream } from 'effect'
import { type Thread, threadsList } from '../../src/contracts.ts'
import { ListUrl } from '../../src/ui/list-url.ts'
import projectThreadsIsland, { ProjectThreads, ProjectThreadsNoDeps } from '../../src/ui/project-threads.ts'
import { projectThreads } from '../../src/ui-metadata.ts'
import { KeepListPlace } from '@notrecode/web-plugin/phone-list'
import {
  LoadThreadsPage,
  ReadClock,
  ReadPinnedProject,
  RowPrefetch,
  SearchThreads,
  ThreadList,
  ThreadListMessage,
  ThreadListNoDeps,
} from '../../src/ui/thread-list.ts'

/**
 * The project page's Threads tab (contract C5): the thread list pinned to the absolute path in its `project` island
 * param. It reuses the sidebar's list, follows neither the page scope nor the shared list URL, keeps its own state, and
 * gives its elements their own ids while both lists are on the page.
 */

const project = '/p/app'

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

const removePageAttributes = () => {
  document.documentElement.removeAttribute('data-scoped-project')
  document.documentElement.removeAttribute('data-layout-projects')
}

afterEach(removePageAttributes)

/** A pinned list whose `project` param came, its first page requested. */
const openPinned = (path = project) =>
  Effect.gen(function* () {
    const list = yield* Story.make(ProjectThreadsNoDeps, {})
    list.expectHas(ReadPinnedProject.make())
    list.resolve(ReadPinnedProject, ThreadListMessage.PinnedProject({ project: path }))
    list.expectHas(LoadThreadsPage.make({ append: false, project: path, rootsPerProject: true }))

    return list
  })

/** A sidebar list on the shared URL state, its first page requested. */
const openSidebar = () =>
  Effect.gen(function* () {
    const list = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))

    return list
  })

/** Answers the pending page and the two clock reads it and its init ask for. */
const answerPage = <S extends { resolve: (command: any, message: any) => S }>(list: S, threads: ReadonlyArray<Thread> = []): S => {
  list.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
  list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
  list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
  return list
}

describe('the project page’s Threads tab', () => {
  it('is the threads plugin’s slot item in project.tabs, after the overview, drawn by its own island', () => {
    assert.deepInclude(projectThreads, {
      _tag: 'SlotItem',
      plugin: 'threads',
      slot: 'project.tabs',
      id: 'threads.project',
      title: 'Threads',
    })
    assert.deepStrictEqual(projectThreads.after, ['projects.overview'])
    assert.deepStrictEqual(projectThreads.source, { _tag: 'Island', module: '@notrecode/threads/ui/project-threads' })
    assert.strictEqual(projectThreadsIsland.component, ProjectThreads)
  })

  it.effect('loads only its pinned project, ignoring the page scope and the shared list URL', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.threads.filter=unread&p.threads.sort=title&p.threads.project=%2Fp%2Fside')
      const list = answerPage(yield* openPinned())
      assert.strictEqual(ListUrl.read().filter, 'unread', 'the shared URL stays what the sidebar wrote')
      assert.strictEqual(ListUrl.read().sort, 'title')
      assert.strictEqual(ListUrl.read().project, '/p/side')
      const keys = list.subscriptions
      assert.isFalse(keys.includes('url'), 'the pinned list does not follow the shared URL')
      assert.isFalse(keys.includes('scoped-project'), 'the pinned list does not follow the page scope')
      assert.isFalse(keys.includes('layout-projects'), 'the pinned list does not follow the layout’s bubbles')
      assert.isFalse(keys.includes('undone-view'), 'saved views are the sidebar’s')
    }),
  )

  it.effect('neither writes the shared list URL nor follows it when its filter, sort or search change', () =>
    Effect.gen(function* () {
      const list = answerPage(yield* openPinned())
      const urlBefore = globalThis.location.search
      list.send(ThreadListMessage.ToggledShow({ state: 'done' }))
      list.send(ThreadListMessage.ChoseSort({ sort: 'oldest' }))
      list.send(ThreadListMessage.TypedQuery({ value: 'release' }))
      list.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [] }))
      assert.strictEqual(list.model.filter, 'done')
      assert.strictEqual(list.model.sort, 'oldest')
      assert.strictEqual(list.model.query, 'release')
      assert.strictEqual(globalThis.location.search, urlBefore, 'no shared URL write from the pinned list')

      // A shared URL change elsewhere never reaches the pinned list.
      list.send(ThreadListMessage.UrlState({ q: '', sort: '', filter: 'unread', group: 'state', project: '/p/other', by: '' }))
      assert.strictEqual(list.model.filter, 'done')
      assert.strictEqual(list.model.sort, 'oldest')
      assert.strictEqual(list.model.project, project)
    }),
  )

  it.effect('keeps its New button starting a thread in its project, and the sidebar list unaffected', () =>
    Effect.gen(function* () {
      const pinned = answerPage(yield* openPinned())
      pinned.send(ThreadListMessage.StartedNew()).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: { project } }))
      pinned.send(ThreadListMessage.ToggledShow({ state: 'unread' }))
      pinned.send(ThreadListMessage.ChoseSort({ sort: 'title' }))

      const sidebar = answerPage(yield* openSidebar())
      assert.strictEqual(sidebar.model.filter, '')
      assert.strictEqual(sidebar.model.sort, '')
      assert.strictEqual(sidebar.model.project, '')
      sidebar.send(ThreadListMessage.ToggledShow({ state: 'needs-you' }))
      assert.strictEqual(sidebar.model.filter, 'needs-you')
      assert.strictEqual(pinned.model.filter, 'unread', 'the sidebar pick does not move the pinned list')
      assert.strictEqual(pinned.model.sort, 'title')
    }),
  )

  it.effect('leaves out its project picker and the list-toolbar items, keeps search, filters, sort, rows and Archived', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'threads.list-toolbar' ? [{ id: 'demo-ring' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const list = yield* HtmlScene.make(ProjectThreadsNoDeps, {})
      list.resolve(ReadPinnedProject, ThreadListMessage.PinnedProject({ project }))
      list.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('mine', project)], next: null, append: false, empty: [] }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      list.expectMount(RowPrefetch())
      list.expect(Locator.attr('data-slot-item', 'demo-ring')).toBeAbsent()
      list.expect(Locator.attr('data-add-project')).toBeAbsent()
      list.expect(Locator.inside(Locator.attr('id', 'project-thread-filters-menu'), Locator.attr('data-list-option', 'view:project'))).toBeAbsent()
      list.expect(Locator.attr('id', 'project-thread-search')).toExist()
      list.expect(Locator.attr('id', 'project-thread-filters')).toExist()
      list.expect(Locator.inside(Locator.attr('id', 'project-thread-display-menu'), Locator.attr('data-list-option', 'view:sort'))).toExist()
      list.expect(Locator.attr('data-thread', 'mine')).toExist()
      list.expect(Locator.attr('id', 'project-thread-archived')).toExist()
    }).pipe(Effect.scoped),
  )

  it.effect('scene: with the quiet head its title says all threads, not the project again, and no Add project button is drawn', () =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const before = window.innerWidth
          window.innerWidth = 390
          return before
        }),
        before => Effect.sync(() => (window.innerWidth = before)),
      )
      const list = yield* HtmlScene.make(ProjectThreadsNoDeps, {})
      list.resolve(ReadPinnedProject, ThreadListMessage.PinnedProject({ project }))
      list.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('mine', project)], next: null, append: false, empty: [] }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      list.expectMount(RowPrefetch())
      // A phone's Threads tab reads from the thumb up like the sidebar's list, and keeps the row being read.
      list.expectMount(KeepListPlace({ attribute: 'data-thread', scope: `|${project}|` }))
      list.subscription('list-display', ThreadListMessage.LoadedListDisplay({ display: { quietHead: true } }))
      list.expect(Locator.attr('id', 'project-thread-filters')).toHaveText('All threads')
      list.expect(Locator.attr('id', 'project-add-project-trigger')).toBeAbsent()
      list.expect(Locator.attr('data-list-option', 'list:add-project')).toBeAbsent()
    }).pipe(Effect.scoped),
  )
})

describe('the pinned Threads island', () => {
  it.effect('reads its project from the project.tabs island params', () =>
    Effect.gen(function* () {
      const asked = yield* Queue.unbounded<unknown>()
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: (operation, input) => {
          if (operation.id !== threadsList.id) return Effect.never
          return Effect.suspend(() => {
            Queue.offerUnsafe(asked, input)
            return Schema.decodeUnknownEffect(operation.output)({ threads: [], next: null, empty: [] }).pipe(Effect.orDie)
          })
        },
        invokeById: () => Effect.succeed({}),
        stream: () => Stream.never,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(ProjectThreads.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({ project }))])), {}, element, {
        head: false,
      }).pipe(Effect.provideService(KernelClient, client))
      const input = yield* Queue.take(asked).pipe(Effect.timeoutOption('3 seconds'))
      assert.isTrue(input._tag === 'Some', 'threads.list was asked for the pinned project')
      if (input._tag === 'Some') {
        // SAFETY: `threads.list`'s input Schema (decoded by the kernel client) makes each field's type; this reads two of them.
        const askedFor = input.value as { readonly project?: unknown; readonly rootsPerProject?: unknown }
        assert.deepInclude(askedFor, { project, rootsPerProject: true })
      }
    }).pipe(Effect.scoped),
  )
})

const HostMessage = UiSchema.TaggedEnum({ Emitted: {} })

/** The sidebar list and the pinned project tab drawn as two panels of one page, each with its own params. */
const twoLists = () => {
  const sidebar = ThreadList.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({}))]))
  const pinned = ProjectThreads.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({ project }))]))
  return Html.component({ name: 'BothLists', model: Schema.Null, message: HostMessage }).make({
    init: () => null,
    update: { Emitted: $ => $ },
    view: h =>
      h.div.children(
        h.section.attr('data-panel', 'p8').children(sidebar(h, { key: 'p8', props: {}, onEmit: () => HostMessage.Emitted() })),
        h.section.attr('data-panel', 'p9').children(pinned(h, { key: 'p9', props: {}, onEmit: () => HostMessage.Emitted() })),
      ),
  })
}

const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

describe('the sidebar list and the pinned list on one page', () => {
  it.effect('draw no element id twice', () =>
    Effect.gen(function* () {
      const shared = thread('shared', project)
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: operation =>
          operation.id === threadsList.id
            ? Schema.decodeUnknownEffect(operation.output)({ threads: [shared], next: null, empty: [] }).pipe(Effect.orDie)
            : Effect.never,
        invokeById: () => Effect.succeed({}),
        stream: () => Stream.never,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const created = document.createElement('div')
          document.body.appendChild(created)
          return created
        }),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(twoLists(), {}, element, { head: false }).pipe(Effect.provideService(KernelClient, client))
      yield* settled(
        element,
        () =>
          element.querySelector('[data-panel="p8"] [data-thread="shared"]') !== null &&
          element.querySelector('[data-panel="p9"] [data-thread="shared"]') !== null,
      )
      const collectIds = () => {
        const ids = [...element.querySelectorAll('[id]')].map(node => node.id)
        return { count: ids.length, duplicates: ids.filter((id, index) => ids.indexOf(id) !== index) }
      }
      const before = collectIds()
      assert.isAbove(before.count, 20)
      assert.deepStrictEqual(before.duplicates, [])
      assert.isNotNull(element.querySelector('[data-panel="p9"] [data-row-actions="shared"]'), 'the pinned row keeps its row menu')
      assert.isNotNull(element.querySelector('[data-panel="p9"] [data-thread="shared"]'), 'the pinned list draws its rows')
      for (const selector of ['#thread-select-start', '#project-thread-select-start']) {
        const start = element.querySelector<HTMLElement>(selector)
        assert.isNotNull(start, `${selector} is drawn`)
        start?.click()
      }
      yield* settled(element, () => element.querySelector('#selection-bar') !== null && element.querySelector('#project-selection-bar') !== null)
      assert.deepStrictEqual(collectIds().duplicates, [])
    }).pipe(Effect.scoped),
  )
})
