import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contributeEach } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, orgsCreate, threadsUnshare } from '@notrecode/members/contracts'
import { makeParticipantsPlugin } from '@notrecode/participants'
import { makePresencePlugin, presenceOverview, presenceSetStatus, presenceWatch } from '@notrecode/presence'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Layer, Option, Path, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

/**
 * PR #82 review, should-fix 3: one `presence.overview` follower per open thread list, and each used to re-read every
 * lease and ask `threads.get` of every thread on the board on every presence notice and every 10 s tick, so one person
 * moving cost (followers × threads) kernel calls. The leases are now read once per change for everyone and each
 * follower keeps its own read rights until membership or sharing changes; these tests count the calls on the real
 * kernel and pin that the rights stay the follower's own.
 */

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })
const root = as('root')

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

/** Counts every operation the kernel starts, by id, from every plugin: the cost a follower puts on the server. */
const makeCounter = () => {
  const counts = new Map<string, number>()
  const plugin = definePlugin({
    id: 'fixture-call-counter',
    version: '1.0.0',
    setup: Effect.succeed([
      contributeEach({
        select: () => true,
        build: operation => ({
          phase: 'observe',
          name: 'count',
          tap: event =>
            Effect.sync(() => {
              if (event._tag === 'Started') counts.set(operation.id, (counts.get(operation.id) ?? 0) + 1)
            }),
        }),
      }),
    ]),
  })
  const total = () => [...counts.values()].reduce((sum, count) => sum + count, 0)
  return { plugin, counts, total }
}

type Overview = typeof presenceOverview.output.Type

const people = 12
const threads = 6

