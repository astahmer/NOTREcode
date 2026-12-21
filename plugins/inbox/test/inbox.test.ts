import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsCancel, runsPlugin } from '@notrecode/runs'
import { messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { agent } from '@notrecode/kernel-test/invocation'
import { threadsFacts } from '@notrecode/threads/facts'
import { threadsPlugin } from '@notrecode/threads'
import { Deferred, Effect, Option, Queue, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import {
  type AttentionItem,
  type InboxEvent,
  inboxArchive,
  inboxList,
  inboxMarkAllRead,
  inboxMarkRead,
  inboxChanges,
  inboxThreadBadges,
  inboxWatch,
  notificationsCategories,
  notificationsDeliver,
  notificationsRoute,
  notificationsSend,
} from '../src/contracts.ts'
import { NotificationKinds, notifyPublish } from '@notrecode/runtime-contracts/notifications'
import { inboxPlugin, makeInboxPlugin } from '../src/index.ts'
import { PanelBadges } from '@notrecode/runtime-contracts/ui'
import { notificationsPanel, unreadStatus } from '../src/ui-metadata.ts'
import {
  alice,
  aliceRef,
  approve,
  bob,
  bobRef,
  claude,
  countsInbox,
  createThread,
  database,
  fixtureKinds,
  listInbox,
  notify,
  send,
  startRun,
  takeUntil,
  upsertedByKind,
  watchInbox,
  watchMessages,
} from './harness.ts'

/** A real delivery plugin: observes the contribution point and records what it was asked to deliver. */
const deliveryCapture = Effect.gen(function* () {
  const delivered = yield* Queue.unbounded<{
    readonly item: AttentionItem
    readonly notify: boolean
    readonly route: (typeof notificationsDeliver.input.Type)['route']
  }>()

  const plugin = definePlugin({
    id: 'capture-delivery',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(notificationsDeliver).observe({
        name: 'capture',
        tap: event =>
          event._tag === 'Succeeded' ? Queue.offer(delivered, { item: event.output, notify: event.input.notify, route: event.input.route }) : Effect.void,
      }),
    ]),
  })
  return { plugin, take: Queue.take(delivered) }
})

const plugins = () => [threadsPlugin, runsPlugin(), inboxPlugin, fixtureKinds()]

const goalKind = NotificationKinds.define({
  id: 'goals.stopped',
  title: 'A goal stopped',
  version: 1,
  producer: 'goals',
  severity: 'failed',
  payload: Schema.String,
})
const goalEvent = {
  schemaVersion: 1,
  eventId: 'goal-one',
  producer: goalKind.producer,
  kind: goalKind.id,
  kindVersion: goalKind.version,
  severity: goalKind.severity,
  sourceRevision: 1,
  occurredAt: 1,
  audience: { _tag: 'Participant', participant: 'alice' },
  subject: { kind: 'goal', id: 'goal-one' },
  title: 'Goal paused: stalled',
  body: 'Resume the goal.',
  payload: 'stalled',
  actions: [],
  groupKey: 'goals',
  dedupeKey: 'goal-one',
} satisfies typeof notifyPublish.input.Type

const mailKind = NotificationKinds.define({
  id: 'mail.received',
  title: 'Agent mail arrives',
  version: 1,
  producer: 'agent-mail',
  severity: 'info',
  payload: Schema.String,
})
const mailEvent = {
  schemaVersion: 1,
  eventId: 'mail-one',
  producer: mailKind.producer,
  kind: mailKind.id,
  kindVersion: mailKind.version,
  severity: mailKind.severity,
  sourceRevision: 1,
  occurredAt: 1,
  audience: { _tag: 'Participant', participant: 'alice' },
  subject: { kind: 'mail', id: 'mail-one' },
  title: 'Message from bob',
  body: 'Can you check this?',
  payload: 'hello',
  actions: [],
  groupKey: 'mail',
  dedupeKey: 'mail-one',
} satisfies typeof notifyPublish.input.Type

const snapshotOf = (event: InboxEvent) => {
  assert.strictEqual(event._tag, 'Snapshot')
  if (event._tag !== 'Snapshot') throw new Error('expected a Snapshot')
  return event
}

const openedOf = (event: InboxEvent) => {
  assert.strictEqual(event._tag, 'Upserted')
  if (event._tag !== 'Upserted') throw new Error('expected an Upserted')
  return event
}

