import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Fiber, FileSystem, Logger, Path, PubSub, Schema } from 'effect'
import { type FleetHost, fleetEnroll, fleetHostForget, fleetHosts, fleetHostSet, fleetRun } from '../src/contracts.ts'
import { HostHours } from '../src/allowed-hours.ts'
import { HostRoster } from '../src/host-roster.ts'
import { runWorker } from '../src/worker.ts'
import { fleetPlugin } from '../src/plugin.ts'
import { live, startCluster } from './cluster.ts'
import { makeTestCoordinator } from '../src/testing.ts'

/**
 * The fleet's host roster: every machine that ever joined stays listed with when it was last seen, and a person sets
 * per host what dshfiles' Hosts page and Buildkite's agent pause set — a placement weight, a pause with a timeout or
 * until resumed, and a note. Placement reads the same policy, so a paused host gets no new work on any channel.
 */

const hostOf = (hosts: { readonly hosts: ReadonlyArray<FleetHost> }, id: string): FleetHost => {
  const found = hosts.hosts.find(host => host.id === id)
  assert.isDefined(found, `${id} is not in fleet.machines`)
  return found
}

/** Secret sharing's machine picker, as that plugin declares it: the fleet adds its hosts by id, without depending on it. */
const secretsMachines = defineOperation({
  id: 'secrets.machines',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String, kind: Schema.Literals(['worker', 'peer']), online: Schema.NullOr(Schema.Boolean) }),
  ),
})
const machinePicker = definePlugin({
  id: 'secret-machines-fixture',
  version: '1.0.0',
  operations: [secretsMachines],
  setup: Effect.succeed([contribute(secretsMachines).impl({ name: 'none', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** The landing queue's read, as integration-queue declares it: the fleet reads its running rows by id, without depending on it. */
const landingQueue = defineOperation({
  id: 'landing.queue',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({ bookmark: Schema.String, state: Schema.String, lane: Schema.NullOr(Schema.Int), lander: Schema.NullOr(Schema.String) }),
    ),
  }),
})
const landingHistory = defineOperation({
  id: 'landing.history',
  kind: 'query',
  input: Schema.Struct({ limit: Schema.optionalKey(Schema.Int) }),
  output: Schema.Struct({ rows: Schema.Array(Schema.Struct({ at: Schema.String, lander: Schema.NullOr(Schema.String) })) }),
})
const landingFixture = definePlugin({
  id: 'landing-queue-fixture',
  version: '1.0.0',
  operations: [landingQueue, landingHistory],
  setup: Effect.succeed([
    contribute(landingQueue).impl({
      name: 'ledger',
      strength: 'default',
      run: () =>
        Effect.succeed({
          entries: [
            { bookmark: 'l-port-claim', state: 'running', lane: 2, lander: 'old-mac' },
            { bookmark: 'l-queued', state: 'queued', lane: null, lander: null },
            { bookmark: 'l-elsewhere', state: 'running', lane: 1, lander: 'not-in-the-fleet' },
          ],
        }),
    }),
    contribute(landingHistory).impl({
      name: 'ledger',
      strength: 'default',
      run: () =>
        Effect.succeed({
          rows: [
            { at: '2026-12-23 21:51:45', lander: 'old-mac' },
            { at: '2026-12-23 20:00:00', lander: 'old-mac' },
            { at: '2026-12-23 22:00:00', lander: null },
          ],
        }),
    }),
  ]),
})

describe('fleet host roster', () => {
  it('a pause holds until its end or until resumed, and a weight of 4 is never below 1', () => {
    const now = 1_000_000
    const paused = HostRoster.policyAt({ weight: 2, hours: null, pause: { at: now, until: now + 60_000 }, updatingUntil: null }, now + 59_999)
    assert.deepStrictEqual(paused, { weight: 2, paused: true, updating: false, leftMs: null })
    assert.deepStrictEqual(HostRoster.policyAt({ weight: 2, hours: null, pause: { at: now, until: now + 60_000 }, updatingUntil: null }, now + 60_000), {
      weight: 2,
      paused: false,
      updating: false,
      leftMs: null,
    })
    assert.deepStrictEqual(HostRoster.policyAt({ weight: 4, hours: null, pause: { at: now, until: null }, updatingUntil: null }, now + 10 ** 12), {
      weight: 4,
      paused: true,
      updating: false,
      leftMs: null,
    })
    assert.deepStrictEqual(HostRoster.policyAt({ weight: 1, hours: null, pause: null, updatingUntil: null }, now), {
      weight: 1,
      paused: false,
      updating: false,
      leftMs: null,
    })
  })

  // 20 s: two in-process workers on a real coordinator; each placement runs `true` in a real shell.
  it.live(
    'a paused host takes no new work, names the way back when asked by name, and takes work again once resumed',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 2 })
          const set = yield* cluster.kernel.invoke(fleetHostSet, { host: 'worker-1', pauseMinutes: 0, note: 'Windows; crashes under load' })
          assert.isTrue(set.paused)
          assert.isNull(set.pausedUntil)

          const auto = yield* cluster.kernel.invoke(fleetRun, { command: 'true', placement: 'remote' })
          assert.strictEqual(auto.placement.workerId, 'worker-2', 'auto placement skips a paused host even when it would win the tie')

          const named = yield* Effect.flip(cluster.kernel.invoke(fleetRun, { command: 'true', workerId: 'worker-1' }))
          assert.strictEqual(named._tag, 'PlacementFailed')
          if (named._tag !== 'PlacementFailed') return
          assert.include(named.message, 'paused')
          assert.include(named.hint, 'resume')

          const listed = hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'worker-1')
          assert.deepInclude(listed, { connected: true, status: 'paused', note: 'Windows; crashes under load' })

          yield* cluster.kernel.invoke(fleetHostSet, { host: 'worker-1', resume: true })
          const back = yield* cluster.kernel.invoke(fleetRun, { command: 'true', workerId: 'worker-1' })
          assert.strictEqual(back.placement.workerId, 'worker-1')
          assert.strictEqual(hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'worker-1').status, 'online')
        }),
      ),
    20_000,
  )

  // 20 s: two in-process workers on a real coordinator.
  it.live(
    "lists each host in secret sharing's machine picker as a worker, online while connected, by the fleet id its join credential vouches for",
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 2, plugins: [machinePicker] })
          yield* cluster.kernel.invoke(fleetHostSet, { host: 'old-mac', note: 'named before it joined' })
          const machines = yield* cluster.kernel.invoke(secretsMachines, {})
          assert.deepStrictEqual(machines, [
            { id: 'fleet:worker-1', name: 'worker-1', kind: 'worker', online: true },
            { id: 'fleet:worker-2', name: 'worker-2', kind: 'worker', online: true },
            { id: 'fleet:old-mac', name: 'old-mac', kind: 'worker', online: false },
          ])
        }),
      ),
    20_000,
  )

  // 20 s: two equal in-process workers; only the weight can decide between them.
  it.live(
    'a heavier host wins a tie the id would otherwise break',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 2 })
          const before = yield* cluster.kernel.invoke(fleetRun, { command: 'true', placement: 'remote' })
          assert.strictEqual(before.placement.workerId, 'worker-1', 'equal machines fall back to the lowest id')
          yield* cluster.kernel.invoke(fleetHostSet, { host: 'worker-2', weight: 4 })
          const after = yield* cluster.kernel.invoke(fleetRun, { command: 'true', placement: 'remote' })
          assert.strictEqual(after.placement.workerId, 'worker-2')
          assert.strictEqual(hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'worker-2').weight, 4)
        }),
      ),
    20_000,
  )

  // 20 s: one in-process worker running a real `sleep`, so its slot is held while the roster is read.
  it.live(
    'a host lists the thread whose work it holds, and a host that left stays known with when it was last seen',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const reserved = yield* PubSub.subscribe(cluster.coordinator.events)
          const running = yield* cluster.kernel
            .invoke(fleetRun, { command: 'sleep 1', placement: 'remote' })
            .pipe(
              Effect.provideService(CurrentInvocation, { participant: { id: 'local', kind: 'human' }, scope: { thread: 'thread-a' }, correlationId: 'c' }),
              Effect.forkScoped,
            )
          while ((yield* PubSub.take(reserved))._tag !== 'SlotReserved') yield* Effect.void
          assert.deepStrictEqual(hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'worker-1').threads, ['thread-a'])
          yield* Fiber.join(running)

          // A CLI call reaches the coordinator with no thread scope (`notre op run --remote` from a turn's shell): the thread it
          // names is the label; a call that carries a scope keeps the scope's.
          const fromCli = yield* cluster.kernel.invoke(fleetRun, { command: 'sleep 1', placement: 'remote', thread: 'thread-cli' }).pipe(Effect.forkScoped)
          while ((yield* PubSub.take(reserved))._tag !== 'SlotReserved') yield* Effect.void
          assert.deepStrictEqual(hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'worker-1').threads, ['thread-cli'])
          yield* Fiber.join(fromCli)
          const scoped = yield* cluster.kernel
            .invoke(fleetRun, { command: 'sleep 1', placement: 'remote', thread: 'thread-cli' })
            .pipe(
              Effect.provideService(CurrentInvocation, { participant: { id: 'local', kind: 'human' }, scope: { thread: 'thread-a' }, correlationId: 'c' }),
              Effect.forkScoped,
            )
          while ((yield* PubSub.take(reserved))._tag !== 'SlotReserved') yield* Effect.void
          assert.deepStrictEqual(hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'worker-1').threads, ['thread-a'])
          yield* Fiber.join(scoped)

          yield* cluster.coordinator.drain('worker-1', 5_000)
          const gone = hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'worker-1')
          assert.deepInclude(gone, { connected: false, status: 'offline', threads: [] })
          assert.isAbove(gone.lastSeenAt, 0)
        }),
      ),
    20_000,
  )

  // 20 s: one in-process worker on a real coordinator beside a landing queue that runs a lane on a host with no worker.
  it.live(
    'a host with no worker lists the landing lane it runs',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1, plugins: [landingFixture] })
          yield* cluster.kernel.invoke(fleetHostSet, { host: 'old-mac', note: 'lands over ssh' })
          const hosts = yield* cluster.kernel.invoke(fleetHosts, {})
          assert.deepInclude(hostOf(hosts, 'old-mac'), { connected: false, status: 'offline', landing: [{ lane: 2, bookmark: 'l-port-claim' }] })
          assert.deepStrictEqual(hostOf(hosts, 'old-mac').usedOverSsh, { at: Date.parse('2026-12-23T21:51:45'), what: 'landing' })
          assert.strictEqual(hostOf(hosts, 'worker-1').usedOverSsh, null, 'a host nothing names was not used over ssh')
          assert.deepStrictEqual(hostOf(hosts, 'worker-1').landing, [])
        }),
      ),
    20_000,
  )

  // 20 s: one in-process worker on a real coordinator, and a host whose credential it refuses until it enrolls again.
  it.live(
    'a host the coordinator refused says why until it joins again',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          yield* cluster.kernel.invoke(fleetHostSet, { host: 'old-mac', note: 'kept its credential' })
          yield* Effect.flip(Effect.scoped(runWorker({ ...cluster.join('old-mac'), token: 'revoked', slots: 1 })))

          const refused = hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'old-mac')
          assert.deepInclude(refused, { connected: false, status: 'offline' })
          assert.deepInclude(refused.absence, { cause: 'signed-out', command: 'notre fleet enroll --worker-id old-mac' })

          yield* Effect.forkScoped(Effect.scoped(runWorker({ ...cluster.join('old-mac'), slots: 1 })))
          yield* cluster.coordinator.awaitWorkers(2)
          assert.deepInclude(hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'old-mac'), { connected: true, absence: null })
        }),
      ),
    20_000,
  )

  // 20 s: one in-process worker on a real coordinator, and a host a person named before it ever joined.
  it.live(
    'a host takes a name people read, and forgetting it previews first, refuses a connected host and drops the record once confirmed',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          yield* cluster.kernel.invoke(fleetHostSet, { host: 'wsl-box', note: 'Windows', weight: 4 })
          const named = yield* cluster.kernel.invoke(fleetHostSet, { host: 'wsl-box', name: 'WSL Windows box' })
          assert.deepInclude(named, { id: 'wsl-box', name: 'WSL Windows box', note: 'Windows', weight: 4 })
          assert.isTrue(named.takesThreads, 'a host is for threads until a person says otherwise')
          yield* cluster.kernel.invoke(fleetHostSet, { host: 'wsl-box', takesThreads: false })
          assert.isFalse((yield* cluster.kernel.invoke(fleetHostSet, { host: 'wsl-box', note: 'Windows' })).takesThreads, 'another change keeps the mark')
          assert.strictEqual(hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'worker-1').name, '', 'an unnamed host reads as its id')

          const preview = yield* cluster.kernel.invoke(fleetHostForget, { host: 'wsl-box' })
          assert.isFalse(preview.forgotten)
          assert.include(preview.summary, 'WSL Windows box')
          assert.include(preview.summary, 'a new token from notre fleet enroll')
          hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'wsl-box')

          const connected = yield* Effect.flip(cluster.kernel.invoke(fleetHostForget, { host: 'worker-1', confirm: true }))
          assert.strictEqual(connected._tag, 'FleetFailure')
          assert.include(connected.hint, 'notre fleet drain worker-1 --confirm')
          hostOf(yield* cluster.kernel.invoke(fleetHosts, {}), 'worker-1')

          const done = yield* cluster.kernel.invoke(fleetHostForget, { host: 'wsl-box', confirm: true })
          assert.isTrue(done.forgotten)
          assert.deepStrictEqual(
            (yield* cluster.kernel.invoke(fleetHosts, {})).hosts.map(host => host.id),
            ['worker-1'],
          )
          const unknown = yield* Effect.flip(cluster.kernel.invoke(fleetHostForget, { host: 'wsl-box' }))
          assert.strictEqual(unknown._tag, 'FleetFailure')
          assert.include(unknown.hint, 'notre fleet machines')
        }),
      ),
    20_000,
  )

  // 10 s: a real coordinator writing its rejoin file; nothing joins.
  it.live(
    'forgetting a host revokes the join tokens bound to it, so it can only come back with a fresh enrollment',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const rejoinFile = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-forget-' }), 'fleet', 'rejoin-tokens.json')
          const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000, rejoinFile })
          const kernel = yield* makeKernel([fleetPlugin({ coordinator })])
          yield* kernel.invoke(fleetEnroll, { workerId: 'old-mac' })
          yield* kernel.invoke(fleetEnroll, { workerId: 'studio' })
          yield* kernel.invoke(fleetHostSet, { host: 'old-mac', note: 'retired' })
          assert.include(yield* fs.readFileString(rejoinFile), '"workerId":"old-mac"')

          const preview = yield* kernel.invoke(fleetHostForget, { host: 'old-mac' })
          assert.strictEqual(preview.tokens, 1)
          assert.include(yield* fs.readFileString(rejoinFile), '"workerId":"old-mac"', 'a preview revokes nothing')

          yield* kernel.invoke(fleetHostForget, { host: 'old-mac', confirm: true })
          const kept = yield* fs.readFileString(rejoinFile)
          assert.notInclude(kept, '"workerId":"old-mac"')
          assert.include(kept, '"workerId":"studio"', 'another host keeps its token')
        }),
      ),
    10_000,
  )

  // 10 s: file I/O only.
  it.live(
    'the roster outlives its process when it has a file',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const file = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-hosts-' }), 'fleet', 'hosts.json')
          const first = yield* HostRoster.make({ file })
          yield* first.set(
            'wsl-box',
            {
              name: undefined,
              weight: 1,
              note: 'at most one suite; never lands',
              pauseMinutes: undefined,
              resume: undefined,
              hours: undefined,
              takesThreads: undefined,
            },
            5,
          )
          const second = yield* HostRoster.make({ file })
          const spare = (yield* second.list).find(host => host.id === 'wsl-box')
          assert.deepInclude(spare, { id: 'wsl-box', note: 'at most one suite; never lands', weight: 1 })
        }),
      ),
    10_000,
  )

  it.live(
    'a refusal survives a restart of the server, a refused stranger is not listed, and a join ends the refusal',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const file = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-hosts-' }), 'fleet', 'hosts.json')
          const sighting = { id: 'linux-tower', platform: 'linux', arch: 'x64', cpus: 8, slots: 2 }
          const first = yield* HostRoster.make({ file })
          yield* first.seen(sighting, 10)
          yield* first.refused('linux-tower', 'worker-outdated')
          yield* first.refused('stranger', 'signed-out')

          const second = yield* HostRoster.make({ file })
          assert.deepStrictEqual(
            (yield* second.list).map(host => [host.id, host.refused]),
            [['linux-tower', { cause: 'worker-outdated' }]],
          )
          yield* second.seen(sighting, 20)
          const third = yield* HostRoster.make({ file })
          assert.deepStrictEqual(
            (yield* third.list).map(host => host.refused),
            [null],
          )
        }),
      ),
    10_000,
  )

  it.live(
    'hosts seen at the same moment all reach the file without a failed write',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const file = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-hosts-' }), 'fleet', 'hosts.json')
          const warnings: Array<string> = []
          const roster = yield* HostRoster.make({ file })
          const ids = Array.from({ length: 16 }, (_, index) => `host-${index}`)
          yield* Effect.forEach(ids, id => roster.seen({ id, platform: 'linux', arch: 'x64', cpus: 8, slots: 2 }, 10), { concurrency: 'unbounded' }).pipe(
            Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make(options => warnings.push(String(options.message)))])),
          )

          assert.deepEqual(warnings, [])
          const reloaded = yield* HostRoster.make({ file })
          assert.sameMembers(
            (yield* reloaded.list).map(host => host.id),
            ids,
          )
          assert.deepEqual(yield* fs.readDirectory(path.dirname(file)), ['hosts.json'])
        }),
      ),
    10_000,
  )

  // 10 s: file I/O only; two rosters on one file, as two server processes on the same home hold them.
  it.live(
    "two rosters on one file keep each other's pause and note: a write merges the change into what is on disk",
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const file = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-hosts-' }), 'fleet', 'hosts.json')
          const none = {
            name: undefined,
            weight: undefined,
            note: undefined,
            pauseMinutes: undefined,
            resume: undefined,
            hours: undefined,
            takesThreads: undefined,
          }
          const first = yield* HostRoster.make({ file })
          const second = yield* HostRoster.make({ file })
          yield* first.set('host-a', { ...none, pauseMinutes: 0 }, 5)
          yield* second.set('host-b', { ...none, note: 'at most one suite' }, 6)

          const reopened = yield* HostRoster.make({ file })
          const records = yield* reopened.list
          assert.deepInclude(
            records.find(host => host.id === 'host-a'),
            { pause: { at: 5, until: null } },
            'the first write survives the second',
          )
          assert.deepInclude(
            records.find(host => host.id === 'host-b'),
            { note: 'at most one suite' },
          )
        }),
      ),
    10_000,
  )

  // 10 s: file I/O only; the second roster is opened before the first one pauses a host.
  it.live(
    "a write shows the other roster's pause in the list and in placement once it has written",
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const file = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-hosts-' }), 'fleet', 'hosts.json')
          const none = {
            name: undefined,
            weight: undefined,
            note: undefined,
            pauseMinutes: undefined,
            resume: undefined,
            hours: undefined,
            takesThreads: undefined,
          }
          const first = yield* HostRoster.make({ file })
          const second = yield* HostRoster.make({ file })
          yield* first.set('host-a', { ...none, pauseMinutes: 0 }, 5)
          yield* second.set('host-b', { ...none, note: 'at most one suite' }, 6)

          const listed = yield* second.list
          assert.deepInclude(
            listed.find(host => host.id === 'host-a'),
            { pause: { at: 5, until: null } },
          )
          assert.isTrue(second.policy('host-a', 7).paused)
        }),
      ),
    10_000,
  )
})

