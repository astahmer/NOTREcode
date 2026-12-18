import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, orgsCreate, threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { makeParticipantsPlugin } from '@notrecode/participants'
import { makePresencePlugin, presenceOverview, presenceSetVisibility, presenceWatch } from '@notrecode/presence'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Layer, Option, Path, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

/**
 * M11 (plan §9, D1, D20): the thread list's rows show who else is on each thread. One `presence.overview` stream feeds
 * every row of a page, so it must hold the D1 rules by itself: a thread the caller cannot read is never named, and a person
 * who chose "Hide where I am" is on no row at all (where they are is the thread itself, §8.2.3).
 */

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })
const root = as('root')
const alice = as('alice')
const bob = as('bob')
const carol = as('carol')

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

type Rows = ReadonlyArray<readonly [string, ReadonlyArray<string>, number]>

describe('presence.overview: who is on each thread row (M11)', () => {
  it.effect('lists only threads the caller can read and never a person who hides where they are', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), makeParticipantsPlugin(), makePresencePlugin()])
      yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      for (const participant of ['alice', 'bob', 'carol'])
        yield* kernel.invoke(membersAdd, { org: 'acme', participant, role: 'member' }).pipe(withInvocation(root))
      const open = yield* kernel.invoke(threadsCreate, { title: 'Open' }).pipe(withInvocation(alice))
      const secret = yield* kernel.invoke(threadsCreate, { title: 'Secret' }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(alice))
      const quiet = yield* kernel.invoke(threadsCreate, { title: 'Quiet' }).pipe(withInvocation(carol))

      yield* kernel.invoke(presenceWatch, { thread: open.id, session: 'a' }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: secret.id, session: 'b' }).pipe(withInvocation(alice))
      yield* TestClock.adjust(500)
      yield* kernel.invoke(presenceSetVisibility, { where: false }).pipe(withInvocation(carol))
      yield* kernel.invoke(presenceWatch, { thread: quiet.id }).pipe(withInvocation(carol))
      yield* kernel.invoke(presenceWatch, { thread: open.id }).pipe(withInvocation(carol))
      yield* TestClock.adjust(500)
      yield* kernel.invoke(presenceWatch, { thread: open.id }).pipe(withInvocation(bob))

      const rowsOf = (overview: typeof presenceOverview.output.Type): Rows =>
        overview.threads.map(row => [row.thread, row.watchers.map(watcher => watcher.participant), row.watching] as const)
      const first = (who: Invocation) =>
        Effect.map(Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, who))), Option.getOrThrow)

      assert.deepStrictEqual(rowsOf(yield* first(bob)), [[open.id, ['alice'], 1]], 'bob reads neither alice’s secret thread nor hidden carol, and not himself')
      assert.deepStrictEqual(rowsOf(yield* first(alice)), [[open.id, ['bob'], 1]], 'alice alone on her secret thread puts no one on its row')
      assert.deepStrictEqual(rowsOf(yield* first(carol)), [[open.id, ['bob', 'alice'], 2]], 'carol hides herself, not the others')

      // Live: carol sharing where she is again puts her back on the rows bob reads, at once.
      const views = yield* Queue.unbounded<Rows>()
      yield* kernel.stream(presenceOverview, {}).pipe(
        Stream.provideService(CurrentInvocation, bob),
        Stream.runForEach(overview => Queue.offer(views, rowsOf(overview))),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(yield* Queue.take(views), [[open.id, ['alice'], 1]])
      yield* kernel.invoke(presenceSetVisibility, { where: true }).pipe(withInvocation(carol))
      const byThread = (rows: Rows) => [...rows].sort(([left], [right]) => left.localeCompare(right))
      assert.deepStrictEqual(
        byThread(yield* Queue.take(views)),
        byThread([
          [open.id, ['carol', 'alice'], 2],
          [quiet.id, ['carol'], 1],
        ]),
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('names no thread this installation does not hold, even to a guest invited to one thread', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), makePresencePlugin()])
      const guest = as('guest:inv_a:1')
      const invited = yield* kernel.invoke(threadsCreate, { title: 'Invited' }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsShare, { thread: invited.id, with: 'guest:inv_a:*', rights: ['read'] }).pipe(withInvocation(root))
      yield* kernel.invoke(presenceWatch, { thread: invited.id }).pipe(withInvocation(root))
      // A lease on an id `threads.get` does not know (a peer's thread, a purged one): its guard lets the call through to a
      // not-found, which `presence.list` reads as open. The overview enumerates, so it must not: no row stands for it.
      yield* kernel.invoke(presenceWatch, { thread: 'not-held-here' }).pipe(withInvocation(alice))

      const overview = Option.getOrThrow(yield* Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, guest))))
      assert.deepStrictEqual(
        overview.threads.map(row => [row.thread, row.watchers.map(watcher => watcher.participant), row.watching]),
        [[invited.id, ['root'], 1]],
        'the guest reads her invited thread’s row and learns of no other thread or who is on it',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('caps each row at three faces and counts the rest', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      for (const id of ['p1', 'p2', 'p3', 'p4', 'p5']) {
        yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(as(id)))
        yield* TestClock.adjust(10)
      }
      const overview = Option.getOrThrow(yield* Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, bob))))
      assert.deepStrictEqual(
        overview.threads.map(row => [row.thread, row.watchers.map(watcher => watcher.participant), row.watching]),
        [['t1', ['p5', 'p4', 'p3'], 5]],
        'the three seen last, and the five counted',
      )
    }).pipe(Effect.provide(database)),
  )
})
