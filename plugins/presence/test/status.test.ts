import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import {
  makePresencePlugin,
  presenceChanged,
  presenceHere,
  presenceIdOf,
  presenceList,
  presenceOverview,
  presenceSetStatus,
  presenceSetVisibility,
  presenceTyping,
  presenceVisibility,
  presenceWatch,
  presenceWhereabouts,
} from '@notrecode/presence'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Option, Path, Queue, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

/**
 * M75, the owner's ask: "a colleague sees I have been idle 15 minutes on a thread because I am in a game; let me choose
 * to show my presence or not". Each person picks Visible, Hide where I am or Invisible, server-side so it holds on every
 * tab, device and terminal. Invisible leaves the person out of every presence read anyone else makes, whoever reads it (a
 * person, an agent — even one working for her —, a guest, another installation); she alone still sees herself. A lighter
 * choice, "Don't show when I'm idle", keeps a visible person present but never faded nor "away N min".
 */

const as = (participant: Participant): Invocation => ({ participant, scope: {}, correlationId: `corr-${participant.id}` })
const bea = as({ id: 'bea', kind: 'human' })
const sam = as({ id: 'sam', kind: 'human' })
const ann = as({ id: 'ann', kind: 'human' })
/** An agent turn Bea started: it acts for her, and still reads no trace of her. */
const coder = as({ id: 'agent:coder', kind: 'agent', onBehalfOf: { id: 'bea', kind: 'human' } })
const guest = as({ id: 'guest:inv-1:1', kind: 'human' })
/** Another installation co-editing the thread (federation's peer participant). */
const peer = as({ id: 'did:key:zPeerB', kind: 'human', installation: 'did:key:zPeerB' })
/** How presence names it (PR #82 review 2, point 3): by installation and id, never as this installation's person. */
const peerId = presenceIdOf(peer.participant)
const readers = [
  ['a person', sam],
  ['an agent working for her', coder],
  ['a guest', guest],
  ['another installation', peer],
] as const

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

const ids = (watchers: ReadonlyArray<{ readonly participant: string }>) => [...new Set(watchers.map(watcher => watcher.participant))].sort()

