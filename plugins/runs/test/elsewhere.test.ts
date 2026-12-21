import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { InvalidInput, OperationDenied } from '@notrecode/kernel/errors'
import { CallerGrant } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect, Fiber, Layer, Ref, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { type ElsewhereProbeJob, elsewherePlaces, elsewhereProbed, runsElsewhere } from '../src/contracts.ts'
import { scheduleElsewhereProbes, shareProbeJob } from '../src/elsewhere-probe.ts'
import { runsPlugin } from '../src/index.ts'

/** A fresh SQLite file per test, from a temp directory the scope removes: the runs plugin journals through it. */
const database = temporaryDatabase('runs.sqlite')

/** What `config.get` answers for `paired-servers.servers`: two paired servers, one of them with a token reference. */
const serversAnswer = {
  settings: [
    {
      key: 'paired-servers.servers',
      plugin: 'paired-servers',
      // The address and the token are here, which is exactly why `runs.elsewhere` keeps only the name.
      value: [
        { name: 'linux', url: 'https://linux.example:3000', token: 'secret:VPS' },
        { name: 'studio', url: 'https://studio.example:3000' },
      ],
      source: 'installation',
    },
  ],
}

/** What `fleet.workers` answers: one connected worker with work outstanding. */
const workersAnswer = [{ id: 'builder', cpus: 8, slots: 4, tools: ['node'], platform: 'linux', cachedBlobs: 0, labels: [], outstanding: 2, draining: false }]

/** The owner-keyed resources the cache holds: two shared threads, and one row a team feed listed. */
const activeShare = 'notre://z6drunning/thread/active'
const idleShare = 'notre://z6drdle/thread/idle'
const feedShare = 'notre://z6dteam/thread/feed'
const refusedShare = 'notre://z6drefused/thread/refused'
const unreachableShare = 'notre://z6dunreachable/thread/unreachable'
const hungShare = 'notre://z6dhung/thread/hung'
/** Two granted threads whose peer lists a run state this check never asked for: a settled one, and one no lifecycle has. */
const settledShare = 'notre://z6dsettled/thread/settled'
const futureShare = 'notre://z6dfuture/thread/future'

/**
 * What `federation.remoteThreads.cached` answers here: the rows this installation already holds. Two are shared with
 * the caller (no team), one came from the `design` team's feed, and one is the thread nobody shared — which must never
 * reach the report.
 */
const cacheRows = [
  { resource: activeShare, owner: 'did:key:z6drunning', title: 'the active one', fetchedAt: 1_000, run: { id: 'run-1', status: 'running' }, team: null },
  { resource: idleShare, owner: 'did:key:z6drdle', title: 'the quiet one', fetchedAt: 2_000, run: null, team: null },
  { resource: feedShare, owner: 'did:key:z6dteam', title: 'the feed one', fetchedAt: 3_000, run: { id: 'run-9', status: 'queued' }, team: 'design' },
  { resource: refusedShare, owner: 'did:key:z6drefused', title: 'the refused one', fetchedAt: 4_000, run: { id: 'run-4', status: 'idle' }, team: null },
  { resource: unreachableShare, owner: 'did:key:z6dunreachable', title: 'the unreachable one', fetchedAt: 5_000, run: null, team: null },
  { resource: hungShare, owner: 'did:key:z6dhung', title: 'the hung one', fetchedAt: 6_000, run: null, team: null },
]

/**
 * The threads a check may dial (D16's signed targets): the five shared rows, two of them behind one signed host DID so a
 * scan's host window and serialization are what this fixture exercises, plus one granted thread the cache never listed.
 */
const probeHost = 'did:key:z6dhost'
const targets = [
  ...cacheRows.filter(row => row.team === null).map(row => (row.resource === activeShare || row.resource === hungShare ? { ...row, host: probeHost } : row)),
  {
    resource: 'notre://z6duncached/thread/uncached',
    owner: 'did:key:z6duncached',
    title: 'never cached',
    fetchedAt: 7_000,
    run: { id: 'run-7', status: 'running' },
    team: null,
    host: 'did:key:z6dotherhost',
  },
  // Two answers the composed query rules out: a state it did not ask for, and one no run lifecycle has. Neither is a
  // verdict about that thread, so neither may read as running or idle.
  { resource: settledShare, owner: 'did:key:z6dsettled', title: 'the settled one', fetchedAt: 8_000, run: null, team: null, host: 'did:key:z6dotherhost' },
  { resource: futureShare, owner: 'did:key:z6dfuture', title: 'the future one', fetchedAt: 9_000, run: null, team: null, host: 'did:key:z6dotherhost' },
]