describe('presence.overview: what one move costs the server (PR #82 review, should-fix 3)', () => {
  it.effect('one focus change costs the followers no read right, and a quiet tick costs nothing', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const counter = makeCounter()
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        makeMembersPlugin({ owners: ['root'] }),
        makeParticipantsPlugin(),
        makePresencePlugin(),
        counter.plugin,
      ])
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      const ids = Array.from({ length: people }, (_, index) => `u${index}`)
      for (const participant of ids) yield* kernel.invoke(membersAdd, { org: 'acme', participant, role: 'member' }).pipe(withInvocation(root))
      const created: Array<string> = []
      for (let index = 0; index < threads; index += 1)
        created.push((yield* kernel.invoke(threadsCreate, { title: `T${index}` }).pipe(withInvocation(as('u0')))).id)
      for (const [index, participant] of ids.entries())
        yield* kernel
          .invoke(presenceWatch, { thread: created[index % threads] ?? '', focus: { panel: 'thread', anchor: null } })
          .pipe(withInvocation(as(participant)))

      // Every person but the mover follows the rows, as each open thread list does.
      const followers = ids.slice(1)
      const views = new Map<string, Queue.Queue<Overview>>()
      for (const participant of followers) {
        const queue = yield* Queue.unbounded<Overview>()
        views.set(participant, queue)
        yield* kernel.stream(presenceOverview, {}).pipe(
          Stream.provideService(CurrentInvocation, as(participant)),
          Stream.runForEach(overview => Queue.offer(queue, overview)),
          Effect.forkScoped,
        )
      }
      for (const participant of followers) {
        const first = yield* Queue.take(views.get(participant) ?? (yield* Queue.unbounded<Overview>()))
        assert.strictEqual(first.threads.length, threads, `${participant} sees every thread's row`)
      }

      counter.counts.clear()
      yield* kernel.invoke(presenceWatch, { thread: created[0] ?? '', focus: { panel: 'replay', anchor: 'step-3' } }).pipe(withInvocation(as('u0')))
      const moved = (overview: Overview) =>
        overview.threads.find(row => row.thread === created[0])?.watchers.find(watcher => watcher.participant === 'u0')?.focus?.panel === 'replay'
      for (const participant of followers) {
        const next = yield* Queue.take(views.get(participant) ?? (yield* Queue.unbounded<Overview>()))
        assert.isTrue(moved(next), `${participant} sees u0 move to the replay`)
      }
      const rights = counter.counts.get('threads.get') ?? 0
      // The mover's own heartbeat asks its thread's right once or twice; the old code asked one per thread per follower
      // (11 × 6 = 66), and re-read every face's name with it.
      assert.isAtMost(rights, 2, `threads.get calls after one move: ${JSON.stringify([...counter.counts])}`)
      assert.isAtMost(counter.total(), people, `kernel calls after one move: ${JSON.stringify([...counter.counts])}`)

      // The heartbeat tick: ten seconds on, every lease is still fresh, so no follower asks anything. Ten more and the
      // leases went stale: the board is read again, the rows empty, and still no right is asked.
      counter.counts.clear()
      yield* TestClock.adjust(10_000)
      yield* TestClock.adjust(10_000)
      for (const participant of followers) {
        const next = yield* Queue.take(views.get(participant) ?? (yield* Queue.unbounded<Overview>()))
        assert.deepStrictEqual(next.threads, [], `${participant}'s rows empty once every lease went stale`)
      }
      assert.strictEqual(counter.counts.get('threads.get') ?? 0, 0, `threads.get calls over two ticks: ${JSON.stringify([...counter.counts])}`)
      assert.strictEqual(counter.total(), 0, `kernel calls over two ticks: ${JSON.stringify([...counter.counts])}`)

      // A tab that went quiet and beats again is back on the rows at once: its return is a notice, since no tick re-reads
      // a board that holds no lease.
      yield* kernel.invoke(presenceWatch, { thread: created[1] ?? '' }).pipe(withInvocation(as('u1')))
      const back = yield* Queue.take(views.get('u2') ?? (yield* Queue.unbounded<Overview>()))
      assert.deepStrictEqual(
        back.threads.map(row => [row.thread, row.watchers.map(watcher => watcher.participant)]),
        [[created[1], ['u1']]],
        'u1 is back on its thread’s row for u2',
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a remembered right goes with a sharing change, and an Invisible person never comes back from a cache', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), makeParticipantsPlugin(), makePresencePlugin()])
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      for (const participant of ['alice', 'bob', 'carol'])
        yield* kernel.invoke(membersAdd, { org: 'acme', participant, role: 'member' }).pipe(withInvocation(root))
      const open = yield* kernel.invoke(threadsCreate, { title: 'Open' }).pipe(withInvocation(as('alice')))
      const later = yield* kernel.invoke(threadsCreate, { title: 'Later secret' }).pipe(withInvocation(as('alice')))
      const secret = yield* kernel.invoke(threadsCreate, { title: 'Secret' }).pipe(withInvocation(as('alice')))
      yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(as('alice')))
      yield* kernel.invoke(presenceWatch, { thread: open.id }).pipe(withInvocation(as('alice')))
      yield* kernel.invoke(presenceWatch, { thread: later.id, session: 'later' }).pipe(withInvocation(as('alice')))
      yield* kernel.invoke(presenceWatch, { thread: secret.id, session: 'secret' }).pipe(withInvocation(as('alice')))
      yield* kernel.invoke(presenceWatch, { thread: open.id }).pipe(withInvocation(as('carol')))

      const views = yield* Queue.unbounded<ReadonlyArray<readonly [string, ReadonlyArray<string>]>>()
      yield* kernel.stream(presenceOverview, {}).pipe(
        Stream.provideService(CurrentInvocation, as('bob')),
        Stream.runForEach(overview =>
          Queue.offer(
            views,
            overview.threads
              .map(row => [row.thread, row.watchers.map(watcher => watcher.participant).sort()] as const)
              .sort(([left], [right]) => left.localeCompare(right)),
          ),
        ),
        Effect.forkScoped,
      )
      const sorted = (rows: ReadonlyArray<readonly [string, ReadonlyArray<string>]>) => [...rows].sort(([left], [right]) => left.localeCompare(right))
      assert.deepStrictEqual(
        yield* Queue.take(views),
        sorted([
          [open.id, ['alice', 'carol']],
          [later.id, ['alice']],
        ]),
        'bob reads the open threads, not the secret one',
      )

      // A move on the secret thread tells bob nothing, and changes nothing he sees.
      yield* kernel.invoke(presenceWatch, { thread: secret.id, session: 'secret', focus: { panel: 'replay', anchor: null } }).pipe(withInvocation(as('alice')))
      // Alice stops sharing the other thread: bob had read it, and the members plugin's change drops it from his rows at
      // once, with no presence notice and no tick.
      yield* kernel.invoke(threadsUnshare, { thread: later.id }).pipe(withInvocation(as('alice')))
      assert.deepStrictEqual(yield* Queue.take(views), [[open.id, ['alice', 'carol']]], 'the unshared thread leaves bob’s rows')

      // Carol goes Invisible: every reader's rows drop her, the names bob had resolved notwithstanding.
      yield* kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(withInvocation(as('carol')))
      assert.deepStrictEqual(yield* Queue.take(views), [[open.id, ['alice']]], 'carol is on no row once Invisible')
      // Her next heartbeat, a tick and a move elsewhere leave her off them: nothing cached brings her back.
      yield* kernel.invoke(presenceWatch, { thread: open.id, focus: { panel: 'thread', anchor: null } }).pipe(withInvocation(as('carol')))
      yield* TestClock.adjust(10_000)
      yield* kernel.invoke(presenceWatch, { thread: open.id, focus: { panel: 'replay', anchor: null } }).pipe(withInvocation(as('alice')))
      yield* kernel.invoke(presenceWatch, { thread: open.id, session: 'second' }).pipe(withInvocation(as('bob')))
      const since = yield* Queue.clear(views)
      assert.isTrue(
        since.every(rows => rows.every(([, faces]) => !faces.includes('carol'))),
        `no view since shows carol: ${JSON.stringify(since)}`,
      )
      const fresh = yield* Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, as('bob'))))
      assert.deepStrictEqual(
        Option.map(fresh, overview => overview.threads.map(row => [row.thread, row.watchers.map(watcher => watcher.participant)])),
        Option.some([[open.id, ['alice']]]),
        'a new reader does not see her either',
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
