import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { notifyPublish, notifyResolve } from '@notrecode/runtime-contracts/notifications'
import { Effect, Exit, Queue, Scope } from 'effect'
import { type FleetHost, fleetDrain, fleetHostForget, fleetHosts, fleetHostSet } from '../src/contracts.ts'
import { HostHours } from '../src/allowed-hours.ts'
import { HostAway } from '../src/host-away.ts'
import { runWorker } from '../src/worker.ts'
import { live, startCluster } from './cluster.ts'

/**
 * Every worker stopped on 2026-12-22 and nobody knew for a day: the Fleet page has to be open to show it. A host that was
 * connected and stays away now sends its owner one notice, which closes when the host is back.
 */

interface Notice {
  readonly key: string | undefined
  readonly title: string
  readonly body: string
  readonly producer: string
  readonly granted: boolean
}

/** The notice center's two operations, each call put on a queue the test waits on. */
const recordingCenter = (published: Queue.Queue<Notice>, resolved: Queue.Queue<string | undefined>) =>
  definePlugin({
    id: 'notice-recorder',
    version: '1.0.0',
    operations: [notifyPublish, notifyResolve],
    setup: Effect.succeed([
      contribute(notifyPublish).impl({
        name: 'recorder',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            yield* Queue.offer(published, {
              key: input.dedupeKey,
              title: input.title,
              body: input.body,
              producer: `${invocation.participant.kind}:${invocation.participant.id}`,
              granted: (yield* CallerGrant) !== undefined,
            })

            return { _tag: 'Accepted' as const }
          }),
      }),
      contribute(notifyResolve).impl({
        name: 'recorder',
        strength: 'default',
        run: input => Effect.as(Queue.offer(resolved, input.dedupeKey), { _tag: 'Accepted' as const }),
      }),
    ]),
  })

const setup = Effect.fn('away notice cluster')(function* () {
  const published = yield* Queue.unbounded<Notice>()
  const resolved = yield* Queue.unbounded<string | undefined>()
  const cluster = yield* startCluster({ workers: 0, awayNoticeMs: 25, plugins: [recordingCenter(published, resolved)] })
  /** A real worker in a scope of its own; closing the scope is the machine going away. */
  const start = Effect.fnUntraced(function* (id: string) {
    const scope = yield* Scope.make()
    yield* Effect.forkIn(runWorker({ ...cluster.join(id), slots: 1 }).pipe(Scope.provide(scope)), scope)
    yield* cluster.coordinator.awaitWorker(id)

    return Scope.close(scope, Exit.void)
  })

  return { ...cluster, published, resolved, start }
})

describe('a host that goes away', () => {
  it.live('sends one notice with the reason and the command, and closes it once the host is back', () =>
    live(
      Effect.gen(function* () {
        const fleet = yield* setup()
        const stop = yield* fleet.start('tower')
        yield* stop
        const notice = yield* Queue.take(fleet.published)
        const absence = (yield* fleet.kernel.invoke(fleetHosts, {})).hosts.find(host => host.id === 'tower')?.absence
        assert.strictEqual(notice.title, 'tower is offline and takes no fleet work')
        assert.strictEqual(notice.body, `${absence?.sentence} ${absence?.next} ${absence?.command}`)
        assert.strictEqual(notice.producer, 'service:fleet')
        assert.isFalse(notice.granted, 'a notice is never published as the person whose call raised it')
        const stopAgain = yield* fleet.start('tower')
        assert.strictEqual(yield* Queue.take(fleet.resolved), notice.key)
        // Another machine leaving proves the looks went on; the first absence was told once.
        yield* fleet.start('other').pipe(Effect.flatten)
        assert.strictEqual((yield* Queue.take(fleet.published)).key, 'fleet.hostAway:other')
        yield* stopAgain
        assert.strictEqual((yield* Queue.take(fleet.published)).key, notice.key, 'a second absence is news again')
      }),
    ),
  )

  it.live('says nothing about a host a person paused or drained', () =>
    live(
      Effect.gen(function* () {
        const fleet = yield* setup()
        const stopPaused = yield* fleet.start('paused')
        yield* fleet.kernel.invoke(fleetHostSet, { host: 'paused', pauseMinutes: 0 })
        yield* stopPaused
        yield* fleet.start('drained')
        yield* fleet.kernel.invoke(fleetDrain, { workerId: 'drained', confirm: true })
        yield* fleet.start('last').pipe(Effect.flatten)
        assert.strictEqual((yield* Queue.take(fleet.published)).key, 'fleet.hostAway:last', 'the two that left earlier on purpose were not told')
      }),
    ),
  )

  it.live('closes its notice when a person forgets it', () =>
    live(
      Effect.gen(function* () {
        const fleet = yield* setup()
        yield* fleet.start('sold').pipe(Effect.flatten)
        const notice = yield* Queue.take(fleet.published)
        yield* fleet.kernel.invoke(fleetHostForget, { host: 'sold', confirm: true })
        assert.strictEqual(yield* Queue.take(fleet.resolved), notice.key)
      }),
    ),
  )
})