describe('the hosts a roster file holds back', () => {
  const now = 1_800_000_000_000
  const change = { name: undefined, weight: undefined, note: undefined, pauseMinutes: undefined, resume: undefined, hours: undefined, takesThreads: undefined }

  it.live('names the hosts still paused, with their end, and each host with hours, and drops a pause that ran out', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const file = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'fleet-roster-paused-' }), 'fleet', 'hosts.json')
        const roster = yield* HostRoster.make({ file })
        yield* roster.set('eve-fixe', { ...change, pauseMinutes: 0 }, now)
        yield* roster.set('cascade', { ...change, pauseMinutes: 30 }, now)
        yield* roster.set('m1-prime', { ...change, pauseMinutes: 5 }, now - 10 * 60_000)
        yield* roster.set('spare-mac', { ...change, hours: { days: HostHours.days, from: '00:00', to: '08:00', timeZone: 'UTC' } }, now)

        assert.deepEqual(
          HostRoster.heldIn({ text: yield* fs.readFileString(file), now }).map(host => ({ id: host.id, why: host.why })),
          [
            { id: 'eve-fixe', why: { _tag: 'paused', until: null } },
            { id: 'cascade', why: { _tag: 'paused', until: now + 30 * 60_000 } },
            { id: 'spare-mac', why: { _tag: 'hours', words: 'Allowed 00:00–08:00' } },
          ],
        )
      }),
    ),
  )

  it('reads an unreadable roster as nothing held back', () => {
    assert.deepEqual(HostRoster.heldIn({ text: 'not json', now }), [])
  })
})
