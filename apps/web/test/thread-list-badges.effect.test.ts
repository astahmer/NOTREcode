// @vitest-environment happy-dom
import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import type { Thread } from '@notrecode/threads/contracts'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { Effect, Layer, Schema } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { mountIsland } from '../src/web/effect-ui/island.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { ThreadList } from '@notrecode/threads/ui/thread-list'
import { appeared } from './fixtures/appeared.ts'

/**
 * The thread list knows no plugin's badge (audit finding 9): each row draws the `thread.row.badges` slot, and an item
 * there gets the row's thread, whether a panel shows it and whether the person picked it in the list. The inbox's unread
 * pill is one such item (`plugins/inbox/test/row-badge.effect.test.ts`); here a fixture plugin's item stands in for it.
 */

const thread = (id: string, title: string): Thread => ({
  id,
  title,
  project: null,
  createdBy: { id: 'local', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt: 2,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const counts = {
  all: 2,
  archived: 0,
  pinned: 0,
  done: 0,
  unread: 0,
  answered: 0,
  working: 0,
  inLine: 0,
  waiting: 0,
  elsewhere: [],
  subagents: [],
  attention: 0,
  settleAfter: 21_600_000,
  sections: { 'needs-you': 0, pinned: 0, active: 0, failed: 0, idle: 2, done: 0 },
  activeSubagents: [],
  runningThreads: [],
}

const fact = (each: Thread) => ({
  thread: each.id,
  unread: false,
  state: 'idle',
  activity: '',
  notified: 0,
  jobs: 0,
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
  startedAt: null,
  endedAt: null,
  model: '',
  account: '',
})

/** The reads the list holds its first paint for: the page, its rows' facts and the counts push. */
const fixturesOf = (rows: ReadonlyArray<Thread>) => [
  { operation: 'threads.list', reply: { ok: true as const, output: { threads: rows.map(each => ({ ...each })), next: null, empty: [] } } },
  { operation: 'threads.facts', reply: { ok: true as const, output: { facts: rows.map(fact) } } },
  { operation: 'threads.countsWatch', reply: { ok: true as const, output: counts } },
]

describe('a thread row draws the badges plugins put in thread.row.badges', () => {
  it.live('each row mounts the item with its own thread, and a late registration redraws the rows', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({
        scene: 'thread-list-badges',
        fixtures: fixturesOf([thread('t1', 'First'), thread('t2', 'Second')]),
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* mountIsland({
        component: ThreadList,
        events: IslandEvents,
        props: {},
        element,
        layer: Layer.succeed(KernelClient, KernelClient.of(scene.client)),
        onEvent: () => undefined,
      })
      yield* appeared(element, '#threads li[data-thread="t2"]')
      assert.isNull(element.querySelector('[data-slot-item]'), 'no plugin badged a row yet')

      // The plugin's item registers after the first frame, as plugin UI does once the page is connected.
      const unregister = pageRegistry.registerSlotItem({ slot: 'thread.row.badges', id: 'fixture.badge', body: () => Promise.resolve(badge) })
      yield* Effect.addFinalizer(() => Effect.sync(unregister))
      for (const threadId of ['t1', 't2']) {
        const drawn = yield* appeared(element, `#threads li[data-thread="${threadId}"] [data-slot-item="fixture.badge"] [data-badge]`)
        assert.deepStrictEqual(JSON.parse(drawn.getAttribute('data-badge') ?? '{}'), { threadId, inPanel: 'false', selected: 'false' })
      }
    }).pipe(Effect.scoped),
  )

  // plugin-ui-kit S7: a slot item's `when` is data the shell reads from the row's params, so an item that would draw
  // nothing on a row is left out there and its code never loads for it.
  it.live('an item whose when does not hold on a row is not drawn there, and one that holds on no row never loads', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({
        scene: 'thread-list-badges-when',
        fixtures: fixturesOf([thread('t1', 'First'), thread('t2', 'Second')]),
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      let neverLoads = 0
      const unregister = [
        pageRegistry.registerSlotItem({
          slot: 'thread.row.badges',
          id: 'fixture.first-only',
          when: [{ param: 'threadId', equals: 't1' }],
          body: () => Promise.resolve(badge),
        }),
        pageRegistry.registerSlotItem({
          slot: 'thread.row.badges',
          id: 'fixture.in-panel-only',
          when: [{ param: 'inPanel', equals: 'true' }],
          body: () => {
            neverLoads += 1
            return Promise.resolve(badge)
          },
        }),
      ]
      yield* Effect.addFinalizer(() => Effect.sync(() => unregister.forEach(dispose => dispose())))
      yield* mountIsland({
        component: ThreadList,
        events: IslandEvents,
        props: {},
        element,
        layer: Layer.succeed(KernelClient, KernelClient.of(scene.client)),
        onEvent: () => undefined,
      })
      yield* appeared(element, '#threads li[data-thread="t1"] [data-slot-item="fixture.first-only"] [data-badge]')
      assert.isNotNull(element.querySelector('#threads li[data-thread="t2"]'))
      assert.isNull(element.querySelector('#threads li[data-thread="t2"] [data-slot-item="fixture.first-only"]'))
      assert.isNull(element.querySelector('[data-slot-item="fixture.in-panel-only"]'))
      assert.strictEqual(neverLoads, 0)
    }).pipe(Effect.scoped),
  )
})

/** The fixture plugin's badge: it shows the params its row handed it, as data a test reads. */
const BadgeMessage = UiSchema.TaggedEnum({ Read: { threadId: Schema.String, inPanel: Schema.String, selected: Schema.String } })

class ReadParams extends Command.Service<ReadParams>()('fixture-badge/ReadParams', { args: {}, success: BadgeMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(BadgeMessage.Read({ threadId: params.threadId ?? '', inPanel: params.inPanel ?? '', selected: params.selected ?? '' }))
    }),
  )
}

const Seen = Schema.NullOr(Schema.Struct({ threadId: Schema.String, inPanel: Schema.String, selected: Schema.String }))

const badge = {
  component: Html.component({ name: 'FixtureBadge', model: Seen, message: BadgeMessage, events: IslandEvents })
    .make({
      init: $ => $.set(null).run(ReadParams.make()),
      update: { Read: ($, params) => $.set({ threadId: params.threadId, inPanel: params.inPanel, selected: params.selected }) },
      view: (h, model) => (model === null ? h.span : h.span.attr('data-badge', JSON.stringify(model))),
    })
    .pipe(Component.provide([ReadParams.layer], { local: true })),
  events: IslandEvents,
}