const configGet = defineOperation({
  id: 'config.get',
  kind: 'query',
  description: 'The `paired-servers.servers` setting, as the config plugin answers a read of it.',
  input: Schema.Struct({ key: Schema.optionalKey(Schema.String) }),
  output: Schema.Unknown,
})

const fleetWorkers = defineOperation({
  id: 'fleet.workers',
  kind: 'query',
  description: 'The connected workers a coordinator holds, as `fleet.workers` answers.',
  input: Schema.Struct({}),
  output: Schema.Unknown,
})

const harnessPeers = defineOperation({
  id: 'harness.peers',
  kind: 'query',
  description: 'The machines this installation may coordinate. Admin only, so a plain caller is refused.',
  input: Schema.Struct({}),
  output: Schema.Unknown,
})

const remoteThreadsCached = defineOperation({
  id: 'federation.remoteThreads.cached',
  kind: 'query',
  description: 'The threads this installation already holds, as the federation cache answers them.',
  input: Schema.Struct({ team: Schema.optionalKey(Schema.String), probeTargets: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Unknown,
})

const peersCall = defineOperation({
  id: 'peers.call',
  kind: 'mutation',
  description: 'Calls a peer operation on the installation hosting `resource`.',
  input: Schema.Struct({ resource: Schema.String, operation: Schema.String, input: Schema.Json }),
  output: Schema.Unknown,
})

/** The uncached target's resource, and the two resources the schedule test gives a host window to. */
const uncachedShare = 'notre://z6duncached/thread/uncached'
const slowShare = 'notre://z6dslow/thread/slow'
const fastShare = 'notre://z6dfast/thread/fast'

/** One `peers.call` a probe made, as the fixture saw it. */
interface PeerCall {
  readonly resource: string
  readonly operation: string
  readonly input: unknown
}

/**
 * How the fixture peer answers one resource: an active run, none, a refusal, an unreachable host, or an answer that
 * never comes (the deadline case).
 */
const answerOf = (resource: string): Effect.Effect<unknown, OperationDenied | InvalidInput> => {
  switch (resource) {
    case activeShare:
      return Effect.succeed([{ runId: 'run-1', kind: 'fixture', threadId: resource, state: 'running' }])
    case idleShare:
      return Effect.succeed([])
    case refusedShare:
      return Effect.fail(new OperationDenied({ operationId: 'peers.thread.read', by: 'peer', reason: 'the grant was revoked' }))
    case unreachableShare:
      // A host that did not answer is a failed call, never a refusal: the two must not read the same on a status screen.
      return Effect.fail(new InvalidInput({ operationId: 'peers.thread.read', by: 'transport', message: 'the host did not answer' }))
    case hungShare:
      // A peer that never answers: the schedule's own window is what must cut the wait short.
      return Effect.never
    case uncachedShare:
      return Effect.succeed([{ runId: 'run-7', kind: 'fixture', threadId: resource, state: 'running' }])
    case settledShare:
      // A settled state the check never asked for: `runs.list` was given the outstanding ones only.
      return Effect.succeed([{ runId: 'run-2', kind: 'fixture', threadId: resource, state: 'completed' }])
    case futureShare:
      // A state this installation's own lifecycle does not have: a peer newer than this decoder.
      return Effect.succeed([{ runId: 'run-3', kind: 'fixture', threadId: resource, state: 'future-state' }])
    case slowShare:
      // A share on a host whose window runs out before it answers.
      // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- TestClock-driven: the host window cuts this before it answers
      return Effect.andThen(Effect.sleep('10 seconds'), Effect.succeed([]))
    case fastShare:
      return Effect.succeed([])
    default:
      return Effect.succeed([])
  }
}

/**
 * The plugins a real home loads beside `runs`: config answers the servers setting, the fleet lists its workers,
 * `harness.peers` admits only the owner installation, the federation cache holds the rows, and `peers.call` answers as
 * the peers the probe dials would. Its setup requires an `HttpClient`, so the kernel this test builds has one: nothing
 * in a local read may use it.
 */
const peerPlugins = (
  reports: { readonly calls: Ref.Ref<ReadonlyArray<PeerCall>>; readonly cache: Ref.Ref<number> },
  options: { readonly targets?: ReadonlyArray<Schema.Json> } = {},
) =>
  definePlugin({
    id: 'peer-fixture',
    version: '1.0.0',
    operations: [configGet, fleetWorkers, harnessPeers, remoteThreadsCached, peersCall],
    setup: Effect.map(Effect.service(HttpClient.HttpClient), () => [
      contribute(configGet).impl({ name: 'servers', run: () => Effect.succeed(serversAnswer) }),
      contribute(fleetWorkers).impl({ name: 'workers', run: () => Effect.succeed(workersAnswer) }),
      // An admin-only read: the guard refuses a caller that is not the owner installation, which reads as `null` here.
      contribute(harnessPeers).admit({
        name: 'admin',
        guard: () => Effect.succeed(Verdict.deny('harness.peers is @admin: this caller is not the owner installation')),
      }),
      contribute(harnessPeers).impl({ name: 'enrolled', run: () => Effect.succeed([]) }),
      // One read of the cache, counted: a gated caller must not even look at it.
      contribute(remoteThreadsCached).impl({
        name: 'cache',
        run: input =>
          Effect.andThen(
            Ref.update(reports.cache, seen => seen + 1),
            // The same tables answer either question: what is held, or what a check may dial (D16's signed targets).
            Effect.succeed(input.probeTargets === true ? (options.targets ?? targets) : cacheRows),
          ),
      }),
      contribute(peersCall).impl({
        name: 'peer',
        run: input =>
          Effect.andThen(
            Ref.update(reports.calls, seen => [...seen, { resource: input.resource, operation: input.operation, input: input.input }]),
            answerOf(input.resource),
          ),
      }),
    ]),
  })

/**
 * The kernel's `HttpClient`, recording every request and failing it: a read of what runs elsewhere is local data, so
 * a test that reaches the network fails rather than answering from it, and the record proves nothing was asked.
 */
const withRecordingClient = <A, E, R>(use: (requests: Ref.Ref<ReadonlyArray<string>>) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const requests = yield* Ref.make<ReadonlyArray<string>>([])
    const client = HttpClient.make(request =>
      Ref.update(requests, seen => [...seen, request.url]).pipe(Effect.map(() => HttpClientResponse.fromWeb(request, new Response('{}')))),
    )
    return yield* Effect.provideService(use(requests), HttpClient.HttpClient, client)
  })

/** A client that dies on any request: a local read must never reach one, and these tests drive the checks themselves. */
const withOfflineClient = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(
    effect,
    HttpClient.HttpClient,
    HttpClient.make(request => Effect.die(new Error(`a local read dialed ${request.url}`))),
  )

describe('runs.elsewhere', () => {
  it.effect('a cached row whose run is paused is outstanding: its place reads running, not idle', () =>
    Effect.sync(() => {
      const report = {
        servers: [],
        machines: [],
        workers: [],
        shared: [{ owner: 'did:key:z6dpaused', threadId: 'th-paused', title: 'the paused one', state: 'paused' as const, updatedAt: 1 }],
        team: [],
        runs: null,
        unreachable: [],
      }
      // A paused run is work waiting for a person: the same reading the live probe takes, so a cached row cannot say
      // `idle` about a machine that holds unfinished work.
      assert.deepStrictEqual(
        elsewherePlaces(report).map(place => [place.id, place.state, place.runs]),
        [['shared:did:key:z6dpaused:th-paused', 'running', 1]],
      )
    }),
  )

  it.effect(
    'with nothing beside the runs plugin served, every place is null and the read still answers',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([runsPlugin({ timerPollInterval: '1 day' })])
        const report = yield* kernel.invoke(runsElsewhere, {})
        // A plugin this home does not load costs one failed lookup, not a failed command: each field says `null`.
        assert.deepStrictEqual(report, {
          servers: null,
          machines: null,
          workers: null,
          shared: null,
          team: null,
          runs: null,
          unreachable: [],
        })
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    15_000,
  )

  it.effect(
    'each place is read from the operation that serves it, a refused read is null, and nothing is fetched',
    () =>
      withRecordingClient(requests =>
        Effect.gen(function* () {
          const calls = yield* Ref.make<ReadonlyArray<PeerCall>>([])
          const cache = yield* Ref.make(0)
          const kernel = yield* makeKernel([runsPlugin({ timerPollInterval: '1 day' }), peerPlugins({ calls, cache })])
          const report = yield* kernel.invoke(runsElsewhere, {})

          // Names only: the address and the token reference a paired server carries stay in the config store.
          assert.deepStrictEqual(report.servers, [{ name: 'linux' }, { name: 'studio' }])
          // The fleet's own table: what it holds, how much of it is busy, and whether it is being released.
          assert.deepStrictEqual(report.workers, [{ id: 'builder', slots: 4, outstanding: 2, draining: false }])
          // Admin only, so this caller is refused and the field says so with `null` instead of an empty list.
          assert.isNull(report.machines)
          // What it already holds: five held shares and one row a team feed listed, read from the cache alone.
          assert.lengthOf(report.shared ?? [], 5)
          assert.lengthOf(report.team ?? [], 1)
          // Nothing was probed: `runs` is "not checked", not "nothing there", and no place is recorded as checked.
          assert.isNull(report.runs)
          assert.isUndefined(report.probes)
          assert.deepStrictEqual(report.unreachable, [])
          assert.deepStrictEqual(yield* Ref.get(requests), [])
          assert.deepStrictEqual(yield* Ref.get(calls), [], 'a local read dials no peer')

          // The rows both clients draw come from this very answer: a server nothing probed is `unknown`, never idle, and a
          // worker with outstanding requests is running.
          assert.isFalse(elsewhereProbed(report))
          assert.deepStrictEqual(
            elsewherePlaces(report).map(place => [place.id, place.state, place.runs]),
            [
              ['server:linux', 'unknown', 0],
              ['server:studio', 'unknown', 0],
              ['worker:builder', 'running', 2],
              [`shared:did:key:z6drunning:${activeShare}`, 'running', 1],
              [`shared:did:key:z6drdle:${idleShare}`, 'unknown', 0],
              [`shared:did:key:z6drefused:${refusedShare}`, 'unknown', 0],
              [`shared:did:key:z6dunreachable:${unreachableShare}`, 'unknown', 0],
              [`shared:did:key:z6dhung:${hungShare}`, 'unknown', 0],
              [`team:did:key:z6dteam:${feedShare}`, 'running', 1],
            ],
          )
        }),
      ).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    15_000,
  )

  it.effect(
    'the cache answers shared and team apart, with no network call, and a thread nobody shared never appears',
    () =>
      withRecordingClient(requests =>
        Effect.gen(function* () {
          const calls = yield* Ref.make<ReadonlyArray<PeerCall>>([])
          const cache = yield* Ref.make(0)
          const kernel = yield* makeKernel([runsPlugin({ timerPollInterval: '1 day' }), peerPlugins({ calls, cache })])
          const report = yield* kernel.invoke(runsElsewhere, {})

          // A held share answers under `shared` with the run its owner last reported; a feed row answers under `team`.
          assert.deepStrictEqual(report.shared, [
            { owner: 'did:key:z6drunning', threadId: activeShare, title: 'the active one', state: 'running', updatedAt: 1_000 },
            { owner: 'did:key:z6drdle', threadId: idleShare, title: 'the quiet one', state: null, updatedAt: 2_000 },
            { owner: 'did:key:z6drefused', threadId: refusedShare, title: 'the refused one', state: null, updatedAt: 4_000 },
            { owner: 'did:key:z6dunreachable', threadId: unreachableShare, title: 'the unreachable one', state: null, updatedAt: 5_000 },
            { owner: 'did:key:z6dhung', threadId: hungShare, title: 'the hung one', state: null, updatedAt: 6_000 },
          ])
          assert.deepStrictEqual(report.team, [{ owner: 'did:key:z6dteam', threadId: feedShare, title: 'the feed one', state: 'queued', updatedAt: 3_000 }])
          assert.isNull(report.runs, 'the cache answers what it holds; it never claims what runs there')
          assert.strictEqual(yield* Ref.get(cache), 1, 'one read of the cache')
          assert.deepStrictEqual(yield* Ref.get(requests), [], 'no socket was opened')
          assert.deepStrictEqual(yield* Ref.get(calls), [], 'and no peer was dialled')

          // A cached share is a place with its own state, drawn from the cache alone: running, or unknown, never idle.
          const places = elsewherePlaces(report).filter(place => place.kind === 'thread' || place.kind === 'team')
          assert.deepStrictEqual(
            places.map(place => [place.id, place.state]),
            [
              [`shared:did:key:z6drunning:${activeShare}`, 'running'],
              [`shared:did:key:z6drdle:${idleShare}`, 'unknown'],
              [`shared:did:key:z6drefused:${refusedShare}`, 'unknown'],
              [`shared:did:key:z6dunreachable:${unreachableShare}`, 'unknown'],
              [`shared:did:key:z6dhung:${hungShare}`, 'unknown'],
              [`team:did:key:z6dteam:${feedShare}`, 'running'],
            ],
          )
        }),
      ).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    15_000,
  )

  it.effect(
    'a caller that is not the owner installation reads no inventory and borrows no stored key',
    () =>
      withRecordingClient(requests =>
        Effect.gen(function* () {
          const calls = yield* Ref.make<ReadonlyArray<PeerCall>>([])
          const cache = yield* Ref.make(0)
          const kernel = yield* makeKernel([runsPlugin({ timerPollInterval: '1 day' }), peerPlugins({ calls, cache })])
          // A paired device: it reached this kernel through a transport, so it carries a grant and is not the owner.
          const report = yield* kernel
            .invoke(runsElsewhere, { probe: true })
            .pipe(Effect.provideService(CallerGrant, new Set(['runs.elsewhere', 'harness.peers', 'peers.call'])))

          // The owner's own inventory (`harness.peers`) is not read for a restricted caller, and asking for a check does
          // not make this installation sign as the owner's participant or spend its paired-server token.
          assert.isNull(report.machines)
          assert.isNull(report.runs, 'a restricted caller gets no check')
          assert.isUndefined(report.probes)
          assert.deepStrictEqual(yield* Ref.get(calls), [], 'and no stored key signed a peer call')
          assert.deepStrictEqual(yield* Ref.get(requests), [])
          // What this caller holds under its own grant stays readable: the cache is scoped to the participant, not the owner.
          assert.strictEqual(yield* Ref.get(cache), 1, 'the cache is the caller’s own')
          assert.lengthOf(report.shared ?? [], 5)
          // The names this installation pairs stay readable: they are what the caller's own exposure covers.
          assert.deepStrictEqual(report.servers, [{ name: 'linux' }, { name: 'studio' }])
        }),
      ).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    15_000,
  )

  // Live clock: a host's window is time, and a peer that answers too late must be cut short by it, not by a rule.
  it.live(
    'a check dials each signed target once with a fixed runs.list, and hosts share one window',
    () =>
      withRecordingClient(requests =>
        Effect.gen(function* () {
          const calls = yield* Ref.make<ReadonlyArray<PeerCall>>([])
          const cache = yield* Ref.make(0)
          const kernel = yield* makeKernel([
            runsPlugin({ timerPollInterval: '1 day', elsewhereProbe: { hostWindow: '300 millis', scan: '2 seconds' } }),
            peerPlugins({ calls, cache }),
          ])
          const report = yield* kernel.invoke(runsElsewhere, { probe: true })

          assert.isTrue(elsewhereProbed(report), 'a check is not a local read')
          // One call per signed target, each to the peer read with a fixed `runs.list`: no thread id, no state filter the
          // caller chose, and never this installation's own `runs.list` (whose around contribution redirects). The two
          // shares behind one host DID are two calls, never one combined grant.
          const seen = yield* Ref.get(calls)
          // Hosts run at once, so the calls arrive in any order: the set is what is fixed.
          const ordered = (rows: ReadonlyArray<readonly [string, string, unknown]>) => rows.toSorted((left, right) => left[0].localeCompare(right[0]))
          assert.deepStrictEqual(
            ordered(seen.map(call => [call.resource, call.operation, call.input] as const)),
            ordered(
              [activeShare, idleShare, refusedShare, unreachableShare, hungShare, uncachedShare, settledShare, futureShare].map(
                resource =>
                  [
                    resource,
                    'peers.thread.read',
                    { thread: resource, operation: 'runs.list', input: { states: ['queued', 'running', 'waitingApproval', 'waiting', 'paused'], limit: 1 } },
                  ] as const,
              ),
            ),
          )
          assert.deepStrictEqual(yield* Ref.get(requests), [], 'the peer transport is the federation one, not a bare fetch')

          // Every checked target reports what it found. A refusal and a host that did not answer are not idle, an answer
          // the host's own window cut short is pending, and the target the cache never listed is a row all the same.
          assert.deepStrictEqual(report.probes, {
            [`shared:did:key:z6drunning:${activeShare}`]: { state: 'running' },
            [`shared:did:key:z6drdle:${idleShare}`]: { state: 'idle' },
            [`shared:did:key:z6drefused:${refusedShare}`]: {
              state: 'refused',
              hint: 'the peer refused this installation’s grant on this thread: `notre sharing list` names what it still holds',
            },
            [`shared:did:key:z6dunreachable:${unreachableShare}`]: {
              state: 'unreachable',
              hint: 'the peer did not answer: check it is running `notre serve` and reachable from here',
            },
            [`shared:did:key:z6dhung:${hungShare}`]: {
              state: 'pending',
              hint: 'the check stopped before this place answered: run Check now again',
            },
            [`shared:did:key:z6duncached:${uncachedShare}`]: { state: 'running' },
            // A state the composed query rules out is not a verdict: an answer this check did not ask for reads `unknown`
            // with what to do about it, never `running` (a state nothing asked about) and never `idle`.
            [`shared:did:key:z6dsettled:${settledShare}`]: {
              state: 'unknown',
              hint: 'the peer listed a run state this check did not ask for: update it, then run Check now again',
            },
            [`shared:did:key:z6dfuture:${futureShare}`]: {
              state: 'unknown',
              hint: 'the peer listed a run state this check did not ask for: update it, then run Check now again',
            },
          })
          // The rows a check found running are the `runs` list, probe-only targets included; the cache rows stay under
          // `shared`, and a thread both lists appears once as a place.
          assert.deepStrictEqual(report.runs, [
            { owner: 'did:key:z6drunning', threadId: activeShare, title: 'the active one', state: 'running', updatedAt: 1_000 },
            { owner: 'did:key:z6duncached', threadId: uncachedShare, title: 'never cached', state: 'running', updatedAt: 7_000 },
          ])
          assert.deepStrictEqual(
            elsewherePlaces(report)
              .filter(place => place.kind === 'thread')
              .map(place => [place.id, place.state]),
            [
              [`shared:did:key:z6drunning:${activeShare}`, 'running'],
              [`shared:did:key:z6drdle:${idleShare}`, 'idle'],
              [`shared:did:key:z6drefused:${refusedShare}`, 'unreachable'],
              [`shared:did:key:z6dunreachable:${unreachableShare}`, 'unreachable'],
              [`shared:did:key:z6dhung:${hungShare}`, 'unknown'],
              [`run:did:key:z6duncached:${uncachedShare}`, 'running'],
            ],
          )
        }),
      ).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    20_000,
  )
})

/**
 * One job whose check records that it started, when, and how many ran at once: the four-at-once cap and the one-job-per-
 * host serialization are claims about this record, not about a duration a clock measured.
 */
const trackedJob = (
  state: { readonly inflight: Ref.Ref<number>; readonly max: Ref.Ref<number>; readonly starts: Ref.Ref<ReadonlyArray<string>> },
  name: string,
  group: string,
  delay: Parameters<typeof Effect.sleep>[0],
): ElsewhereProbeJob => ({
  rowId: `server:${name}`,
  group,
  check: Effect.gen(function* () {
    yield* Ref.update(state.starts, rows => [...rows, name])
    const running = yield* Ref.modify(state.inflight, seen => [seen + 1, seen + 1] as const)
    yield* Ref.update(state.max, highest => Math.max(highest, running))
    // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- TestClock-driven: the schedule's window is what ends it
    yield* Effect.sleep(delay)

    return { state: 'idle' as const }
  }).pipe(Effect.ensuring(Ref.update(state.inflight, seen => seen - 1))),
})

describe('one bounded host schedule', () => {
  it.effect('asks four hosts at once, serializes one host, and keeps the fast answers while the rest is pending', () =>
    withOfflineClient(
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<PeerCall>>([])
        const cache = yield* Ref.make(0)
        const kernel = yield* makeKernel([peerPlugins({ calls, cache })])
        const inflight = yield* Ref.make(0)
        const max = yield* Ref.make(0)
        const starts = yield* Ref.make<ReadonlyArray<string>>([])
        const state = { inflight, max, starts }
        // Two shares behind one signed host DID, then six runtime jobs in six host groups: seven groups, four at once.
        const shareRows = [
          { resource: fastShare, owner: 'did:key:z6dfast', title: 'fast', fetchedAt: 1, run: null, team: null, host: 'did:key:z6dhost' },
          { resource: slowShare, owner: 'did:key:z6dslow', title: 'slow', fetchedAt: 2, run: null, team: null, host: 'did:key:z6dhost' },
        ]
        // The runtime jobs lead so the four-at-once cap is visible on tracked checks; the share host runs after them.
        const jobs = [
          ...['g1', 'g2', 'g3', 'g4', 'g5'].map(name => trackedJob(state, name, `http://${name}`, '1 second')),
          trackedJob(state, 'g6', 'http://g6', '10 seconds'),
          ...shareRows.map(shareProbeJob),
        ]
        const startedAt = 0
        const fiber = yield* Effect.forkChild(
          scheduleElsewhereProbes({ jobs, startedAt, budgets: { hosts: 4, hostWindow: '2 seconds', scan: '5 seconds' } }).pipe(
            Effect.provideService(Kernel, kernel),
          ),
        )
        yield* Effect.yieldNow
        yield* TestClock.adjust('1 second')
        yield* TestClock.adjust('1 second')
        yield* TestClock.adjust('5 seconds')
        const probes = yield* Fiber.join(fiber)

        // Four host groups at once, never five: the cap is about hosts, not about jobs.
        assert.strictEqual(yield* Ref.get(max), 4)
        // One host's two jobs run one at a time: the fast share answered, the slow one was cut by the same window.
        assert.deepStrictEqual(probes[`shared:did:key:z6dfast:${fastShare}`], { state: 'idle' })
        assert.deepStrictEqual(probes[`shared:did:key:z6dslow:${slowShare}`], {
          state: 'pending',
          hint: 'the check stopped before this place answered: run Check now again',
        })
        const order = (yield* Ref.get(calls)).map(call => call.resource)
        assert.isBelow(order.indexOf(fastShare), order.indexOf(slowShare), 'two jobs of one host never overlap')
        // Whatever answered keeps its answer; every unfinished row says pending at the cutoff.
        assert.deepStrictEqual(
          ['g1', 'g2', 'g3', 'g4', 'g5'].map(name => probes[`server:${name}`]?.state),
          ['idle', 'idle', 'idle', 'idle', 'idle'],
        )
        assert.strictEqual(probes['server:g6']?.state, 'pending')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('stops the whole scan at its cutoff and keeps what already answered', () =>
    withOfflineClient(
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<PeerCall>>([])
        const cache = yield* Ref.make(0)
        const kernel = yield* makeKernel([peerPlugins({ calls, cache })])
        const inflight = yield* Ref.make(0)
        const max = yield* Ref.make(0)
        const starts = yield* Ref.make<ReadonlyArray<string>>([])
        const state = { inflight, max, starts }
        const jobs = [trackedJob(state, 'fast', 'http://fast', '100 millis'), trackedJob(state, 'slow', 'http://slow', '10 seconds')]
        const startedAt = 0
        const fiber = yield* Effect.forkChild(
          scheduleElsewhereProbes({ jobs, startedAt, budgets: { hosts: 4, hostWindow: '10 seconds', scan: '500 millis' } }).pipe(
            Effect.provideService(Kernel, kernel),
          ),
        )
        yield* Effect.yieldNow
        yield* TestClock.adjust('600 millis')
        const probes = yield* Fiber.join(fiber)
        assert.deepStrictEqual(probes['server:fast'], { state: 'idle' })
        assert.deepStrictEqual(probes['server:slow'], {
          state: 'pending',
          hint: 'the check stopped before this place answered: run Check now again',
        })
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('one report from every source', () => {
  /** The runtime's own jobs, as the composition builds them: a paired server and an enrolled machine, deferred. */
  const runtimeJobs = (options: { readonly spent: Ref.Ref<number> }) => ({
    jobs: Effect.succeed([
      { rowId: 'server:linux', group: 'http:http://linux', check: Effect.succeed({ state: 'running' as const }) },
      { rowId: 'machine:ghost', group: 'http:missing:ghost', check: Effect.succeed({ state: 'unknown' as const, hint: 'record one' }) },
      {
        rowId: 'machine:box',
        group: 'http:http://box',
        check: Effect.andThen(
          Ref.update(options.spent, seen => seen + 1),
          Effect.succeed({ state: 'idle' as const }),
        ),
      },
    ]),
  })

  it.effect(
    'joins the signed targets and the runtime jobs into one report, one row per place',
    () =>
      withRecordingClient(_requests =>
        Effect.gen(function* () {
          const calls = yield* Ref.make<ReadonlyArray<PeerCall>>([])
          const cache = yield* Ref.make(0)
          const spent = yield* Ref.make(0)
          const kernel = yield* makeKernel([runsPlugin({ timerPollInterval: '1 day', probes: runtimeJobs({ spent }) }), peerPlugins({ calls, cache })])
          // Nothing is spent without a check: the jobs exist, and no check runs.
          const local = yield* kernel.invoke(runsElsewhere, {})
          assert.isNull(local.runs)
          assert.isUndefined(local.probes)
          assert.strictEqual(yield* Ref.get(spent), 0)
          assert.deepStrictEqual(yield* Ref.get(calls), [])

          // The live clock: a real host window is what ends the hung target, not an adjustment this test would have to make.
          const report = yield* TestClock.withLive(kernel.invoke(runsElsewhere, { probe: true }))
          // Every target the grants name is a row, the uncached one included; the runtime's two endpoints answer too.
          assert.deepStrictEqual(
            Object.keys(report.probes ?? {}).toSorted(),
            [
              `shared:did:key:z6drdle:${idleShare}`,
              `shared:did:key:z6drefused:${refusedShare}`,
              `shared:did:key:z6dhung:${hungShare}`,
              `shared:did:key:z6drunning:${activeShare}`,
              `shared:did:key:z6duncached:${uncachedShare}`,
              `shared:did:key:z6dsettled:${settledShare}`,
              `shared:did:key:z6dfuture:${futureShare}`,
              `shared:did:key:z6dunreachable:${unreachableShare}`,
              'machine:box',
              'machine:ghost',
              'server:linux',
            ].toSorted(),
          )
          assert.strictEqual(yield* Ref.get(spent), 1, 'the runtime check ran for the owner’s own probe')
          // A runtime job answers for an existing place: the paired server a client already draws turns running.
          const places = elsewherePlaces(report)
          assert.deepStrictEqual(
            places.find(place => place.id === 'server:linux'),
            {
              id: 'server:linux',
              kind: 'server',
              label: 'linux',
              detail: 'paired server · notre servers list',
              state: 'running',
              hint: null,
              thread: null,
              runs: 1,
            },
          )
          // Edges: one row per thread even when both the cache and the check name it, plus the probe-only target.
          assert.deepStrictEqual(
            places.filter(place => place.kind === 'thread').map(place => place.id),
            [
              `shared:did:key:z6drunning:${activeShare}`,
              `shared:did:key:z6drdle:${idleShare}`,
              `shared:did:key:z6drefused:${refusedShare}`,
              `shared:did:key:z6dunreachable:${unreachableShare}`,
              `shared:did:key:z6dhung:${hungShare}`,
              `run:did:key:z6duncached:${uncachedShare}`,
            ],
          )
        }),
      ).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    20_000,
  )

  it.effect(
    'a caller that is not the owner runs no runtime job either',
    () =>
      withRecordingClient(_requests =>
        Effect.gen(function* () {
          const calls = yield* Ref.make<ReadonlyArray<PeerCall>>([])
          const cache = yield* Ref.make(0)
          const spent = yield* Ref.make(0)
          const kernel = yield* makeKernel([runsPlugin({ timerPollInterval: '1 day', probes: runtimeJobs({ spent }) }), peerPlugins({ calls, cache })])
          const report = yield* kernel
            .invoke(runsElsewhere, { probe: true })
            .pipe(Effect.provideService(CallerGrant, new Set(['runs.elsewhere', 'harness.peers', 'peers.call'])))
          assert.isNull(report.runs)
          assert.isUndefined(report.probes)
          assert.strictEqual(yield* Ref.get(spent), 0, 'a restricted caller spends no runtime credential')
          assert.deepStrictEqual(yield* Ref.get(calls), [])
        }),
      ).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    20_000,
  )
})