const host = (change: Partial<FleetHost>): FleetHost => ({
  id: 'tower',
  name: '',
  connected: false,
  status: 'offline',
  firstSeenAt: 1,
  lastSeenAt: 1_000,
  platform: 'linux',
  arch: 'x64',
  cpus: 8,
  slots: 1,
  outstanding: 0,
  threads: [],
  freeDiskBytes: null,
  freeMemoryBytes: null,
  weight: 1,
  paused: false,
  pausedUntil: null,
  hours: null,
  note: '',
  takesThreads: true,
  absence: null,
  landing: [],
  usedOverSsh: null,
  ...change,
})

describe('what is news about an absence', () => {
  const look = { awayOf: () => null, watchedSince: 0, afterMs: 500, now: 2_000 }

  it('waits the whole delay, counted again from a server restart', () => {
    assert.lengthOf(HostAway.news({ ...look, hosts: [host({})] }).gone, 1)
    assert.lengthOf(HostAway.news({ ...look, hosts: [host({ lastSeenAt: 1_501 })] }).gone, 0)
    assert.lengthOf(HostAway.news({ ...look, watchedSince: 1_501, hosts: [host({})] }).gone, 0, 'its worker has had no time to rejoin yet')
  })

  it('leaves out a host that never joined', () => {
    assert.lengthOf(HostAway.news({ ...look, hosts: [host({ lastSeenAt: 0 })] }).gone, 0)
  })

  it('leaves out a host outside its allowed hours, and counts the wait from when they opened', () => {
    const allowed = { days: HostHours.days, from: '00:00', to: '08:00', timeZone: 'UTC' }
    const closed = host({ hours: { allowed, words: HostHours.words(allowed), open: false, since: null, changesAt: 9_000 } })
    assert.deepStrictEqual(HostAway.news({ ...look, hosts: [closed] }), { gone: [], settled: [] })
    const opened = (since: number) => host({ hours: { allowed, words: HostHours.words(allowed), open: true, since, changesAt: 9_000 } })
    assert.lengthOf(HostAway.news({ ...look, hosts: [opened(1_501)] }).gone, 0, 'its worker may still be starting')
    assert.lengthOf(HostAway.news({ ...look, hosts: [opened(1_400)] }).gone, 1)
  })

  it('keeps a drained host expected until it is back, also while it is paused', () => {
    const expected = { ...look, awayOf: () => 'expected' as const }
    assert.deepStrictEqual(HostAway.news({ ...expected, hosts: [host({ paused: true })] }), { gone: [], settled: [] })
    assert.deepStrictEqual(HostAway.news({ ...expected, hosts: [host({ connected: true })] }).settled, [{ id: 'tower', told: false }])
  })
})
