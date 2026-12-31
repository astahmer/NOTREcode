import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ScriptedStep } from '@notrecode/models'
import { reviewsAccept, reviewsList } from '@notrecode/reviews/contracts'
import { Clock, Effect, Option, PubSub, Queue, Ref, type Scope, Schema, Stream } from 'effect'
import { type Item, backlogCreate, backlogGet, backlogMove, backlogRelease, backlogStart } from '../src/contracts.ts'
import { scratch, scriptedRoute, session, untilItem } from './harness.ts'

/**
 * What the backlog settles from, against a scripted landing queue: the newest entry of the thread, never the event that
 * woke it. `integrations.watch` replays every stored entry when a subscriber arrives, so an old `landed` is a normal
 * event — and a landing that completes between the enqueue and the waiting note leaves no event at all.
 */

/** One queue entry, as the backlog reads it off `integrations.list` and `landing.enqueue`. */
const Entry = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  status: Schema.String,
  description: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  conflicts: Schema.Array(Schema.String),
  enqueuedAt: Schema.Number,
})
type Entry = typeof Entry.Type

const landingEnqueueOp = defineOperation({
  id: 'landing.enqueue',
  kind: 'mutation',
  input: Schema.Struct({
    source: Schema.optionalKey(Schema.String),
    thread: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({ integration: Schema.NullOr(Entry) }),
})

const integrationsListOp = defineOperation({
  id: 'integrations.list',
  kind: 'query',
  input: Schema.Struct({ thread: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(Entry),
})

const integrationsWatchOp = defineOperation({
  id: 'integrations.watch',
  kind: 'subscription',
  input: Schema.Struct({ thread: Schema.optionalKey(Schema.String) }),
  output: Entry,
})

/**
 * The queue a test drives: `listed` is what `integrations.list` answers, `enqueueId` is the entry an enqueue makes, and
 * `reads` says when something read the list — the barrier that tells a settle ran, without sleeping.
 */
const scriptedLanding = (options: {
  readonly listed: Ref.Ref<ReadonlyArray<Entry>>
  readonly events: PubSub.PubSub<Entry>
  readonly reads: Queue.Queue<ReadonlyArray<Entry>>
  readonly enqueueId: string
  /** `none`: the enqueue answers no entry, the way a refused enqueue does. */
  readonly enqueue?: 'entry' | 'none'
  /** Answers an entry the queue already held, enqueued this many ms before now: what an idempotent enqueue does. */
  readonly backdateMs?: number
}) =>
  definePlugin({
    id: 'scripted-landing',
    version: '1.0.0',
    operations: [landingEnqueueOp, integrationsListOp, integrationsWatchOp],
    setup: Effect.succeed([
      contribute(landingEnqueueOp).impl({
        name: 'scripted',
        run: input =>
          Effect.gen(function* () {
            if (options.enqueue === 'none') return { integration: null }
            const enqueuedAt = (yield* Clock.currentTimeMillis) - (options.backdateMs ?? 0)

            return {
              integration: {
                id: options.enqueueId,
                thread: input.thread ?? '',
                status: 'queued',
                description: input.description ?? null,
                note: null,
                conflicts: [],
                enqueuedAt,
              },
            }
          }),
      }),
      contribute(integrationsListOp).impl({
        name: 'scripted',
        run: input =>
          Effect.gen(function* () {
            const listed = yield* Ref.get(options.listed)
            const answer = input.thread === undefined ? listed : listed.filter(entry => entry.thread === input.thread)
            yield* Queue.offer(options.reads, answer)

            return answer
          }),
      }),
      contribute(integrationsWatchOp).impl({ name: 'scripted', run: () => Stream.fromPubSub(options.events) }),
    ]),
  })

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)))

/** One scripted turn that writes a file, so the run has a real diff and its review gate opens. */
const reviewedTurn = (file: string): ReadonlyArray<ScriptedStep> => [
  { toolCalls: [{ name: 'fs_write', params: { path: file, content: 'changed\n' } }] },
  { text: ['done'] },
]

/** The entry a thread's own item answers to: its description names `b:<id>`, the way the accept enqueues it. */
const entryOf = (item: Item, thread: string, over: { readonly id: string; readonly status: string; readonly enqueuedAt: number }): Entry => ({
  id: over.id,
  thread,
  status: over.status,
  description: `b:${item.id} ${item.title}`,
  note: null,
  conflicts: [],
  enqueuedAt: over.enqueuedAt,
})

/** The entry a person makes when they enqueue the thread again: it names the thread, never an item. */
const threadEntry = (thread: string, over: { readonly id: string; readonly status: string; readonly enqueuedAt: number }): Entry => ({
  id: over.id,
  thread,
  status: over.status,
  description: 'Rework the thing',
  note: null,
  conflicts: [],
  enqueuedAt: over.enqueuedAt,
})

/** Accepts the item's pending review and answers the item's thread, so the test can script entries for it. */
const acceptedReview = (id: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const item = yield* kernel.invoke(backlogCreate, { title: id, status: 'todo' })
    const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
    yield* untilItem(item.id, each => each.status === 'review')
    const [review] = yield* kernel.invoke(reviewsList, { threadId: started.threadId, status: 'pending' })
    if (review === undefined) return yield* Effect.die('no pending review')
    yield* kernel.invoke(reviewsAccept, { reviewIds: [review.id] })

    return { item, thread: started.threadId }
  })