describe('attention inbox', () => {
  it.live('a parked approval lands in the thread creator’s inbox and follows the run when approved', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const thread = yield* createThread(kernel)
      const inbox = yield* watchInbox(kernel, {})
      assert.deepStrictEqual(snapshotOf(inbox.first), { _tag: 'Snapshot', items: [], cursor: 0 })

      const run = yield* startRun(kernel, { kind: 'fixture.approval', input: { label: 'ship' }, threadId: thread.id })
      assert.strictEqual(run.state, 'waitingApproval')

      const parked = yield* takeUntil(inbox.next, upsertedByKind('needsApproval')).pipe(Effect.map(openedOf))
      assert.strictEqual(parked.item.thread, thread.id)
      assert.deepInclude(parked.item, {
        runId: run.runId,
        participant: aliceRef,
        needsYou: true,
        status: 'unread',
        title: 'Approval needed: fixture.approval',
        body: 'approve ship',
      })

      assert.deepStrictEqual(
        (yield* listInbox(kernel, {})).items.map(item => item.kind),
        ['needsApproval'],
      )
      const before = yield* countsInbox(kernel)
      assert.strictEqual(before.unread, 1)
      assert.strictEqual(before.needsYou, 1)
      assert.deepInclude(
        before.byKind.find(entry => entry.kind === 'needsApproval'),
        { unread: 1 },
      )
      // One participant's inbox is not another's.
      assert.deepStrictEqual((yield* listInbox(kernel, { status: 'all' }, bob)).items, [])

      const approved = yield* approve(kernel, run.runId)
      assert.strictEqual(approved.run.state, 'completed')

      // The row follows the run: the approval row becomes the finished one, nothing needs the participant anymore.
      const finished = yield* takeUntil(inbox.next, upsertedByKind('finished')).pipe(Effect.map(openedOf))
      assert.strictEqual(finished.item.runId, run.runId)
      assert.strictEqual(finished.item.id, parked.item.id)
      assert.deepStrictEqual(
        (yield* listInbox(kernel, {})).items.map(item => item.kind),
        ['finished'],
      )
      const after = yield* countsInbox(kernel)
      assert.strictEqual(after.needsYou, 0)
      assert.strictEqual(after.unread, 1)
    }).pipe(Effect.provide(database)),
  )

  it.live('a failed run lands in Agents, never Needs action, with the failure reason', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const thread = yield* createThread(kernel)
      const inbox = yield* watchInbox(kernel, {})
      snapshotOf(inbox.first)

      const run = yield* startRun(kernel, { kind: 'fixture.fail', input: {}, threadId: thread.id })
      assert.strictEqual(run.state, 'failed')
      const failed = yield* takeUntil(inbox.next, upsertedByKind('failed')).pipe(Effect.map(openedOf))
      assert.strictEqual(failed.item.runId, run.runId)
      assert.strictEqual(failed.item.body, run.reason)
      assert.strictEqual(failed.item.needsYou, false)
      assert.deepInclude(yield* countsInbox(kernel), { unread: 1, needsYou: 0, needsAction: 0, agents: 1 })
      assert.deepStrictEqual((yield* listInbox(kernel, { view: 'needs-action' })).items, [])
      assert.deepStrictEqual(
        (yield* listInbox(kernel, { view: 'agents' })).items.map(item => item.runId),
        [run.runId],
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('a paused goal waits in Agents, never Needs action', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        makeInboxPlugin({ notificationKinds: [{ kind: goalKind, owner: aliceRef }] }),
        fixtureKinds(),
      ])
      const inbox = yield* watchInbox(kernel, {})
      snapshotOf(inbox.first)

      yield* kernel.invoke(notifyPublish, goalEvent).pipe(withInvocation(alice))
      const paused = yield* takeUntil(inbox.next, event => event._tag === 'Upserted' && event.item.title === goalEvent.title).pipe(Effect.map(openedOf))
      assert.deepInclude(paused.item, { kind: 'failed', needsYou: false, status: 'unread' })
      assert.deepStrictEqual((yield* listInbox(kernel, { view: 'needs-action' })).items, [])
      assert.deepStrictEqual(
        (yield* listInbox(kernel, { view: 'agents' })).items.map(item => item.id),
        [paused.item.id],
      )
      assert.deepInclude(yield* countsInbox(kernel), { unread: 1, needsYou: 0, needsAction: 0, agents: 1 })
    }).pipe(Effect.provide(database)),
  )

  it.live('an agent notice waits in Agents; mail to the human and mentions stay in For you', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        makeInboxPlugin({ notificationKinds: [{ kind: mailKind, owner: aliceRef }] }),
        fixtureKinds(),
      ])
      const thread = yield* createThread(kernel)
      const inbox = yield* watchInbox(kernel, {})
      snapshotOf(inbox.first)

      yield* send(kernel, thread.id, '@alice can you look', bob)
      yield* takeUntil(inbox.next, upsertedByKind('mentioned'))
      const notice = yield* notify(kernel, {
        participant: aliceRef,
        title: 'Agent CLI asks',
        body: 'Claude Code asked for attention',
        source: { kind: 'agent', id: 'claude-code' },
      })
      yield* takeUntil(inbox.next, event => event._tag === 'Upserted' && event.item.id === notice.id)
      yield* kernel.invoke(notifyPublish, mailEvent).pipe(withInvocation(alice))
      const mail = yield* takeUntil(inbox.next, event => event._tag === 'Upserted' && event.item.notification?.kind === 'mail.received').pipe(
        Effect.map(openedOf),
      )

      const titlesIn = (view: 'for-you' | 'needs-action' | 'agents') =>
        Effect.map(listInbox(kernel, { view }), page => page.items.map(item => item.title).toSorted())
      assert.deepStrictEqual(yield* titlesIn('for-you'), ['Mentioned in Fix login', 'Message from bob'])
      assert.deepStrictEqual(yield* titlesIn('needs-action'), [])
      assert.deepStrictEqual(yield* titlesIn('agents'), ['Agent CLI asks'])
      assert.deepInclude(mail.item, { kind: 'notification', needsYou: false })
      assert.deepInclude(yield* countsInbox(kernel), { unread: 3, needsYou: 0, forYou: 2, needsAction: 0, agents: 1 })
    }).pipe(Effect.provide(database)),
  )

  it.live("an agent's finished and failed turns reach only the people who wrote in its thread", () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const forAlice = agent('claude', { onBehalfOf: alice.participant })
      const agentThread = (title: string) => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(forAlice))
      const turns = (thread: string) =>
        Effect.all([
          startRun(kernel, { kind: 'fixture.finish', input: { label: 'turn' }, threadId: thread }, forAlice),
          startRun(kernel, { kind: 'fixture.fail', input: {}, threadId: thread }, forAlice),
        ])
      const inbox = yield* watchInbox(kernel, {})
      snapshotOf(inbox.first)

      const chatter = yield* agentThread('Agent chatter')
      yield* send(kernel, chatter.id, 'an agent writes here', forAlice)
      yield* turns(chatter.id)
      const asked = yield* agentThread('Asked by alice')
      yield* send(kernel, asked.id, 'alice writes here')
      const [finished, failed] = yield* turns(asked.id)
      yield* takeUntil(inbox.next, event => event._tag === 'Upserted' && event.item.runId === failed.runId)

      const rows = (yield* listInbox(kernel, { status: 'all' })).items
      assert.deepStrictEqual(rows.map(row => row.runId).sort(), [finished.runId, failed.runId].sort())
      assert.deepStrictEqual((yield* listInbox(kernel, { status: 'all', view: 'needs-action' })).items, [])
      assert.deepStrictEqual(
        (yield* listInbox(kernel, { status: 'all', view: 'agents' })).items.map(row => row.runId).toSorted(),
        [finished.runId, failed.runId].toSorted(),
      )
      assert.strictEqual((yield* countsInbox(kernel)).unread, 2)
    }).pipe(Effect.provide(database)),
  )

  it.live('a person who just wrote gets the failure of a run that fails before the send’s observers ran', () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const slowObserver = definePlugin({
        id: 'slow-message-observer',
        version: '1.0.0',
        setup: Effect.succeed([contribute(messagesSend).observe({ name: 'slow', tap: () => Deferred.await(gate) })]),
      })
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), slowObserver, inboxPlugin, fixtureKinds()])
      const forAlice = agent('claude', { onBehalfOf: alice.participant })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Bob asked' }).pipe(withInvocation(bob))
      const bobs = yield* watchInbox(kernel, {}, bob)
      snapshotOf(bobs.first)

      yield* send(kernel, thread.id, 'alice writes here')
      const failed = yield* startRun(kernel, { kind: 'fixture.fail', input: {}, threadId: thread.id }, forAlice)
      yield* takeUntil(bobs.next, event => event._tag === 'Upserted' && event.item.runId === failed.runId)
      yield* Deferred.succeed(gate, undefined)

      assert.deepStrictEqual(
        (yield* listInbox(kernel, { status: 'all' })).items.map(row => row.runId),
        [failed.runId],
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('an approval with no resolved deciders asks the starter and creator, never every writer', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const thread = yield* createThread(kernel)
      yield* send(kernel, thread.id, 'bob writes here', bob)
      const inbox = yield* watchInbox(kernel, {})
      snapshotOf(inbox.first)

      yield* startRun(kernel, { kind: 'fixture.approval', input: { label: 'ship' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('needsApproval'))

      assert.deepStrictEqual((yield* listInbox(kernel, { status: 'all' }, bob)).items, [])
    }).pipe(Effect.provide(database)),
  )

  it.live('cancelling a parked run removes its row from the inbox', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const thread = yield* createThread(kernel)
      const inbox = yield* watchInbox(kernel, {})
      snapshotOf(inbox.first)

      const run = yield* startRun(kernel, { kind: 'fixture.approval', input: { label: 'deploy' }, threadId: thread.id })
      const parked = yield* takeUntil(inbox.next, upsertedByKind('needsApproval')).pipe(Effect.map(openedOf))
      const cancelled = yield* kernel.invoke(runsCancel, { runId: run.runId }).pipe(withInvocation(alice))
      assert.strictEqual(cancelled.run.state, 'cancelled')

      const removed = yield* takeUntil(inbox.next, event => event._tag === 'Removed' && event.id === parked.item.id)
      assert.strictEqual(removed._tag === 'Removed' && removed.id, parked.item.id)
      assert.deepStrictEqual((yield* listInbox(kernel, { status: 'all' })).items, [])
      assert.strictEqual((yield* countsInbox(kernel)).unread, 0)
    }).pipe(Effect.provide(database)),
  )

  it.live('a message mentioning @id or @name creates a mentioned row for that participant only', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        makeInboxPlugin({ directory: [{ id: 'claude', kind: 'agent', name: 'Claude' }] }),
        fixtureKinds(),
      ])
      const thread = yield* createThread(kernel)
      // Bob becomes a known participant of the thread by posting in it.
      yield* send(kernel, thread.id, 'starting context', bob)
      const bobInbox = yield* watchInbox(kernel, {}, bob)
      const claudeInbox = yield* watchInbox(kernel, {}, claude)
      snapshotOf(bobInbox.first)
      snapshotOf(claudeInbox.first)

      yield* send(kernel, thread.id, 'hey @bob and @Claude: please look', alice)

      const bobMention = yield* takeUntil(bobInbox.next, upsertedByKind('mentioned')).pipe(Effect.map(openedOf))
      assert.deepInclude(bobMention.item, { thread: thread.id, participant: bobRef, needsYou: false, title: 'Mentioned in Fix login' })
      // M37: the row names who wrote it, so it shows their picture.
      assert.deepStrictEqual(bobMention.item.from, aliceRef)
      assert.include(bobMention.item.body, 'hey @bob and @Claude')

      const claudeMention = yield* takeUntil(claudeInbox.next, upsertedByKind('mentioned')).pipe(Effect.map(openedOf))
      assert.deepInclude(claudeMention.item, { participant: { id: 'claude', kind: 'agent', installation: null }, needsYou: false })

      // The author is never notified of their own mention; nobody else in the thread gets a row.
      assert.deepStrictEqual((yield* listInbox(kernel, { status: 'all' })).items, [])
    }).pipe(Effect.provide(database)),
  )

  it.live('For you, Needs action and Agents split the inbox by kind, and the counts name each tab (multiplayer M10)', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const thread = yield* createThread(kernel)
      const inbox = yield* watchInbox(kernel, {})
      snapshotOf(inbox.first)
      yield* startRun(kernel, { kind: 'fixture.approval', input: { label: 'ship' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('needsApproval'))
      yield* startRun(kernel, { kind: 'fixture.fail', input: {}, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('failed'))
      yield* startRun(kernel, { kind: 'fixture.finish', input: { label: 'done' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('finished'))
      yield* send(kernel, thread.id, 'starting context', bob)
      yield* send(kernel, thread.id, '@alice can you look', bob)
      yield* takeUntil(inbox.next, upsertedByKind('mentioned'))
      yield* notify(kernel, { participant: aliceRef, title: 'Build done', body: 'The build passed' })
      yield* takeUntil(inbox.next, upsertedByKind('notification'))

      const kindsIn = (view: 'for-you' | 'needs-action' | 'agents') =>
        Effect.map(listInbox(kernel, { view }), page => page.items.map(item => item.kind).toSorted())
      assert.deepStrictEqual(yield* kindsIn('for-you'), ['mentioned'])
      assert.deepStrictEqual(yield* kindsIn('needs-action'), ['needsApproval'])
      assert.deepStrictEqual(yield* kindsIn('agents'), ['failed', 'finished', 'notification'])
      const counts = yield* countsInbox(kernel)
      assert.deepInclude(counts, { unread: 5, needsYou: 1, forYou: 1, needsAction: 1, agents: 3 })
      assert.strictEqual(PanelBadges.countOf(counts, notificationsPanel.badge.field), 5, 'the panel badge counts every tab, as the bell does')
      assert.strictEqual(PanelBadges.countOf(counts, unreadStatus.query.field), 5, 'the status line’s ✉ counts what the bell counts')
      yield* kernel.invoke(inboxMarkAllRead, {}).pipe(withInvocation(alice))
      assert.deepInclude(yield* countsInbox(kernel), { forYou: 0, needsAction: 0, agents: 0 })
      assert.deepStrictEqual(yield* kindsIn('needs-action'), ['needsApproval'], 'a tab lists read rows too, as long as they are active')
    }).pipe(Effect.provide(database)),
  )

  it.live('markRead and markAllRead move rows to read; marking another participant’s row fails typed', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const inbox = yield* watchInbox(kernel, {})
      snapshotOf(inbox.first)

      const one = yield* notify(kernel, { participant: aliceRef, title: 'Build done', body: 'The build passed', url: 'https://example.test/build' })
      const first = yield* takeUntil(inbox.next, event => event._tag === 'Upserted' && event.item.id === one.id).pipe(Effect.map(openedOf))
      assert.deepStrictEqual([first.item.kind, first.item.url], ['notification', 'https://example.test/build'])
      const second = yield* notify(kernel, { participant: aliceRef, title: 'Deploy done', body: 'Shipped' })
      yield* takeUntil(inbox.next, event => event._tag === 'Upserted' && event.item.id === second.id)

      const marked = yield* kernel.invoke(inboxMarkRead, { ids: [one.id] }).pipe(withInvocation(alice))
      assert.strictEqual(marked.marked, 1)
      // An unread-only watch sees the read transition as a removal.
      yield* takeUntil(inbox.next, event => event._tag === 'Removed' && event.id === one.id)
      assert.deepStrictEqual(
        (yield* listInbox(kernel, {})).items.map(item => item.id),
        [second.id],
      )
      // Marking an already-read row is a no-op, not an error.
      assert.strictEqual((yield* kernel.invoke(inboxMarkRead, { ids: [one.id] }).pipe(withInvocation(alice))).marked, 0)

      assert.strictEqual((yield* kernel.invoke(inboxMarkAllRead, {}).pipe(withInvocation(alice))).marked, 1)
      assert.strictEqual((yield* countsInbox(kernel)).unread, 0)
      assert.deepStrictEqual((yield* listInbox(kernel, {})).items, [])
      const everything = yield* listInbox(kernel, { status: 'all' })
      assert.deepStrictEqual(
        everything.items.map(item => item.status),
        ['read', 'read'],
      )

      const foreign = yield* Effect.flip(kernel.invoke(inboxMarkRead, { ids: [second.id] }).pipe(withInvocation(bob)))
      assert.strictEqual(foreign._tag, 'InboxItemNotFound')
      assert.deepStrictEqual(foreign._tag === 'InboxItemNotFound' && foreign.ids, [second.id])
    }).pipe(Effect.provide(database)),
  )

  it.live('markAllRead with a view marks only that tab read and leaves the others unread', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const thread = yield* createThread(kernel)
      const inbox = yield* watchInbox(kernel, {})
      snapshotOf(inbox.first)
      yield* send(kernel, thread.id, '@alice can you look', bob)
      yield* takeUntil(inbox.next, upsertedByKind('mentioned'))
      yield* startRun(kernel, { kind: 'fixture.approval', input: { label: 'ship' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('needsApproval'))

      const first = yield* kernel.invoke(inboxMarkAllRead, { view: 'for-you' }).pipe(withInvocation(alice))
      assert.strictEqual(first.marked, 1)
      assert.deepInclude(yield* countsInbox(kernel), { forYou: 0, needsAction: 1, unread: 1 })
      const kept = yield* listInbox(kernel, { status: 'all' })
      assert.deepStrictEqual(kept.items.map(item => [item.kind, item.status]).toSorted(), [
        ['mentioned', 'read'],
        ['needsApproval', 'unread'],
      ])

      const rest = yield* kernel.invoke(inboxMarkAllRead, { view: 'needs-action' }).pipe(withInvocation(alice))
      assert.strictEqual(rest.marked, 1)
      assert.strictEqual((yield* countsInbox(kernel)).unread, 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect('list orders needs-you rows first, then newest; counts reports every kind', () =>
    Effect.gen(function* () {
      const capture = yield* deliveryCapture
      const kernel = yield* makeKernelWithBus([...plugins(), capture.plugin])
      const thread = yield* createThread(kernel)
      yield* notify(kernel, { participant: aliceRef, title: 'First', body: 'one' })
      yield* TestClock.adjust('1 second')
      yield* notify(kernel, { participant: aliceRef, title: 'Second', body: 'two' })
      assert.deepStrictEqual(
        (yield* listInbox(kernel, {})).items.map(item => item.title),
        ['Second', 'First'],
      )

      yield* TestClock.adjust('1 second')
      yield* startRun(kernel, { kind: 'fixture.approval', input: { label: 'go' }, threadId: thread.id })
      // The observer is detached: wait for its delivery call before reading the ordering it just wrote.
      yield* takeUntil(capture.take, delivered => delivered.item.kind === 'needsApproval')
      assert.deepStrictEqual(
        (yield* listInbox(kernel, {})).items.map(item => item.kind),
        ['needsApproval', 'notification', 'notification'],
      )
      const counts = yield* countsInbox(kernel)
      assert.strictEqual(counts.unread, 3)
      assert.strictEqual(counts.needsYou, 1)
      assert.deepStrictEqual(
        counts.byKind.map(entry => entry.kind),
        ['needsApproval', 'failed', 'mentioned', 'replied', 'finished', 'notification'],
      )
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-16: every thread row's unread badge listed its inbox per row, and each list looked the thread up again.
  it.effect('threads.facts counts a row’s unread inbox rows in one grouped read, never a list and thread lookup per row', () =>
    Effect.gen(function* () {
      const seen = yield* Ref.make({ inboxList: 0, threadsGet: 0 })
      const counter = definePlugin({
        id: 'fixture-inbox-reads',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(inboxList).observe({
            name: 'count-inbox-list',
            tap: event => (event._tag === 'Started' ? Ref.update(seen, current => ({ ...current, inboxList: current.inboxList + 1 })) : Effect.void),
          }),
          contribute(threadsGet).observe({
            name: 'count-threads-get',
            tap: event => (event._tag === 'Started' ? Ref.update(seen, current => ({ ...current, threadsGet: current.threadsGet + 1 })) : Effect.void),
          }),
        ]),
      })
      const capture = yield* deliveryCapture
      const kernel = yield* makeKernelWithBus([...plugins(), capture.plugin, counter])
      const thread = yield* createThread(kernel)
      yield* startRun(kernel, { kind: 'fixture.approval', input: { label: 'go' }, threadId: thread.id })
      yield* takeUntil(capture.take, delivered => delivered.item.kind === 'needsApproval')

      yield* Ref.set(seen, { inboxList: 0, threadsGet: 0 })
      const { facts } = yield* kernel.invoke(threadsFacts, { threads: [thread.id] }).pipe(withInvocation(alice))
      assert.strictEqual(facts[0]?.notified, 1)
      assert.deepStrictEqual(yield* Ref.get(seen), { inboxList: 0, threadsGet: 0 })
    }).pipe(Effect.provide(database)),
  )

  // 2026-12-20: inbox.counts checked access to every thread the inbox ever named, archived rows included: 270
  // threads.get per call, 24k an hour, for counts that only read the open rows.
  it.effect('inbox.counts checks access only to the threads of the rows it counts', () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0)
      const counter = definePlugin({
        id: 'fixture-thread-reads',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(threadsGet).around({
            name: 'count-threads-get',
            wrap: next => input => {
              const result = next(input)
              return Effect.isEffect(result)
                ? Effect.andThen(
                    Ref.update(reads, count => count + 1),
                    result,
                  )
                : result
            },
          }),
        ]),
      })
      const capture = yield* deliveryCapture
      const kernel = yield* makeKernelWithBus([...plugins(), capture.plugin, counter])
      const open = yield* createThread(kernel, { title: 'Open ask' })
      const done = yield* createThread(kernel, { title: 'Archived ask' })
      yield* startRun(kernel, { kind: 'fixture.approval', input: { label: 'go' }, threadId: open.id })
      yield* takeUntil(capture.take, delivered => delivered.item.kind === 'needsApproval' && delivered.item.thread === open.id)
      yield* startRun(kernel, { kind: 'fixture.approval', input: { label: 'go' }, threadId: done.id })
      const archived = yield* takeUntil(capture.take, delivered => delivered.item.kind === 'needsApproval' && delivered.item.thread === done.id)
      yield* kernel.invoke(inboxArchive, { ids: [archived.item.id] }).pipe(withInvocation(alice))

      yield* Ref.set(reads, 0)
      const counts = yield* countsInbox(kernel)
      assert.strictEqual(counts.needsYou, 1)
      assert.strictEqual(yield* Ref.get(reads), 1)
    }).pipe(Effect.provide(database)),
  )

  it.effect('rows written in the same millisecond keep insertion order, never their random ids', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      // No `TestClock.adjust`: every row carries the same `created_at`, so only the tiebreak orders them. A random id
      // would sort eight inserts into insertion order one time in 40320, and differently on every run.
      const titles = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']
      for (const title of titles) yield* notify(kernel, { participant: aliceRef, title, body: title })
      assert.deepStrictEqual(
        (yield* listInbox(kernel, {})).items.map(item => item.title),
        [...titles].reverse(),
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('inbox.changes signals a change to its reader’s inbox; inbox.threadBadges counts each thread without sending a row', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const thread = yield* createThread(kernel)
      const signals = yield* Queue.unbounded<object>()
      yield* kernel.stream(inboxChanges, {}).pipe(
        Stream.provideService(CurrentInvocation, alice),
        Stream.runForEach(signal => Queue.offer(signals, signal)),
        Effect.forkScoped,
      )
      // The subscription is live once a change reaches it: send until one does.
      yield* notify(kernel, { participant: aliceRef, thread: thread.id, title: 'Build done', body: 'passing' }).pipe(
        Effect.andThen(Queue.poll(signals)),
        Effect.repeat({ until: Option.isSome }),
      )
      const badges = yield* kernel.invoke(inboxThreadBadges, {}).pipe(withInvocation(alice))
      const [badge] = badges.threads
      assert.strictEqual(badges.threads.length, 1)
      assert.deepInclude(badge, { thread: thread.id, waiting: 0 })
      assert.strictEqual(badge?.unread, badge?.readable, 'a notice is read by picking its thread')
    }).pipe(Effect.provide(database)),
  )

  it.live('inbox.changes with a kind signals only changes to its reader’s rows of that kind', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const sent = { participant: aliceRef, title: 'Build done', body: 'passing' }
      const listen = (kind: string) =>
        Effect.gen(function* () {
          const signals = yield* Queue.unbounded<object>()
          yield* kernel.stream(inboxChanges, { kind }).pipe(
            Stream.provideService(CurrentInvocation, alice),
            Stream.runForEach(signal => Queue.offer(signals, signal)),
            Effect.forkScoped,
          )

          return signals
        })
      const { kind } = yield* notify(kernel, sent)
      const own = yield* listen(kind)
      const other = yield* listen('web.access-request')
      yield* notify(kernel, sent).pipe(Effect.andThen(Queue.poll(own)), Effect.repeat({ until: Option.isSome }))
      assert.isTrue(Option.isNone(yield* Queue.poll(other)), 'another kind’s notice moves no badge of this kind')
    }).pipe(Effect.provide(database)),
  )

  it.live('inbox.watch resumes from its cursor: the snapshot replaces state, then deltas never repeat', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const first = yield* watchInbox(kernel, {})
      const base = snapshotOf(first.first)
      const one = yield* notify(kernel, { participant: aliceRef, title: 'Build done', body: 'passing' })
      const change = yield* first.next
      assert.strictEqual(change._tag, 'Upserted')
      if (change._tag !== 'Upserted') return
      assert.strictEqual(change.item.id, one.id)
      assert.isTrue(change.cursor > base.cursor)
      // The resume contract is declared on the operation, so a transport or a restart can rebuild the input.
      assert.strictEqual(inboxWatch.resume?.cursor(change), String(change.cursor))
      assert.deepStrictEqual(inboxWatch.resume?.from({}, String(change.cursor)), { after: change.cursor })

      const resumed = yield* watchInbox(kernel, { after: change.cursor })
      const snapshot = snapshotOf(resumed.first)
      assert.deepStrictEqual(
        snapshot.items.map(item => item.id),
        [one.id],
      )
      assert.isTrue(snapshot.cursor >= change.cursor)

      const two = yield* notify(kernel, { participant: aliceRef, title: 'Deploy done', body: 'shipped' })
      const delta = yield* resumed.next
      assert.strictEqual(delta._tag, 'Upserted')
      assert.strictEqual(delta._tag === 'Upserted' && delta.item.id, two.id)

      // A new generation restarts the stream from the last cursor and re-sends a snapshot with the current state.
      yield* kernel.reload(plugins())
      const reloaded = snapshotOf(yield* takeUntil(resumed.next, event => event._tag === 'Snapshot'))
      assert.deepStrictEqual(reloaded.items.map(item => item.id).sort(), [one.id, two.id].sort())
    }).pipe(Effect.provide(database)),
  )

  it.live('the delivery contribution point receives every row; presence keeps a finished popup quiet, not the row', () =>
    Effect.gen(function* () {
      const capture = yield* deliveryCapture
      const kernel = yield* makeKernelWithBus([...plugins(), capture.plugin])
      const thread = yield* createThread(kernel)

      const sent = yield* notify(kernel, { participant: aliceRef, title: 'Heads up', body: 'Staged build is ready' })
      const delivered = yield* takeUntil(capture.take, entry => entry.item.id === sent.id)
      assert.strictEqual(delivered.notify, true)

      const run = yield* startRun(kernel, { kind: 'fixture.finish', input: { label: 'first' }, threadId: thread.id })
      const finished = yield* takeUntil(capture.take, entry => entry.item.runId === run.runId)
      assert.deepInclude(finished, { notify: true })
      assert.strictEqual(finished.item.kind, 'finished')

      // Alice watches the thread: the finished row is recorded but external channels stay quiet.
      yield* watchMessages(kernel, thread.id, alice)
      const run2 = yield* startRun(kernel, { kind: 'fixture.finish', input: { label: 'second' }, threadId: thread.id })
      const quiet = yield* takeUntil(capture.take, entry => entry.item.runId === run2.runId)
      assert.deepInclude(quiet, { notify: false })
      const rows = yield* listInbox(kernel, {})
      assert.isTrue(rows.items.some(item => item.runId === run2.runId && item.kind === 'finished' && item.status === 'unread'))
    }).pipe(Effect.provide(database)),
  )

  it.live('a notice that names its own route reaches exactly those channels, listed as a test (r84)', () =>
    Effect.gen(function* () {
      const capture = yield* deliveryCapture
      const kernel = yield* makeKernelWithBus([...plugins(), capture.plugin])
      // A settings surface's test notice: the row's checked channels, not the category the notice's kind matches.
      const sent = yield* kernel
        .invoke(notificationsSend, {
          participant: aliceRef,
          title: 'Test notification: Runs failed',
          body: 'This is a test notice from Settings › Notification rules. Nothing else happened.',
          source: { kind: 'test', id: 'runs.failed:1' },
          route: { category: 'test', channels: ['inApp'], sound: null },
        })
        .pipe(withInvocation(alice))
      const delivered = yield* takeUntil(capture.take, entry => entry.item.id === sent.id)
      assert.deepStrictEqual(delivered.route, { category: 'test', channels: ['inApp'], sound: null })
      assert.strictEqual(delivered.item.source?.kind, 'test')
      assert.deepStrictEqual(
        (yield* listInbox(kernel, {})).items.map(item => [item.source?.kind, item.title]),
        [['test', 'Test notification: Runs failed']],
        'the inbox lists the test notice, marked as a test by its source',
      )
    }).pipe(Effect.provide(database)),
  )

  it.live('a category with no inApp channel records the row read: history keeps it, the badge does not', () =>
    Effect.gen(function* () {
      const capture = yield* deliveryCapture
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        makeInboxPlugin({ categories: [{ id: 'muted', title: 'Muted', kinds: ['notification'], channels: [], sound: null }] }),
        fixtureKinds(),
        capture.plugin,
      ])

      const sent = yield* notify(kernel, { participant: aliceRef, title: 'Quiet', body: 'no badge' })
      const delivered = yield* takeUntil(capture.take, entry => entry.item.id === sent.id)
      assert.deepStrictEqual(delivered.route, { category: 'muted', channels: [], sound: null })

      assert.deepStrictEqual((yield* listInbox(kernel, {})).items, [])
      assert.deepStrictEqual(
        (yield* listInbox(kernel, { status: 'all' })).items.map(item => [item.title, item.status]),
        [['Quiet', 'read']],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('notifications.categories and notifications.route answer the effective list and one route', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        makeInboxPlugin({
          categories: [{ id: 'quiet-shell', title: 'Quiet shells', kinds: ['notification'], sources: ['shell'], channels: ['inApp'], sound: null }],
        }),
        fixtureKinds(),
      ])

      const { categories } = yield* kernel.invoke(notificationsCategories, {}).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        categories.map(entry => entry.id),
        ['quiet-shell', 'approval', 'failure', 'mention', 'reply', 'finished', 'terminal', 'notification'],
      )
      assert.deepStrictEqual(
        yield* kernel.invoke(notificationsRoute, { kind: 'notification', source: { kind: 'shell', id: 'zsh' } }).pipe(withInvocation(alice)),
        {
          category: 'quiet-shell',
          channels: ['inApp'],
          sound: null,
        },
      )
      assert.deepStrictEqual(yield* kernel.invoke(notificationsRoute, { kind: 'needsApproval' }).pipe(withInvocation(alice)), {
        category: 'approval',
        channels: ['desktop', 'push', 'inApp'],
        sound: 'Glass',
      })
    }).pipe(Effect.provide(database)),
  )
})
