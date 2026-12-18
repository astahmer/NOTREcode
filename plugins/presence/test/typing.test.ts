import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, orgsCreate, threadsUnshare } from '@notrecode/members/contracts'
import { makePresencePlugin, presenceOverview, presenceSetVisibility, presenceTyping, presenceWatch } from '@notrecode/presence'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Exit, FileSystem, Layer, Option, Path, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

/**
 * Who is typing (plan §8.1 "Lee is typing" and the rows' typing dot, §8.2.3): a keystroke in a thread's composer sets a
 * short-lived flag, `presence.overview` carries it on the thread's row, and it ends a few seconds after the last
 * keystroke or at once on send. The caller never reads themself, a person who hides where they are is never shown,
 * a thread the caller cannot read is never named, and an agent is never "typing".
 */

const as = (id: string, kind: Invocation['participant']['kind'] = 'human'): Invocation => ({
  participant: { id, kind },
  scope: {},
  correlationId: `corr-${id}`,
})
const root = as('root')
const alice = as('alice')
const bob = as('bob')
const carol = as('carol')
const helper = as('agent:helper', 'agent')

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

/** Each row as the typing dot and the composer line read it: thread, who types there, how many. */
type Typing = ReadonlyArray<readonly [string, ReadonlyArray<string>, number]>
const typingOf = (overview: typeof presenceOverview.output.Type): Typing =>
  overview.threads.flatMap(row => {
    const typists = row.watchers.filter(watcher => watcher.typing === true).map(watcher => watcher.participant)
    return (row.typing ?? 0) === 0 && typists.length === 0 ? [] : [[row.thread, typists, row.typing ?? 0] as const]
  })

describe('presence.typing: who is typing in a thread', () => {
  it.effect('a keystroke puts the typist on the row, a few seconds of quiet or a send takes them off', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin({ typingMillis: 4_000 })])
      yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(bob))

      const views = yield* Queue.unbounded<Typing>()
      yield* kernel.stream(presenceOverview, {}).pipe(
        Stream.provideService(CurrentInvocation, alice),
        Stream.runForEach(overview => Queue.offer(views, typingOf(overview))),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(yield* Queue.take(views), [], 'nobody types yet')

      const answer = yield* kernel.invoke(presenceTyping, { thread: 't1', typing: true }).pipe(withInvocation(bob))
      assert.deepStrictEqual(answer, { thread: 't1', typing: true, typingMillis: 4_000 })
      assert.deepStrictEqual(yield* Queue.take(views), [['t1', ['bob'], 1]], 'the flag is announced at once')

      // A renewal within the window changes nothing anyone reads, and the flag runs from the last keystroke.
      yield* TestClock.adjust(3_000)
      yield* kernel.invoke(presenceTyping, { thread: 't1', typing: true }).pipe(withInvocation(bob))
      yield* TestClock.adjust(3_000)
      assert.deepStrictEqual(yield* Queue.poll(views), Option.none(), 'still typing: no new overview')
      yield* TestClock.adjust(1_000)
      assert.deepStrictEqual(yield* Queue.take(views), [], 'four seconds after the last keystroke the flag is gone')

      yield* kernel.invoke(presenceTyping, { thread: 't1', typing: true }).pipe(withInvocation(bob))
      assert.deepStrictEqual(yield* Queue.take(views), [['t1', ['bob'], 1]])
      yield* kernel.invoke(presenceTyping, { thread: 't1', typing: false }).pipe(withInvocation(bob))
      assert.deepStrictEqual(yield* Queue.take(views), [], 'sending ends it at once')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('never shows the caller, a person who hides where they are, or an agent', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      for (const who of [alice, bob, carol, helper]) yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(who))
      yield* kernel.invoke(presenceSetVisibility, { where: false }).pipe(withInvocation(carol))

      yield* kernel.invoke(presenceTyping, { thread: 't1', typing: true }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceTyping, { thread: 't1', typing: true }).pipe(withInvocation(carol))
      const agent = yield* kernel.invoke(presenceTyping, { thread: 't1', typing: true }).pipe(withInvocation(helper))
      assert.isFalse(agent.typing, 'an agent is never typing: nothing is recorded')

      const first = (who: Invocation) =>
        Effect.map(Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, who))), Option.getOrThrow)
      assert.deepStrictEqual(typingOf(yield* first(bob)), [['t1', ['alice'], 1]], 'bob sees alice type, not hidden carol nor the agent')
      assert.deepStrictEqual(typingOf(yield* first(alice)), [], 'alice never sees herself typing')
    }).pipe(Effect.provide(database)),
  )

  it.effect('puts a typist with no lease on the row, first among its faces', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      for (const id of ['p1', 'p2', 'p3', 'p4']) {
        yield* kernel.invoke(presenceWatch, { thread: 't1' }).pipe(withInvocation(as(id)))
        yield* TestClock.adjust(10)
      }
      yield* kernel.invoke(presenceTyping, { thread: 't1', typing: true }).pipe(withInvocation(as('p1')))
      // The composer types before the header chip has beaten: the typist is on the thread all the same.
      yield* kernel.invoke(presenceTyping, { thread: 't2', typing: true }).pipe(withInvocation(as('p5')))

      const overview = Option.getOrThrow(yield* Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, bob))))
      assert.deepStrictEqual(
        overview.threads.map(row => [row.thread, row.watchers.map(watcher => [watcher.participant, watcher.typing === true]), row.watching, row.typing ?? 0]),
        [
          [
            't1',
            [
              ['p1', true],
              ['p4', false],
              ['p3', false],
            ],
            4,
            1,
          ],
          ['t2', [['p5', true]], 1, 1],
        ],
        'the typist is drawn even past the three faces, and counted once',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('names no thread the caller cannot read, and refuses to type there', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const presence = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), makePresencePlugin()])
      yield* presence.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
      for (const participant of ['alice', 'bob']) yield* presence.invoke(membersAdd, { org: 'acme', participant, role: 'member' }).pipe(withInvocation(root))
      const secret = yield* presence.invoke(threadsCreate, { title: 'Secret' }).pipe(withInvocation(alice))
      yield* presence.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(alice))

      yield* presence.invoke(presenceTyping, { thread: secret.id, typing: true }).pipe(withInvocation(alice))
      const refused = yield* Effect.exit(presence.invoke(presenceTyping, { thread: secret.id, typing: true }).pipe(withInvocation(bob)))
      assert.isTrue(Exit.isFailure(refused), 'bob may not read the thread, so he may not type in it')

      const overview = Option.getOrThrow(yield* Stream.runHead(presence.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, bob))))
      assert.deepStrictEqual(overview.threads, [], 'alice typing in her secret thread names it to nobody')
    }).pipe(Effect.provide(database)),
  )
})