/**
 * `times` settles read the queue and saw `entryId`. The watch handles one event at a time, so the last read proves the
 * settle before it ran to its end — the barrier a "nothing changed" claim needs — and the wait is bounded, never a sleep.
 */
const servedTimes = (reads: Queue.Queue<ReadonlyArray<Entry>>, entryId: string, times: number): Effect.Effect<void> =>
  times === 0
    ? Effect.void
    : Queue.take(reads).pipe(
        Effect.flatMap(served => (served.some(entry => entry.id === entryId) ? servedTimes(reads, entryId, times - 1) : servedTimes(reads, entryId, times))),
      )

/** A replay of one entry the watch handles twice: the second read means the first settle finished. */
const replayedTwice = (entries: PubSub.PubSub<Entry>, reads: Queue.Queue<ReadonlyArray<Entry>>, entry: Entry) =>
  Effect.gen(function* () {
    yield* PubSub.publish(entries, entry)
    yield* PubSub.publish(entries, entry)
    yield* servedTimes(reads, entry.id, 2).pipe(Effect.timeoutOption('3 seconds'))
  })

/** The item once `ready` holds, and undefined when it did not within the bound: a red names the state it was left in. */
const itemWithin = (id: string, ready: (item: Item) => boolean) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const settled = yield* untilItem(id, ready).pipe(Effect.timeoutOption('3 seconds'))
    if (Option.isSome(settled)) return settled.value
    const latest = yield* kernel.invoke(backlogGet, { id })

    return latest.item
  })

