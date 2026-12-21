import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import {
  makePresencePlugin,
  presenceHere,
  presenceList,
  presenceOverview,
  presenceSetStatus,
  presenceTyping,
  presenceVisibility,
  presenceWatch,
  presenceWhereabouts,
} from '@notrecode/presence'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { makeLeaseStore } from '../src/store.ts'
import { Effect, FileSystem, Layer, Option, Path, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

/**
 * PR #82 review 2, point 3: presence keys each person by installation and participant. Another installation's `alice`
 * (federation's forwarded participant, `installation` set) is not this installation's `alice`: what one chooses or does
 * (Invisible, a lease and its focus, whom its tab follows, when it was last seen, its typing) never reads as the other's.
 * Another installation's person is named `JSON.stringify([installation, id])` in every answer (D186, PROPOSED), the key
 * the inbox and the kernel's idempotency already use for a peer.
 */

const as = (participant: Participant): Invocation => ({ participant, scope: {}, correlationId: `corr-${participant.id}` })
const alice = as({ id: 'alice', kind: 'human' })
const peerAlice = as({ id: 'alice', kind: 'human', installation: 'did:key:zB' })
const sam = as({ id: 'sam', kind: 'human' })
const peerKey = JSON.stringify(['did:key:zB', 'alice'])

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

const ids = (watchers: ReadonlyArray<{ readonly participant: string }>) => [...new Set(watchers.map(watcher => watcher.participant))].sort()

describe('presence keys a person by installation and participant (PR #82 review 2, point 3)', () => {
  it.effect('another installation’s Invisible alice never hides this installation’s alice', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'b-tab', invisible: true }).pipe(withInvocation(peerAlice))
      yield* kernel.invoke(presenceWatch, { thread: 't2', via: 'web', session: 'a-tab', focus: { panel: 'thread', anchor: 'm-1' } }).pipe(withInvocation(alice))

      assert.strictEqual((yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(alice))).status, 'visible', 'her own status is untouched')
      assert.deepStrictEqual(ids((yield* kernel.invoke(presenceList, { thread: 't2' }).pipe(withInvocation(sam))).watchers), ['alice'], 'the header')
      const rows = Option.getOrThrow(yield* Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, sam))))
      assert.deepStrictEqual(
        rows.threads.map(row => [row.thread, ids(row.watchers)]),
        [['t2', ['alice']]],
        'the rows',
      )
      const here = yield* kernel.invoke(presenceHere, {}).pipe(withInvocation(sam))
      assert.deepStrictEqual(
        here.here.map(entry => [entry.participant, entry.thread]),
        [['alice', 't2']],
        'Here now',
      )
      const where = yield* Stream.runHead(kernel.stream(presenceWhereabouts, { participant: 'alice' }).pipe(Stream.provideService(CurrentInvocation, sam)))
      assert.strictEqual(Option.getOrThrow(where).thread, 't2', 'a follow finds her')
      assert.deepStrictEqual(ids((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(sam))).watchers), [], 'the peer stays hidden')
    }).pipe(Effect.provide(database)),
  )

  it.effect('this installation’s Invisible alice never hides another installation’s alice', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'a-tab' }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'b-tab' }).pipe(withInvocation(peerAlice))
      yield* kernel.invoke(presenceTyping, { thread: 't1', typing: true }).pipe(withInvocation(peerAlice))

      assert.strictEqual((yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(peerAlice))).status, 'visible', 'the peer’s status')
      assert.deepStrictEqual(ids((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(sam))).watchers), [peerKey], 'the header')
      const rows = Option.getOrThrow(yield* Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, sam))))
      assert.deepStrictEqual(
        rows.threads.map(row => [row.thread, row.watchers.map(watcher => [watcher.participant, watcher.typing])]),
        [['t1', [[peerKey, true]]]],
        'the row, and its typing dot',
      )
      const where = yield* Stream.runHead(kernel.stream(presenceWhereabouts, { participant: peerKey }).pipe(Stream.provideService(CurrentInvocation, sam)))
      assert.strictEqual(Option.getOrThrow(where).thread, 't1', 'a follow finds the peer')
      const hidden = yield* Stream.runHead(kernel.stream(presenceWhereabouts, { participant: 'alice' }).pipe(Stream.provideService(CurrentInvocation, sam)))
      assert.strictEqual(Option.getOrThrow(hidden).thread, null, 'and never her')
    }).pipe(Effect.provide(database)),
  )

  it.effect('two alices on one thread keep their own lease: focus, whom they follow, when they were last seen', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'sam-tab' }).pipe(withInvocation(sam))
      yield* kernel
        .invoke(presenceWatch, { thread: 't1', via: 'web', session: 'tab', focus: { panel: 'thread', anchor: 'm-1' }, following: 'sam' })
        .pipe(withInvocation(alice))
      yield* TestClock.adjust(20_000)
      const peerBeat = yield* kernel
        .invoke(presenceWatch, { thread: 't1', via: 'web', session: 'tab', focus: { panel: 'thread', anchor: 'm-2' } })
        .pipe(withInvocation(peerAlice))
      assert.isTrue(peerBeat.joined, 'the peer starts its own lease, not a renewal of hers')
      assert.strictEqual(peerBeat.self.participant, peerKey)

      const seen = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(sam))
      const of = (id: string) => seen.watchers.find(watcher => watcher.participant === id)
      assert.deepStrictEqual(ids(seen.watchers), ['alice', peerKey, 'sam'].sort())
      assert.deepStrictEqual([of('alice')?.focus?.anchor, of('alice')?.following, of('alice')?.stale], ['m-1', 'sam', true], 'hers, quiet for 20 s')
      assert.deepStrictEqual([of(peerKey)?.focus?.anchor, of(peerKey)?.following, of(peerKey)?.stale], ['m-2', null, false], 'the peer’s, fresh')
    }).pipe(Effect.provide(database)),
  )

  it.effect('each answer names its reader as its watchers do, so a page of another installation finds its own entry', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'a-tab' }).pipe(withInvocation(alice))
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'b-tab' }).pipe(withInvocation(peerAlice))

      assert.strictEqual((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(peerAlice))).you, peerKey, 'the peer’s page')
      assert.strictEqual((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(alice))).you, 'alice', 'this installation’s')
    }).pipe(Effect.provide(database)),
  )

  it.effect(
    'an Invisible another installation sent before the keys stays hidden until that person beats again, and never hides this installation’s namesake',
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* (yield* makeLeaseStore(sql)).prefsOf('alice')
        // A database from before migration 010: another installation's alice said Invisible, stored under her bare id.
        yield* sql`DELETE FROM _migrations WHERE plugin = 'presence' AND id = '010-presence-peer-keys'`
        yield* sql`INSERT INTO presence_prefs (participant, share_where, status) VALUES ('alice', 1, 'invisible-peer')`
        const store = yield* makeLeaseStore(sql)
        const peerBob = JSON.stringify(['did:key:zB', 'bob'])

        assert.deepStrictEqual([...(yield* store.invisibleAmong(['alice', peerKey, peerBob]))], [peerKey], 'her open view stays hidden')
        assert.strictEqual((yield* store.prefsOf('alice')).status, 'visible', 'this installation’s alice')
        yield* store.rememberForwarded({ participant: peerKey, invisible: false })
        assert.deepStrictEqual([...(yield* store.invisibleAmong(['alice', peerKey]))], [], 'her next heartbeat says what holds')
      }).pipe(Effect.provide(database)),
  )
})