describe('presence status: Visible, Hide where I am or Invisible (M75)', () => {
  it.effect('Visible is the default; the status round-trips and is the same choice as "Hide where I am"', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const read = (who: Invocation) => kernel.invoke(presenceVisibility, {}).pipe(withInvocation(who))
      assert.deepStrictEqual(yield* read(bea), { where: true, agents: 'grouped', status: 'visible', showIdle: true })

      const invisible = yield* kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(withInvocation(bea))
      assert.deepStrictEqual(invisible, { where: false, agents: 'grouped', status: 'invisible', showIdle: true }, 'invisible shares no place either')
      assert.deepStrictEqual(yield* read(bea), invisible, 'stored on the server: every tab, device and the CLI read it')
      assert.strictEqual((yield* read(sam)).status, 'visible', 'sam keeps his own')

      // An older page's switch sends `where` alone: it never turns Invisible off by accident.
      assert.strictEqual((yield* kernel.invoke(presenceSetVisibility, { where: true }).pipe(withInvocation(bea))).status, 'invisible')

      assert.deepStrictEqual(yield* kernel.invoke(presenceSetStatus, { status: 'hide-where' }).pipe(withInvocation(bea)), {
        where: false,
        agents: 'grouped',
        status: 'hide-where',
        showIdle: true,
      })
      assert.strictEqual((yield* kernel.invoke(presenceSetVisibility, { where: true }).pipe(withInvocation(bea))).status, 'visible', 'the old switch')
      assert.strictEqual((yield* kernel.invoke(presenceSetVisibility, { where: false }).pipe(withInvocation(bea))).status, 'hide-where')

      const steady = yield* kernel.invoke(presenceSetStatus, { showIdle: false }).pipe(withInvocation(bea))
      assert.deepStrictEqual(steady, { where: false, agents: 'grouped', status: 'hide-where', showIdle: false }, 'a field left out keeps its value')
      assert.deepStrictEqual(yield* kernel.invoke(presenceSetStatus, { status: 'visible' }).pipe(withInvocation(bea)), {
        where: true,
        agents: 'grouped',
        status: 'visible',
        showIdle: false,
      })
    }).pipe(Effect.provide(database)),
  )

  it.effect('Invisible: no read by a person, an agent working for her, a guest or another installation shows a trace of her', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(withInvocation(bea))
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'bea-tab', focus: { panel: 'thread', anchor: 'm-1' } }).pipe(withInvocation(bea))
      yield* kernel.invoke(presenceWatch, { thread: 't2', via: 'cli', session: 'bea-term' }).pipe(withInvocation(bea))
      yield* kernel.invoke(presenceTyping, { thread: 't1', typing: true }).pipe(withInvocation(bea))
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'ann-tab' }).pipe(withInvocation(ann))

      for (const [label, reader] of readers) {
        const header = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(reader))
        assert.notInclude(ids(header.watchers), 'bea', `${label}: no avatar in the header stack, no reading mark`)
        const alone = yield* kernel.invoke(presenceList, { thread: 't2' }).pipe(withInvocation(reader))
        assert.deepStrictEqual([alone.watching, alone.state, alone.watchers.length], [0, 'unattended', 0], `${label}: t2 reads as nobody there`)

        const beat = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web' }).pipe(withInvocation(reader))
        assert.notInclude(ids(beat.watchers), 'bea', `${label}: a heartbeat's answer`)
        const followed = yield* Stream.runHead(kernel.stream(presenceChanged, { thread: 't1' }).pipe(Stream.provideService(CurrentInvocation, reader)))
        assert.notInclude(ids(Option.getOrThrow(followed).watchers), 'bea', `${label}: the live header`)

        const rows = Option.getOrThrow(yield* Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, reader))))
        assert.notInclude(
          rows.threads.map(row => row.thread),
          't2',
          `${label}: no row face on the thread only she watches`,
        )
        for (const row of rows.threads) {
          assert.notInclude(ids(row.watchers), 'bea', `${label}: no row avatar`)
          assert.isUndefined(row.typing, `${label}: no typing flag`)
        }

        const here = yield* kernel.invoke(presenceHere, {}).pipe(withInvocation(reader))
        assert.notInclude(
          here.here.map(entry => entry.participant),
          'bea',
          `${label}: not in Here now`,
        )
        const where = yield* Stream.runHead(kernel.stream(presenceWhereabouts, { participant: 'bea' }).pipe(Stream.provideService(CurrentInvocation, reader)))
        assert.deepStrictEqual(Option.getOrThrow(where), { participant: 'bea', thread: null, focus: null }, `${label}: nobody can follow her`)
      }

      // She still sees everyone, and herself, marked so her page reminds her (and never shares her composer).
      const own = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(bea))
      assert.includeMembers(ids(own.watchers), ['ann', 'bea', 'sam'])
      assert.deepStrictEqual(
        own.watchers.filter(watcher => watcher.participant === 'bea').map(watcher => watcher.invisible),
        [true],
      )
      assert.isUndefined(own.watchers.find(watcher => watcher.participant === 'ann')?.invisible, 'only her own lease is marked')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an invisible person cannot present, and going invisible ends her presentation', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const presenting = yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'tab', presenting: true }).pipe(withInvocation(bea))
      assert.isTrue(presenting.self.presenting)
      yield* kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(withInvocation(bea))
      const again = yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'tab', presenting: true }).pipe(withInvocation(bea))
      assert.isFalse(again.self.presenting, 'refused, as for a person hiding where')
      yield* kernel.invoke(presenceSetStatus, { status: 'visible' }).pipe(withInvocation(bea))
      const shown = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(sam))
      assert.deepStrictEqual(
        shown.watchers.map(watcher => [watcher.participant, watcher.presenting]),
        [['bea', false]],
        'showing again does not bring the presentation back',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('the header Sam follows drops her the moment she goes invisible and shows her again when she is visible', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'bea-tab' }).pipe(withInvocation(bea))
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'sam-tab' }).pipe(withInvocation(sam))
      const views = yield* Queue.unbounded<ReadonlyArray<string>>()
      yield* kernel.stream(presenceChanged, { thread: 't1' }).pipe(
        Stream.provideService(CurrentInvocation, sam),
        Stream.runForEach(view => Queue.offer(views, ids(view.watchers))),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(yield* Queue.take(views), ['bea', 'sam'])
      yield* kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(withInvocation(bea))
      assert.deepStrictEqual(yield* Queue.take(views), ['sam'])
      yield* kernel.invoke(presenceSetStatus, { status: 'visible' }).pipe(withInvocation(bea))
      assert.deepStrictEqual(yield* Queue.take(views), ['bea', 'sam'])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a lease marked invisible (another installation forwarding its person’s status) shows to its holder only', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const own = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'bob-tab', invisible: true }).pipe(withInvocation(peer))
      assert.deepStrictEqual(
        own.watchers.map(watcher => [watcher.participant, watcher.invisible]),
        [[peerId, true]],
        'the peer reads its own lease, marked',
      )
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'sam-tab' }).pipe(withInvocation(sam))
      assert.deepStrictEqual(ids((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(sam))).watchers), ['sam'])
      const rows = Option.getOrThrow(yield* Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, ann))))
      assert.deepStrictEqual(
        rows.threads.map(row => ids(row.watchers)),
        [['sam']],
      )
      const where = yield* Stream.runHead(kernel.stream(presenceWhereabouts, { participant: peerId }).pipe(Stream.provideService(CurrentInvocation, sam)))
      assert.strictEqual(Option.getOrThrow(where).thread, null)

      // Its next beat without the mark (the person turned visible) shows it again.
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'bob-tab' }).pipe(withInvocation(peer))
      assert.deepStrictEqual(ids((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(sam))).watchers), [peerId, 'sam'].sort())
    }).pipe(Effect.provide(database)),
  )

  it.effect('an agent cannot go Invisible: what works in a thread is always shown working there (D176)', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const refused = yield* kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(withInvocation(coder), Effect.flip)
      assert.strictEqual(refused._tag, 'PresenceInputInvalid')
      assert.strictEqual((yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(coder))).status, 'visible')
      // Its own lease cannot carry the mark either: that flag is for another installation's person.
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'coder-run', invisible: true }).pipe(withInvocation(coder))
      assert.deepStrictEqual(ids((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(sam))).watchers), ['agent:coder'])
      // Hiding where stays open to it: the agent is still seen working, only not where.
      assert.strictEqual((yield* kernel.invoke(presenceSetStatus, { status: 'hide-where' }).pipe(withInvocation(coder))).status, 'hide-where')
    }).pipe(Effect.provide(database)),
  )

  it.effect('"Don’t show when I’m idle": others read her present, never stale nor away; she still reads her own age', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceSetStatus, { showIdle: false }).pipe(withInvocation(bea))
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'bea-tab' }).pipe(withInvocation(bea))
      yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'ann-tab' }).pipe(withInvocation(ann))
      // 20 s without a heartbeat from either: past `staleAfterMillis` (15 s), inside the lease (30 s).
      yield* TestClock.adjust(20_000)
      const seen = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(sam))
      const of = (id: string) => seen.watchers.find(watcher => watcher.participant === id)
      assert.deepStrictEqual([of('bea')?.stale, of('bea')?.ageMillis, of('bea')?.hidesIdle], [false, 0, true], 'never faded, no "away 20s"')
      assert.strictEqual(of('bea')?.seenAt, 30_000, 'nor a last beat to count the 20 s from')
      assert.deepStrictEqual([of('ann')?.stale, of('ann')?.hidesIdle], [true, undefined], 'ann, who shows idle, fades as before')
      // The thread list agrees with the header: a quiet lease leaves its row, unless its person hides being idle.
      const rows = Option.getOrThrow(yield* Stream.runHead(kernel.stream(presenceOverview, {}).pipe(Stream.provideService(CurrentInvocation, sam))))
      assert.deepStrictEqual(
        rows.threads.map(row => ids(row.watchers)),
        [['bea']],
      )
      const own = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(bea))
      assert.isTrue(own.watchers.find(watcher => watcher.participant === 'bea')?.stale, 'her own page reads the truth')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a database from before the status keeps what its rows meant: a hidden "where" reads Hide where I am', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({
        plugin: 'presence',
        migrations: [
          {
            id: '002-presence-focus',
            run: Effect.asVoid(sql`CREATE TABLE presence_prefs (participant TEXT PRIMARY KEY, share_where INTEGER NOT NULL)`),
          },
          { id: '008-presence-agents', run: Effect.asVoid(sql`ALTER TABLE presence_prefs ADD COLUMN agents TEXT NOT NULL DEFAULT 'grouped'`) },
        ],
      })
      yield* sql`INSERT INTO presence_prefs (participant, share_where, agents) VALUES ('ann', 0, 'hidden'), ('sam', 1, 'all')`
      // The other steps as an installation already ran them, so only the M75 step is new.
      yield* sql`CREATE TABLE presence_leases (thread TEXT NOT NULL, participant TEXT NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL,
        via TEXT NOT NULL, name TEXT, run_id TEXT, since INTEGER NOT NULL, seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        focus_panel TEXT, focus_anchor TEXT, focus_at INTEGER, following TEXT, host TEXT, owner TEXT, presenting INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (thread, participant, session))`
      yield* sql`CREATE TABLE presence_typing (thread TEXT NOT NULL, participant TEXT NOT NULL, kind TEXT NOT NULL, since INTEGER NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (thread, participant))`
      yield* migrate({
        plugin: 'presence',
        migrations: [
          '001-presence-leases',
          '003-presence-focus-at',
          '004-presence-following',
          '005-presence-origin',
          '006-presence-typing',
          '007-presence-presenting',
        ].map(id => ({ id, run: Effect.void })),
      })
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      assert.deepStrictEqual(yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(ann)), {
        where: false,
        agents: 'hidden',
        status: 'hide-where',
        showIdle: true,
      })
      assert.deepStrictEqual(yield* kernel.invoke(presenceVisibility, {}).pipe(withInvocation(sam)), {
        where: true,
        agents: 'all',
        status: 'visible',
        showIdle: true,
      })
    }).pipe(Effect.provide(database)),
  )
})