describe('a review the landing queue will finish', () => {
  live('a landing that parks and then lands still moves the item to done', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Ref.make<ReadonlyArray<Entry>>([])
      const events = yield* PubSub.unbounded<Entry>()
      const reads = yield* Queue.unbounded<ReadonlyArray<Entry>>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('parked.txt'),
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          plugins: [scriptedLanding({ listed, events, reads, enqueueId: 'p0001' })],
        },
        Effect.gen(function* () {
          const { item, thread } = yield* acceptedReview('Parked then landed')
          const waiting = yield* untilItem(item.id, each => (each.attentionNote ?? '').includes('queued for landing'))
          assert.strictEqual(waiting.status, 'review')
          const now = yield* Clock.currentTimeMillis

          // The queue parks it: same line, settled as refused, with the recovery the queue gave.
          const parked = { ...entryOf(item, thread, { id: 'p0001', status: 'refused', enqueuedAt: now }), note: 'the gate refused it' }
          yield* Ref.set(listed, [parked])
          yield* PubSub.publish(events, parked)
          const blocked = yield* itemWithin(item.id, each => (each.attentionNote ?? '').includes('parked'))
          assert.include(blocked.attentionNote ?? '', 'parked')

          // Then the same item is queued again and this one lands: the park note is history, not a reason to ignore it.
          const landed = entryOf(item, thread, { id: 'p0002', status: 'landed', enqueuedAt: now + 1_000 })
          yield* Ref.set(listed, [parked, landed])
          yield* PubSub.publish(events, landed)
          const done = yield* itemWithin(item.id, each => each.status === 'done')
          assert.strictEqual(done.status, 'done', done.attentionNote ?? 'the item waited again')
          assert.strictEqual(done.attention, 'none')
        }),
      )
    }),
  )

  live('a replayed entry that landed earlier does not settle an item whose newest landing is still queued', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Ref.make<ReadonlyArray<Entry>>([])
      const events = yield* PubSub.unbounded<Entry>()
      const reads = yield* Queue.unbounded<ReadonlyArray<Entry>>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('replayed.txt'),
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          plugins: [scriptedLanding({ listed, events, reads, enqueueId: 'q0002' })],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { item, thread } = yield* acceptedReview('Replayed landing')
          yield* untilItem(item.id, each => (each.attentionNote ?? '').includes('queued for landing'))

          const now = yield* Clock.currentTimeMillis
          const earlier = entryOf(item, thread, { id: 'q0001', status: 'landed', enqueuedAt: now })
          const newest = entryOf(item, thread, { id: 'q0002', status: 'queued', enqueuedAt: now + 1_000 })
          yield* Ref.set(listed, [earlier, newest])
          // The watch replays the thread's history: this event landed nothing current.
          yield* replayedTwice(events, reads, earlier)
          const still = (yield* kernel.invoke(backlogGet, { id: item.id })).item
          assert.strictEqual(still.status, 'review', 'the newest landing is still queued, so the item waits')
          assert.include(still.attentionNote ?? '', 'queued for landing')
        }),
      )
    }),
  )

  live('a landing that settles before the waiting note is written still moves the item to done', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Ref.make<ReadonlyArray<Entry>>([])
      const events = yield* PubSub.unbounded<Entry>()
      const reads = yield* Queue.unbounded<ReadonlyArray<Entry>>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('instant.txt'),
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          plugins: [scriptedLanding({ listed, events, reads, enqueueId: 'f0001' })],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Landed at once', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          yield* untilItem(item.id, each => each.status === 'review')
          // The queue had already landed the line when the accept asked: newer than any note, and no event follows.
          yield* Ref.set(listed, [entryOf(item, started.threadId, { id: 'f0001', status: 'landed', enqueuedAt: yield* Clock.currentTimeMillis })])
          const [review] = yield* kernel.invoke(reviewsList, { threadId: started.threadId, status: 'pending' })
          if (review === undefined) return yield* Effect.die('no pending review')
          yield* kernel.invoke(reviewsAccept, { reviewIds: [review.id] })

          const done = yield* itemWithin(item.id, each => each.status === 'done')
          assert.strictEqual(done.status, 'done', done.attentionNote ?? 'the item was left waiting for an event that never came')
          assert.strictEqual(done.attention, 'none')
        }),
      )
    }),
  )

  live('a replayed landed entry never decides a review nobody decided', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Ref.make<ReadonlyArray<Entry>>([])
      const events = yield* PubSub.unbounded<Entry>()
      const reads = yield* Queue.unbounded<ReadonlyArray<Entry>>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: [...reviewedTurn('one.txt'), ...reviewedTurn('two.txt')],
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          plugins: [scriptedLanding({ listed, events, reads, enqueueId: 'l0001' })],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { item, thread } = yield* acceptedReview('Landed once')
          yield* untilItem(item.id, each => (each.attentionNote ?? '').includes('queued for landing'))
          const landed = entryOf(item, thread, { id: 'l0001', status: 'landed', enqueuedAt: yield* Clock.currentTimeMillis })
          yield* Ref.set(listed, [landed])
          yield* PubSub.publish(events, landed)
          yield* itemWithin(item.id, each => each.status === 'done')

          // A person reopens it and the next run opens a review nobody decided yet.
          yield* kernel.invoke(backlogMove, { id: item.id, status: 'todo' })
          yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          const deciding = yield* untilItem(item.id, each => (each.attentionNote ?? '').includes('waits for a decision'))
          assert.strictEqual(deciding.status, 'review')

          // The server restarts and the watch replays what it stored: that old landing decides nothing.
          yield* replayedTwice(events, reads, landed)
          const still = (yield* kernel.invoke(backlogGet, { id: item.id })).item
          assert.strictEqual(still.status, 'review', "a review nobody decided is not the landing's to settle")
          assert.include(still.attentionNote ?? '', 'waits for a decision')
        }),
      )
    }),
  )

  live('a replayed parked entry never overwrites the note of a review nobody decided', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Ref.make<ReadonlyArray<Entry>>([])
      const events = yield* PubSub.unbounded<Entry>()
      const reads = yield* Queue.unbounded<ReadonlyArray<Entry>>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: [...reviewedTurn('parked-once.txt'), ...reviewedTurn('reworked.txt')],
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          plugins: [scriptedLanding({ listed, events, reads, enqueueId: 'k0001' })],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { item, thread } = yield* acceptedReview('Parked once')
          yield* untilItem(item.id, each => (each.attentionNote ?? '').includes('queued for landing'))
          const parked = {
            ...entryOf(item, thread, { id: 'k0001', status: 'refused', enqueuedAt: yield* Clock.currentTimeMillis }),
            note: 'the gate refused it',
          }
          yield* Ref.set(listed, [parked])
          yield* PubSub.publish(events, parked)
          const blocked = yield* itemWithin(item.id, each => (each.attentionNote ?? '').includes('parked'))
          assert.strictEqual(blocked.status, 'review')

          // A person reworks it: the parked attempt keeps its claim, so they release it before starting again, and the
          // next run opens a review of its own, which is nobody's landing.
          yield* kernel.invoke(backlogMove, { id: item.id, status: 'todo' })
          yield* kernel.invoke(backlogRelease, { id: item.id })
          yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          yield* untilItem(item.id, each => (each.attentionNote ?? '').includes('waits for a decision'))

          // The server restarts: replaying that park must not overwrite the note the decision writes.
          yield* replayedTwice(events, reads, parked)
          const still = (yield* kernel.invoke(backlogGet, { id: item.id })).item
          assert.strictEqual(still.status, 'review')
          assert.include(still.attentionNote ?? '', 'waits for a decision', 'a parked landing of an older round says nothing about this review')
        }),
      )
    }),
  )

  live('an entry queued before the newest review opened cannot settle the work that review holds', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Ref.make<ReadonlyArray<Entry>>([])
      const events = yield* PubSub.unbounded<Entry>()
      const reads = yield* Queue.unbounded<ReadonlyArray<Entry>>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('refused-enqueue.txt'),
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          // The second accept's enqueue answers no entry at all: the old landing is the newest the queue still holds.
          plugins: [scriptedLanding({ listed, events, reads, enqueueId: 'n0001', enqueue: 'none' })],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Enqueue failed', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          const review = yield* untilItem(item.id, each => each.status === 'review')
          assert.strictEqual(review.status, 'review')
          // A landing this item's previous round queued, before this review opened.
          const earlier = entryOf(item, started.threadId, { id: 'n0000', status: 'landed', enqueuedAt: (yield* Clock.currentTimeMillis) - 60_000 })
          yield* Ref.set(listed, [earlier])

          const [pending] = yield* kernel.invoke(reviewsList, { threadId: started.threadId, status: 'pending' })
          if (pending === undefined) return yield* Effect.die('no pending review')
          yield* kernel.invoke(reviewsAccept, { reviewIds: [pending.id] })
          const waiting = yield* untilItem(item.id, each => (each.attentionNote ?? '').includes('not integrated'))
          assert.include(waiting.attentionNote ?? '', 'no integration entry', 'the enqueue failed, so nothing is queued')

          // Replaying the older landing must not finish work that never landed.
          yield* replayedTwice(events, reads, earlier)
          const still = (yield* kernel.invoke(backlogGet, { id: item.id })).item
          assert.strictEqual(still.status, 'review', 'its own landing is newer than this review, and it never happened')
          assert.include(still.attentionNote ?? '', 'not integrated')
        }),
      )
    }),
  )

  live('a landing a person queued by thread settles the item waiting on it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Ref.make<ReadonlyArray<Entry>>([])
      const events = yield* PubSub.unbounded<Entry>()
      const reads = yield* Queue.unbounded<ReadonlyArray<Entry>>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('parked-then-thread.txt'),
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          plugins: [scriptedLanding({ listed, events, reads, enqueueId: 't0001' })],
        },
        Effect.gen(function* () {
          const { item, thread } = yield* acceptedReview('Parked then re-queued')
          yield* untilItem(item.id, each => (each.attentionNote ?? '').includes('queued for landing'))
          const parked = {
            ...entryOf(item, thread, { id: 't0001', status: 'refused', enqueuedAt: yield* Clock.currentTimeMillis }),
            note: 'the gate refused it',
          }
          yield* Ref.set(listed, [parked])
          yield* PubSub.publish(events, parked)
          yield* itemWithin(item.id, each => (each.attentionNote ?? '').includes('parked'))

          // The person follows the note: they enqueue the thread, and that entry names no item.
          const requeued = threadEntry(thread, { id: 't0002', status: 'landed', enqueuedAt: (yield* Clock.currentTimeMillis) + 1_000 })
          yield* Ref.set(listed, [parked, requeued])
          yield* PubSub.publish(events, requeued)
          const done = yield* itemWithin(item.id, each => each.status === 'done')
          assert.strictEqual(done.status, 'done', done.attentionNote ?? "a thread's own landing settles the item waiting on it")
        }),
      )
    }),
  )

  live('a landing the queue already held before the review lands the item whose note names it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Ref.make<ReadonlyArray<Entry>>([])
      const events = yield* PubSub.unbounded<Entry>()
      const reads = yield* Queue.unbounded<ReadonlyArray<Entry>>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('already-queued.txt'),
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          // The thread was queued a minute before its run ended: the enqueue is idempotent and answers that entry.
          plugins: [scriptedLanding({ listed, events, reads, enqueueId: 'h0001', backdateMs: 60_000 })],
        },
        Effect.gen(function* () {
          const { item, thread } = yield* acceptedReview('Queued before the review')
          const waiting = yield* itemWithin(item.id, each => (each.attentionNote ?? '').includes('queued for landing'))
          assert.include(waiting.attentionNote ?? '', 'integration h0001', 'the note names the entry the accept was given')

          const landed = entryOf(item, thread, { id: 'h0001', status: 'landed', enqueuedAt: (yield* Clock.currentTimeMillis) - 60_000 })
          yield* Ref.set(listed, [landed])
          yield* PubSub.publish(events, landed)
          const done = yield* itemWithin(item.id, each => each.status === 'done')
          assert.strictEqual(done.status, 'done', done.attentionNote ?? 'the entry its own note names is this item’s landing')
        }),
      )
    }),
  )

  live('the same older entry parking writes the parked note on the item that waits on it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Ref.make<ReadonlyArray<Entry>>([])
      const events = yield* PubSub.unbounded<Entry>()
      const reads = yield* Queue.unbounded<ReadonlyArray<Entry>>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('already-queued-park.txt'),
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          plugins: [scriptedLanding({ listed, events, reads, enqueueId: 'h0002', backdateMs: 60_000 })],
        },
        Effect.gen(function* () {
          const { item, thread } = yield* acceptedReview('Queued before the review, then parked')
          yield* itemWithin(item.id, each => (each.attentionNote ?? '').includes('queued for landing'))

          const parked = {
            ...entryOf(item, thread, { id: 'h0002', status: 'refused', enqueuedAt: (yield* Clock.currentTimeMillis) - 60_000 }),
            note: 'the gate refused it',
          }
          yield* Ref.set(listed, [parked])
          yield* PubSub.publish(events, parked)
          const blocked = yield* itemWithin(item.id, each => (each.attentionNote ?? '').includes('parked'))
          assert.strictEqual(blocked.status, 'review')
          assert.include(blocked.attentionNote ?? '', 'the gate refused it', 'the recovery the queue gave reaches the item')
        }),
      )
    }),
  )

  live('the waiting note says it is queued, and never asks for a fix', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Ref.make<ReadonlyArray<Entry>>([])
      const events = yield* PubSub.unbounded<Entry>()
      const reads = yield* Queue.unbounded<ReadonlyArray<Entry>>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('queued.txt'),
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          plugins: [scriptedLanding({ listed, events, reads, enqueueId: 'd1234567' })],
        },
        Effect.gen(function* () {
          const { item, thread } = yield* acceptedReview('Queued only')
          yield* Ref.set(listed, [entryOf(item, thread, { id: 'd1234567', status: 'queued', enqueuedAt: yield* Clock.currentTimeMillis })])
          const waiting = yield* untilItem(item.id, each => (each.attentionNote ?? '').includes('queued for landing'))
          assert.strictEqual(waiting.attention, 'blocked')
          assert.include(waiting.attentionNote ?? '', 'accepted; queued for landing as integration d1234567')
          assert.include(waiting.attentionNote ?? '', 'it moves to done when that lands')
          assert.notInclude(waiting.attentionNote ?? '', 'Fix it', 'a queued landing is not a failure to fix')
        }),
      )
    }),
  )
})
