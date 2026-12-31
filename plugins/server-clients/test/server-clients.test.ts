import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { inboxList } from '@notrecode/inbox/contracts'
import { makeInboxPlugin } from '@notrecode/inbox'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate, threadsGet, threadsRename } from '@notrecode/threads/contracts'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import {
  clientsDisconnect,
  clientsRename,
  clientsRevoke,
  makeServerClientsPlugin,
  serverActivity,
  serverClients,
  serverHistory,
} from '@notrecode/server-clients'
import { ServerClientsOptions } from '@notrecode/server-clients/settings'
import { HttpIdle, ServerConnections } from '@notrecode/runtime-contracts/server-connections'
import { serverClientNotificationKinds } from '@notrecode/server-clients/notification'
import { notifyPublish, PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { ClientFrame, ServerFrame, layerStaticTokens, makeConnectionRegistry, serveSocket } from '@notrecode/transport'
import type { Participant } from '@notrecode/kernel/invocation'
import { Cause, Clock, Deferred, Duration, Effect, Fiber, Layer, Option, Queue, Schedule, Schema, Stream } from 'effect'
import type { NonEmptyReadonlyArray } from 'effect/Array'
import { Socket } from 'effect/socket'
import { SqlClient } from 'effect/sql'
import { exposureOf } from '@notrecode/runtime-contracts/exposure-groups'

const database = Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)

const person = (id: string, kind: Participant['kind'] = 'human'): Participant => ({ id, kind })

const as = (id: string, correlationId = `corr-${id}`): Invocation => ({ participant: person(id), scope: {}, correlationId })

/** One row count from the SQLite schema, to prove a read never creates a table. */
const schemaRows = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}`
  })

/** Real-clock wait: the plugin persists through a fiber, so a read retries until the row is there (10 ms, 5 s cap). */
const eventually = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  read.pipe(Effect.repeat({ until: done, schedule: Schedule.spaced(Duration.millis(10)) }), Effect.timeout(Duration.seconds(5)))

/** The runtime's configured participant, as the plugin reads it: the owner whose inbox gets the notification. */
const runtimeInfo = defineOperation({
  id: 'runtime.info',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Struct({ participant: Schema.Struct({ id: Schema.String }) }),
})
const runtimeInfoFixture = definePlugin({
  id: 'runtime-info-fixture',
  version: '1.0.0',
  operations: [runtimeInfo],
  setup: Effect.succeed([contribute(runtimeInfo).impl({ name: 'fixture', strength: 'default', run: () => Effect.succeed({ participant: { id: 'root' } }) })]),
})

/** The neutral publish path as a counter: the subject is how often the plugin asks, not what a center does with it. */
const publishes = { count: 0 }

const captureFixture = definePlugin({
  id: 'notification-receiver-fixture',
  version: '1.0.0',
  operations: [notifyPublish],
  setup: Effect.succeed([
    contribute(notifyPublish).impl({
      name: 'capture',
      strength: 'default',
      run: () =>
        Effect.sync(() => {
          publishes.count += 1
          return PublishReceipt.make({ _tag: 'Accepted' })
        }),
    }),
  ]),
})

const tokens = new Map([['root-token', { participant: person('root'), scope: {} }]])

/** Two ends of an in-memory socket: what a relay channel or a page's in-memory pipe looks like to the frame protocol. */
const socketPair = Effect.gen(function* () {
  const toServer = yield* Queue.unbounded<string, Cause.Done>()
  const toClient = yield* Queue.unbounded<string, Cause.Done>()

  const closed = new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) })
  const upgrade = () => Effect.fail(new Socket.SocketError({ reason: new Socket.SocketUpgradeError({}) }))
  const reader = (inbox: Queue.Queue<string, Cause.Done>) =>
    Effect.succeed({
      pull: Queue.takeAll(inbox).pipe(Effect.catchTag('Done', () => Effect.fail(closed))),
      upgrade,
    })
  const write =
    (outbox: Queue.Queue<string, Cause.Done>) =>
    (chunk: Uint8Array | string | Socket.CloseEvent): Effect.Effect<void, Socket.SocketError> => {
      if (Socket.isCloseEvent(chunk)) return Effect.sync(() => void Queue.endUnsafe(outbox))
      const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
      return Queue.offer(outbox, text).pipe(Effect.flatMap(offered => (offered ? Effect.void : Effect.fail(closed))))
    }
  const writer = (outbox: Queue.Queue<string, Cause.Done>) =>
    Effect.succeed({
      write: write(outbox),
      writeAll: (chunks: NonEmptyReadonlyArray<string | Uint8Array>) => Effect.forEach(chunks, chunk => write(outbox)(chunk), { discard: true }),
    })
  const server = Socket.make({ reader: reader(toServer), writer: writer(toClient) })
  return {
    server,
    send: (frame: ClientFrame) => Queue.offer(toServer, Schema.encodeSync(Schema.fromJsonString(ClientFrame))(frame)).pipe(Effect.orDie),
    read: () => Queue.take(toClient).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ServerFrame)))),
    close: () => Effect.sync(() => void Queue.endUnsafe(toServer)),
  }
})

/** One end of the in-memory pair, as `socketPair` builds it. */
type Pair = Effect.Success<typeof socketPair>

/** Serve the frame protocol on one end of an in-memory pair, with the exposure under test. */
const servePair = (options: { readonly exposure: ReadonlyArray<string>; readonly kernel: KernelShape }) =>
  Effect.gen(function* () {
    const pair = yield* socketPair
    yield* serveSocket({ socket: pair.server, connectionId: 'c1', expose: options.exposure }).pipe(
      Effect.provideService(Kernel, options.kernel),
      Effect.provide(layerStaticTokens(tokens)),
      Effect.forkScoped,
    )
    yield* pair.send({ _tag: 'Hello', token: 'root-token' })
    assert.strictEqual((yield* pair.read())._tag, 'Welcome')

    return pair
  })

const call = (pair: Pair, id: string, operation: string) =>
  Effect.gen(function* () {
    yield* pair.send({ _tag: 'Invoke', id, operation, input: {} })
    return yield* pair.read()
  })

describe('server clients', () => {
  it.effect('a process that runs no server answers serving: false with the command that reaches one, and creates no table', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin()])
      const view = yield* kernel.invoke(serverClients, {})
      assert.isFalse(view.serving)
      assert.include(view.hint ?? '', 'notre serve')
      assert.deepStrictEqual(view.clients, [])
      assert.lengthOf(yield* schemaRows('server_client_sessions'), 0, 'a read in a process that serves nothing touches no storage')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('lists every tracked session, counts remote ones and running turns, and marks the caller', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, registry))
      const loopback = registry.open({
        id: 'c1',
        transport: 'websocket',
        participant: person('owner'),
        remoteAddress: '127.0.0.1',
        client: { kind: 'cli', name: 'notre' },
      })
      const relayed = registry.open({
        id: 'relay:did:mac:web',
        transport: 'relay',
        participant: person('alice'),
        remoteAddress: 'relay:did:mac',
        client: { kind: 'web', name: 'NOTREcode web', host: 'mac-studio' },
      })
      loopback.started({ requestId: 'corr-owner', operation: 'agent.run', kind: 'stream', input: { thread: 't1' } })
      relayed.started({ requestId: 'r2', operation: 'threads.get', kind: 'invoke', input: {} })

      const view = yield* kernel.invoke(serverClients, {}).pipe(withInvocation(as('owner', 'corr-owner')))
      assert.isTrue(view.serving)
      assert.isNull(view.hint)
      assert.strictEqual(view.remote, 1, 'the relayed web client is remote, the loopback one is not')
      assert.lengthOf(view.clients, 2)
      assert.strictEqual(view.activeTurns, 1, 'only agent.run is a turn operation')
      const own = view.clients.find(client => client.id === 'c1')
      assert.isTrue(own?.self, 'the call rides in the owner session')
      assert.deepInclude(own, { via: 'token', remote: false, calls: 1 })
      assert.deepStrictEqual(
        own?.inFlight.map(flight => [flight.operation, flight.thread]),
        [['agent.run', 't1']],
      )
      const alice = view.clients.find(client => client.id === 'relay:did:mac:web')
      assert.isFalse(alice?.self)
      assert.deepInclude(alice, { via: 'device', remote: true, transport: 'relay' })
      assert.deepInclude(alice?.client, { kind: 'web', host: 'mac-studio' })

      // A socket call's correlation id is `<connection id>:<frame id>` while the registry keys the call by its frame id.
      const fromRelay = yield* kernel.invoke(serverClients, {}).pipe(withInvocation(as('alice', 'relay:did:mac:web:r2')))
      assert.isTrue(fromRelay.clients.find(client => client.id === 'relay:did:mac:web')?.self, 'a socket caller is its session')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live(
    'server.activity answers a snapshot, then one per change, and server.history records the closed session with its calls',
    () =>
      Effect.gen(function* () {
        const registry = yield* makeConnectionRegistry()
        const kernel = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, registry))
        type View = { readonly serving: boolean; readonly clients: ReadonlyArray<{ readonly id: string }>; readonly activeTurns: number }
        const snapshots = yield* Queue.unbounded<View>()
        const fiber = yield* kernel.stream(serverActivity, {}).pipe(
          Stream.take(4),
          Stream.runForEach(snapshot => Queue.offer(snapshots, snapshot)),
          Effect.forkChild,
        )
        assert.deepStrictEqual([(yield* Queue.take(snapshots)).clients.length], [0], 'the first answer is the snapshot')
        const session = registry.open({ id: 'c1', transport: 'websocket', participant: person('alice'), remoteAddress: '203.0.113.7' })
        assert.lengthOf((yield* Queue.take(snapshots)).clients, 1, 'opening a session sends an answer')
        session.started({ requestId: 'r1', operation: 'agent.run', kind: 'stream', input: { thread: 't1' } })
        assert.strictEqual((yield* Queue.take(snapshots)).activeTurns, 1, 'starting a turn sends an answer')
        session.close()
        assert.lengthOf((yield* Queue.take(snapshots)).clients, 0, 'closing a session sends an answer')
        yield* Fiber.join(fiber)

        const history = yield* eventually(kernel.invoke(serverHistory, {}), view => view.sessions.length === 1)
        assert.deepInclude(history.sessions[0], { id: 'c1', via: 'token', remote: true, calls: 1 })
        assert.isNotNull(history.sessions[0]?.closedAt)
      }).pipe(Effect.scoped, Effect.provide(database)),
    10_000, // three throttled snapshots at the 250 ms default, then the persistence fiber
  )

  // Owner 2026-12-19: the chip followed every call start and end, so each tab's own reads pushed a 9 kB view back to every
  // tab (336 answers in 66 s with four tabs open); a closed chip draws only the remote count and the running turns.
  it.live(
    'server.activity with `calls: false` answers only when a session, a name or the running turns change',
    () =>
      Effect.gen(function* () {
        const registry = yield* makeConnectionRegistry()
        const kernel = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, registry))
        const snapshots = yield* Queue.unbounded<{ readonly clients: ReadonlyArray<{ readonly id: string }>; readonly activeTurns: number }>()
        yield* kernel.stream(serverActivity, { calls: false }).pipe(
          Stream.runForEach(snapshot => Queue.offer(snapshots, snapshot)),
          Effect.forkScoped,
        )
        assert.lengthOf((yield* Queue.take(snapshots)).clients, 0, 'the first answer is the snapshot')
        const session = registry.open({ id: 'c1', transport: 'websocket', participant: person('alice'), remoteAddress: '203.0.113.7' })
        assert.lengthOf((yield* Queue.take(snapshots)).clients, 1, 'opening a session sends an answer')
        session.started({ requestId: 'r1', operation: 'threads.list', kind: 'invoke', input: {} })
        session.ended('r1')
        session.started({ requestId: 'r2', operation: 'agent.run', kind: 'stream', input: { thread: 't1' } })
        assert.strictEqual((yield* Queue.take(snapshots)).activeTurns, 1, 'a plain call sends nothing, a turn does')
        session.ended('r2')
        assert.strictEqual((yield* Queue.take(snapshots)).activeTurns, 0, 'the turn ending sends an answer')
        session.started({ requestId: 'r3', operation: 'machine.processes', kind: 'invoke', input: {} })
        session.ended('r3')
        session.started({ requestId: 'r4', operation: 'agent.run', kind: 'stream', input: { thread: 't1' } })
        assert.strictEqual((yield* Queue.take(snapshots)).activeTurns, 1, 'the call before the turn sent nothing')
      }).pipe(Effect.scoped, Effect.provide(database)),
    10_000,
  )

  // 2026-12-19 serve memory: under agent turns each call start and end made every follower rebuild and compare the whole
  // client view, 2.4 GB of the 13 GB a scratch serve allocated in 180 s. A follower re-reads the registry at its throttle.
  it.live(
    'server.activity re-reads the registry at its throttle, not on every call start and end',
    () =>
      Effect.gen(function* () {
        const registry = yield* makeConnectionRegistry()
        let reads = 0
        const counted = { ...registry, snapshot: () => (reads++, registry.snapshot()) }
        const kernel = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, counted))
        const snapshots = yield* Queue.unbounded<{ readonly activeTurns: number }>()
        yield* kernel.stream(serverActivity, { calls: false }).pipe(
          Stream.runForEach(snapshot => Queue.offer(snapshots, snapshot)),
          Effect.forkScoped,
        )
        yield* Queue.take(snapshots)
        const session = registry.open({ id: 'c1', transport: 'websocket', participant: person('alice') })
        yield* Queue.take(snapshots)
        reads = 0
        for (let call = 0; call < 500; call++) {
          session.started({ requestId: `r${call}`, operation: 'threads.list', kind: 'invoke', input: {} })
          yield* Effect.yieldNow
          session.ended(`r${call}`)
          yield* Effect.yieldNow
        }
        session.started({ requestId: 'turn', operation: 'agent.run', kind: 'stream', input: { thread: 't1' } })
        assert.strictEqual((yield* Queue.take(snapshots)).activeTurns, 1, 'the latest state still arrives')
        assert.isBelow(reads, 20, `1000 call starts and ends read the registry ${reads} times`)
      }).pipe(Effect.scoped, Effect.provide(database)),
    10_000,
  )

  it.live(
    'notifies the owner once for a never-seen (participant, host) remote pair',
    () =>
      Effect.gen(function* () {
        const registry = yield* makeConnectionRegistry()
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          runsPlugin(),
          runtimeInfoFixture,
          makeInboxPlugin({ notificationKinds: [...serverClientNotificationKinds] }),
          makeServerClientsPlugin(),
        ]).pipe(Effect.provideService(ServerConnections, registry))
        const first = registry.open({
          id: 'a',
          transport: 'relay',
          participant: person('alice'),
          remoteAddress: 'relay:did:a',
          client: { kind: 'web', name: 'safari', host: 'mac', platform: 'MacIntel' },
        })
        const inbox = yield* eventually(kernel.invoke(inboxList, {}).pipe(withInvocation(as('root'))), view => view.items.length === 1)
        assert.deepInclude(inbox.items[0], { title: 'New remote client', body: 'safari on mac as alice' })
        assert.deepStrictEqual(inbox.items[0]?.notification?.subject, { kind: 'server', id: 'a' })

        first.close()
        registry.open({
          id: 'b',
          transport: 'relay',
          participant: person('alice'),
          remoteAddress: 'relay:did:a',
          client: { kind: 'cli', name: 'notre', host: 'mac' },
        })
        const history = yield* eventually(kernel.invoke(serverHistory, {}), view => view.sessions.length === 2)
        assert.deepStrictEqual(history.sessions.map(session => session.id).sort(), ['a', 'b'])
        // The Clients panel names a device after its platform ("NOTREcode web on Mac"): a closed session keeps it.
        assert.strictEqual(history.sessions.find(session => session.id === 'a')?.client?.platform, 'MacIntel')
        assert.lengthOf((yield* kernel.invoke(inboxList, {}).pipe(withInvocation(as('root')))).items, 1, 'the second session is not news')
      }).pipe(Effect.scoped, Effect.provide(database)),
    10_000,
  )

  it.live(
    'notifies the owner once per (participant, host) pair, even when a dropped session reopens under the same id',
    () =>
      Effect.gen(function* () {
        publishes.count = 0
        const registry = yield* makeConnectionRegistry()
        const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), runtimeInfoFixture, captureFixture, makeServerClientsPlugin()]).pipe(
          Effect.provideService(ServerConnections, registry),
        )
        // An HTTP session's record is keyed by participant+address+client, so the idle window dropping it reopens the
        // same id: the pair, not the session, is what the owner has already met (QA remote #7 saw it twice).
        const open = () =>
          registry.open({
            id: 'http:local|100.64.0.9|notre',
            transport: 'http',
            participant: person('alice'),
            remoteAddress: '100.64.0.9',
            client: { kind: 'cli', name: 'notre', host: 'mac-1.home' },
          })
        const first = open()
        yield* eventually(
          Effect.sync(() => publishes.count),
          count => count === 1,
        )
        first.close()
        open()
        yield* eventually(kernel.invoke(serverHistory, {}), view => view.sessions.length === 1)
        yield* eventually(kernel.invoke(serverClients, {}), view => view.clients.length === 1)
        assert.strictEqual(publishes.count, 1, 'one machine the owner has already met is not news')
      }).pipe(Effect.scoped, Effect.provide(database)),
    10_000,
  )

  it.effect('names the threads in flight by their titles, only those the caller may read, and none while threads is off', () =>
    Effect.gen(function* () {
      const hidden = { id: '' }
      const hideOne = definePlugin({
        id: 'fixture-hide-thread',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(threadsGet).admit({
            name: 'hide-one',
            guard: input => Effect.succeed(input.thread === hidden.id ? Verdict.deny('not a member of this thread') : Verdict.allow),
          }),
        ]),
      })
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([threadsPlugin, hideOne, makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, registry))
      const shown = yield* kernel.invoke(threadsCreate, { title: 'Port the usage page' }).pipe(withInvocation(as('owner')))
      hidden.id = (yield* kernel.invoke(threadsCreate, { title: 'Hidden plan' }).pipe(withInvocation(as('owner')))).id
      const session = registry.open({ id: 'c1', transport: 'websocket', participant: person('alice'), remoteAddress: '203.0.113.7' })
      session.started({ requestId: 'r1', operation: 'threads.watch', kind: 'stream', input: { thread: shown.id } })
      session.started({ requestId: 'r2', operation: 'threads.watch', kind: 'stream', input: { thread: hidden.id } })
      session.started({ requestId: 'r3', operation: 'threads.watch', kind: 'stream', input: { thread: 'gone' } })

      const view = yield* kernel.invoke(serverClients, {}).pipe(withInvocation(as('owner')))
      assert.deepStrictEqual(view.threadTitles, { [shown.id]: 'Port the usage page' })
      const first = yield* kernel.stream(serverActivity, {}).pipe(Stream.take(1), Stream.runHead, withInvocation(as('owner')))
      assert.deepStrictEqual(Option.getOrNull(first)?.threadTitles, { [shown.id]: 'Port the usage page' })

      // A rename reaches a view that already named the thread, with no other change on the server.
      const named = yield* Deferred.make<void>()
      const watching = yield* kernel.stream(serverActivity, {}).pipe(
        Stream.map(each => each.threadTitles[shown.id]),
        Stream.tap(() => Deferred.succeed(named, undefined)),
        Stream.takeUntil(title => title === 'Port the Usage page'),
        Stream.runLast,
        withInvocation(as('owner')),
        Effect.forkScoped,
      )
      yield* Deferred.await(named)
      yield* kernel.invoke(threadsRename, { thread: shown.id, title: 'Port the Usage page' }).pipe(withInvocation(as('owner')))
      assert.strictEqual(Option.getOrNull(yield* Fiber.join(watching)), 'Port the Usage page')

      const bare = yield* makeConnectionRegistry()
      const withoutThreads = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, bare))
      bare.open({ id: 'c2', transport: 'websocket', participant: person('alice'), remoteAddress: '203.0.113.7' }).started({
        requestId: 'r1',
        operation: 'threads.watch',
        kind: 'stream',
        input: { thread: shown.id },
      })
      assert.deepStrictEqual((yield* withoutThreads.invoke(serverClients, {})).threadTitles, {})
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live(
    'notifyNewRemoteClient: false records the session but sends no notification',
    () =>
      Effect.gen(function* () {
        const registry = yield* makeConnectionRegistry()
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          runsPlugin(),
          runtimeInfoFixture,
          makeInboxPlugin({ notificationKinds: [...serverClientNotificationKinds] }),
          makeServerClientsPlugin({ notifyNewRemoteClient: false }),
        ]).pipe(Effect.provideService(ServerConnections, registry))
        registry.open({ id: 'remote', transport: 'relay', participant: person('alice'), remoteAddress: 'relay:did:a', client: { kind: 'web', host: 'mac' } })
        // The row is written last, so seeing it means the notification path was taken (or skipped) to its end.
        yield* eventually(kernel.invoke(serverHistory, {}), view => view.sessions.length === 1)
        assert.lengthOf((yield* kernel.invoke(inboxList, {}).pipe(withInvocation(as('root')))).items, 0)
      }).pipe(Effect.scoped, Effect.provide(database)),
    10_000,
  )

  it.live(
    'a loopback session records no notification',
    () =>
      Effect.gen(function* () {
        const registry = yield* makeConnectionRegistry()
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          runsPlugin(),
          runtimeInfoFixture,
          makeInboxPlugin({ notificationKinds: [...serverClientNotificationKinds] }),
          makeServerClientsPlugin(),
        ]).pipe(Effect.provideService(ServerConnections, registry))
        registry.open({ id: 'loopback', transport: 'http', participant: person('alice'), remoteAddress: '127.0.0.1' })
        yield* eventually(kernel.invoke(serverHistory, {}), view => view.sessions.length === 1)
        assert.lengthOf((yield* kernel.invoke(inboxList, {}).pipe(withInvocation(as('root')))).items, 0, 'loopback is not remote')
      }).pipe(Effect.scoped, Effect.provide(database)),
    10_000,
  )

  it.live(
    'closes rows a crashed server left open when this process starts serving',
    () =>
      Effect.gen(function* () {
        const first = yield* makeConnectionRegistry()
        yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, first))
        const sql = yield* SqlClient.SqlClient
        const now = yield* Clock.currentTimeMillis
        // A serving process that died without closing its session leaves exactly this row behind.
        yield* sql`INSERT INTO server_client_sessions
          (id, transport, participant, participant_kind, installation, via, client_kind, client_name, client_version, host, os_user, remote_address, remote, opened_at, last_seen_at, closed_at, calls)
          VALUES ('crashed', 'websocket', 'alice', 'human', NULL, 'token', NULL, NULL, NULL, NULL, NULL, '203.0.113.7', 1, ${now - 10_000}, ${now - 9_000}, NULL, 2)`
        const second = yield* makeConnectionRegistry()
        const restarted = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, second))
        const history = yield* restarted.invoke(serverHistory, {})
        assert.strictEqual(history.sessions[0]?.id, 'crashed')
        assert.isNotNull(history.sessions[0]?.closedAt, 'the next serve closes what the crash left open')
      }).pipe(Effect.scoped, Effect.provide(database)),
    10_000,
  )

  it.live(
    'a closed session older than historyDays is pruned when the next session opens',
    () =>
      Effect.gen(function* () {
        const registry = yield* makeConnectionRegistry()
        const kernel = yield* makeKernelWithBus([makeServerClientsPlugin({ historyDays: 1 })]).pipe(Effect.provideService(ServerConnections, registry))
        yield* kernel.invoke(serverHistory, {})
        const now = yield* Clock.currentTimeMillis
        const sql = yield* SqlClient.SqlClient
        const old = now - 3 * 86_400_000
        yield* sql`INSERT INTO server_client_sessions
          (id, transport, participant, participant_kind, installation, via, client_kind, client_name, client_version, host, os_user, remote_address, remote, opened_at, last_seen_at, closed_at, calls)
          VALUES ('old', 'http', 'bob', 'human', NULL, 'token', NULL, NULL, NULL, NULL, NULL, '203.0.113.9', 1, ${old}, ${old}, ${old}, 4)`
        registry.open({ id: 'fresh', transport: 'websocket', participant: person('alice'), remoteAddress: '203.0.113.7' })
        const history = yield* eventually(kernel.invoke(serverHistory, {}), view => view.sessions.length === 1 && view.sessions[0]?.id === 'fresh')
        assert.deepStrictEqual(
          history.sessions.map(session => session.id),
          ['fresh'],
          'the row past historyDays is gone; the open one stays',
        )
      }).pipe(Effect.scoped, Effect.provide(database)),
    10_000,
  )

  it.effect('serveSocket refuses the server-clients family for a @default token and serves it to @admin', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, registry))
      const operations = yield* kernel.operations

      const refused = yield* servePair({ exposure: exposureOf({ expose: ['@default', '@ui'], operations }), kernel })
      for (const [index, operation] of ['server.clients', 'server.history', 'server.activity'].entries()) {
        const answer = yield* call(refused, `r${index}`, operation)
        assert.strictEqual(answer._tag, 'Failure', `${operation} must not answer a @default token`)
        if (answer._tag === 'Failure') assert.strictEqual(answer.error._tag, 'OperationDenied', `${operation} is admin-only`)
      }

      const served = yield* servePair({ exposure: exposureOf({ expose: ['@admin'], operations }), kernel })
      const answer = yield* call(served, 'ok', 'server.clients')
      assert.strictEqual(answer._tag, 'Result')
      if (answer._tag === 'Result') assert.deepInclude(answer.output, { serving: true, hint: null, remote: 0, activeTurns: 0 })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('clients.disconnect and clients.revoke', () => {
  const agent: Invocation = { participant: person('helper', 'agent'), scope: {}, correlationId: 'corr-helper' }
  const relayed: Invocation = { participant: { ...person('bob'), onBehalfOf: person('root') }, scope: {}, correlationId: 'corr-relayed' }

  /** The relay plugin's revoke, as a recorder: which device it was asked to revoke. */
  const revoked: Array<string> = []
  const devicesRevoke = defineOperation({
    id: 'devices.revoke',
    kind: 'mutation',
    input: Schema.Struct({ id: Schema.String, confirm: Schema.Literal(true) }),
    output: Schema.Struct({ id: Schema.String }),
  })
  const devicesFixture = definePlugin({
    id: 'devices-fixture',
    version: '1.0.0',
    operations: [devicesRevoke],
    setup: Effect.succeed([
      contribute(devicesRevoke).impl({ name: 'record', strength: 'default', run: input => Effect.sync(() => (revoked.push(input.id), { id: input.id })) }),
    ]),
  })

  it.effect('a person disconnects one open session; an agent is refused and an unknown or HTTP session is named', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, registry))
      const ended: Array<string> = []
      registry.open({ id: 'c1', transport: 'websocket', participant: person('alice'), remoteAddress: '100.64.0.9', disconnect: () => void ended.push('c1') })
      registry.touchHttp({ key: 'h1', transport: 'http', participant: person('alice'), remoteAddress: '100.64.0.9' })

      const refused = yield* Effect.flip(kernel.invoke(clientsDisconnect, { session: 'c1' }).pipe(withInvocation(agent)))
      assert.deepInclude(refused, { _tag: 'ClientActionRefused', reason: 'not-a-person' })
      const byRelay = yield* Effect.flip(kernel.invoke(clientsDisconnect, { session: 'c1' }).pipe(withInvocation(relayed)))
      assert.deepInclude(byRelay, { _tag: 'ClientActionRefused', reason: 'not-a-person' })
      assert.deepStrictEqual(ended, [], 'an agent ends nothing, nor does someone acting for a person')

      assert.deepStrictEqual(yield* kernel.invoke(clientsDisconnect, { session: 'c1' }).pipe(withInvocation(as('root'))), { session: 'c1', disconnected: true })
      assert.deepStrictEqual(ended, ['c1'])
      const http = yield* Effect.flip(kernel.invoke(clientsDisconnect, { session: 'h1' }).pipe(withInvocation(as('root'))))
      assert.deepInclude(http, { reason: 'not-connected' })
      const unknown = yield* Effect.flip(kernel.invoke(clientsDisconnect, { session: 'gone' }).pipe(withInvocation(as('root'))))
      assert.deepInclude(unknown, { reason: 'not-connected' })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('revoke previews without confirm, revokes the paired device with it, and refuses a token session', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin(), devicesFixture]).pipe(Effect.provideService(ServerConnections, registry))
      registry.open({ id: 'relay:did:mac:web', transport: 'relay', participant: person('alice'), remoteAddress: 'relay:did:mac' })
      registry.open({ id: 'c1', transport: 'websocket', participant: person('alice'), remoteAddress: '100.64.0.9' })

      const preview = yield* kernel.invoke(clientsRevoke, { session: 'relay:did:mac:web' }).pipe(withInvocation(as('root')))
      assert.deepStrictEqual(preview, { session: 'relay:did:mac:web', kind: 'device', target: 'did:mac', revoked: false })
      assert.deepStrictEqual(revoked, [], 'a call without confirm changes nothing')

      const refused = yield* Effect.flip(kernel.invoke(clientsRevoke, { session: 'relay:did:mac:web', confirm: true }).pipe(withInvocation(agent)))
      assert.deepInclude(refused, { reason: 'not-a-person' })
      const byRelay = yield* Effect.flip(kernel.invoke(clientsRevoke, { session: 'relay:did:mac:web', confirm: true }).pipe(withInvocation(relayed)))
      assert.deepInclude(byRelay, { reason: 'not-a-person' })
      assert.deepStrictEqual(revoked, [], 'neither revoked anything')

      const done = yield* kernel.invoke(clientsRevoke, { session: 'relay:did:mac:web', confirm: true }).pipe(withInvocation(as('root')))
      assert.deepStrictEqual(done, { session: 'relay:did:mac:web', kind: 'device', target: 'did:mac', revoked: true })
      assert.deepStrictEqual(revoked, ['did:mac'])

      const token = yield* Effect.flip(kernel.invoke(clientsRevoke, { session: 'c1', confirm: true }).pipe(withInvocation(as('root'))))
      assert.deepInclude(token, { reason: 'not-revocable' })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  /** web-auth's revoke, as a recorder: which browser login it was asked to end. */
  const loginsEnded: Array<string> = []
  const webRevoke = defineOperation({
    id: 'web.revoke',
    kind: 'mutation',
    input: Schema.Struct({ id: Schema.String, confirm: Schema.Literal(true) }),
    output: Schema.Struct({ id: Schema.String }),
  })
  const webFixture = definePlugin({
    id: 'web-fixture',
    version: '1.0.0',
    operations: [webRevoke],
    setup: Effect.succeed([
      contribute(webRevoke).impl({ name: 'record', strength: 'default', run: input => Effect.sync(() => (loginsEnded.push(input.id), { id: input.id })) }),
    ]),
  })

  it.effect('revoke ends the browser login behind a token session, and refuses the browser asking unless it opts in', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin(), webFixture]).pipe(Effect.provideService(ServerConnections, registry))
      const ended: Array<string> = []
      registry.open({
        id: 'c1',
        transport: 'websocket',
        participant: person('alice'),
        remoteAddress: '100.64.0.9',
        login: 'web-phone',
        disconnect: () => void ended.push('c1'),
      })
      const here = registry.open({ id: 'c2', transport: 'websocket', participant: person('alice'), remoteAddress: '127.0.0.1', login: 'web-mac' })
      registry.open({ id: 'c3', transport: 'websocket', participant: person('alice'), remoteAddress: '127.0.0.1', login: 'web-mac' })
      here.started({ requestId: 'f1', operation: 'clients.revoke', kind: 'invoke', input: {} })
      const fromHere = as('root', 'c2:f1')

      const live = yield* kernel.invoke(serverClients, {}).pipe(withInvocation(fromHere))
      assert.deepStrictEqual(
        live.clients.map(each => [each.id, each.login]),
        [
          ['c1', 'web-phone'],
          ['c2', 'web-mac'],
          ['c3', 'web-mac'],
        ],
      )

      const preview = yield* kernel.invoke(clientsRevoke, { session: 'c1' }).pipe(withInvocation(fromHere))
      assert.deepStrictEqual(preview, { session: 'c1', kind: 'login', target: 'web-phone', revoked: false })
      assert.deepStrictEqual(loginsEnded, [], 'a preview ends nothing')

      const done = yield* kernel.invoke(clientsRevoke, { session: 'c1', confirm: true }).pipe(withInvocation(fromHere))
      assert.deepStrictEqual(done, { session: 'c1', kind: 'login', target: 'web-phone', revoked: true })
      assert.deepStrictEqual(loginsEnded, ['web-phone'])
      assert.deepStrictEqual(ended, ['c1'], 'its open socket closes at once')

      // Another tab of the browser asking is still this browser: its login is the caller's own.
      const self = yield* Effect.flip(kernel.invoke(clientsRevoke, { session: 'c3', confirm: true }).pipe(withInvocation(fromHere)))
      assert.deepInclude(self, { _tag: 'ClientActionRefused', reason: 'current-browser' })
      assert.deepStrictEqual(loginsEnded, ['web-phone'], 'the asking browser is never signed out by accident')

      const signedOut = yield* kernel.invoke(clientsRevoke, { session: 'c3', confirm: true, self: true }).pipe(withInvocation(fromHere))
      assert.deepStrictEqual(signedOut, { session: 'c3', kind: 'login', target: 'web-mac', revoked: true })
      assert.deepStrictEqual(loginsEnded, ['web-phone', 'web-mac'])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a login revoked anywhere else (notre web revoke, Settings sign-out) closes its open sockets at once', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin(), webFixture]).pipe(Effect.provideService(ServerConnections, registry))
      const ended: Array<string> = []
      const socket = (id: string, login: string) =>
        registry.open({ id, transport: 'websocket', participant: person('alice'), remoteAddress: '100.64.0.9', login, disconnect: () => void ended.push(id) })
      socket('c1', 'web-tablet')
      socket('c2', 'web-tablet')
      socket('c3', 'web-desk')

      yield* kernel.invoke(webRevoke, { id: 'web-tablet', confirm: true }).pipe(withInvocation(as('root')))
      assert.deepStrictEqual(ended, ['c1', 'c2'], 'only the revoked login’s sockets close')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('an invitation removed in Share closes its guests’ open sockets at once, and no one else’s', () =>
    Effect.gen(function* () {
      const webGuestRevoke = defineOperation({
        id: 'web.guestRevoke',
        kind: 'mutation',
        input: Schema.Struct({ prefix: Schema.String }),
        output: Schema.Struct({ logins: Schema.Int, sessions: Schema.Int }),
      })
      const guestFixture = definePlugin({
        id: 'web-guest-fixture',
        version: '1.0.0',
        operations: [webGuestRevoke],
        setup: Effect.succeed([
          contribute(webGuestRevoke).impl({ name: 'record', strength: 'default', run: () => Effect.succeed({ logins: 0, sessions: 2 }) }),
        ]),
      })
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin(), guestFixture]).pipe(Effect.provideService(ServerConnections, registry))
      const ended: Array<string> = []
      const socket = (id: string, participant: string) =>
        registry.open({ id, transport: 'websocket', participant: person(participant), login: `web-${id}`, disconnect: () => void ended.push(id) })
      socket('c1', 'guest:inv_bea:bea')
      socket('c2', 'guest:inv_bea:bea-phone')
      socket('c3', 'guest:inv_beatrice:zoe')
      socket('c4', 'alice')

      yield* kernel.invoke(webGuestRevoke, { prefix: 'guest:inv_bea' }).pipe(withInvocation(as('root')))
      assert.deepStrictEqual(ended, ['c1', 'c2'], 'only that invitation’s guests close')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('one guest removed from a link closes that guest’s open sockets at once, and no other guest’s (D86)', () =>
    Effect.gen(function* () {
      const webGuestRemove = defineOperation({
        id: 'web.guestRemove',
        kind: 'mutation',
        input: Schema.Struct({ prefix: Schema.String, participant: Schema.String }),
        output: Schema.Struct({ sessions: Schema.Int }),
      })
      const guestFixture = definePlugin({
        id: 'web-guest-fixture',
        version: '1.0.0',
        operations: [webGuestRemove],
        setup: Effect.succeed([contribute(webGuestRemove).impl({ name: 'record', strength: 'default', run: () => Effect.succeed({ sessions: 1 }) })]),
      })
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin(), guestFixture]).pipe(Effect.provideService(ServerConnections, registry))
      const ended: Array<string> = []
      const socket = (id: string, participant: string) =>
        registry.open({ id, transport: 'websocket', participant: person(participant), login: `web-${id}`, disconnect: () => void ended.push(id) })
      socket('c1', 'guest:inv_link:1')
      socket('c2', 'guest:inv_link:1')
      socket('c3', 'guest:inv_link:12')
      socket('c4', 'guest:inv_link:2')

      yield* kernel.invoke(webGuestRemove, { prefix: 'guest:inv_link', participant: 'guest:inv_link:1' }).pipe(withInvocation(as('root')))
      assert.deepStrictEqual(ended, ['c1', 'c2'], 'only that guest’s sockets close; the link’s other guests keep theirs')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('clients.rename', () => {
  const web = { kind: 'web' as const, name: 'NOTREcode web' }

  it.effect('names the caller’s own browser for its login, so its other tabs, its next connection and a restart keep it', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, registry))
      const phone = registry.open({
        id: 'c1',
        transport: 'websocket',
        participant: person('alice'),
        remoteAddress: '100.64.0.9',
        login: 'web-phone',
        client: web,
      })
      registry.open({ id: 'c2', transport: 'websocket', participant: person('alice'), remoteAddress: '100.64.0.9', login: 'web-phone', client: web })
      registry.open({ id: 'c3', transport: 'websocket', participant: person('alice'), remoteAddress: '127.0.0.1', login: 'web-mac', client: web })
      phone.started({ requestId: 'f1', operation: 'clients.rename', kind: 'invoke', input: {} })

      const named = yield* kernel.invoke(clientsRename, { name: '  Alan’s phone ' }).pipe(withInvocation(as('alice', 'c1:f1')))
      assert.deepStrictEqual(named, { session: 'c1', name: 'Alan’s phone', kept: true })
      const names = (view: typeof serverClients.output.Type) => view.clients.map(each => [each.id, each.name])
      assert.deepStrictEqual(names(yield* kernel.invoke(serverClients, {}).pipe(withInvocation(as('root')))), [
        ['c1', 'Alan’s phone'],
        ['c2', 'Alan’s phone'],
        ['c3', null],
      ])

      // The phone reconnects, and later the server restarts: the login still carries its name.
      phone.close()
      registry.open({ id: 'c4', transport: 'websocket', participant: person('alice'), remoteAddress: '100.64.0.9', login: 'web-phone', client: web })
      const restarted = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, registry))
      assert.deepStrictEqual(names(yield* restarted.invoke(serverClients, {}).pipe(withInvocation(as('root')))), [
        ['c2', 'Alan’s phone'],
        ['c3', null],
        ['c4', 'Alan’s phone'],
      ])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a server-token session keeps its name while it is open; null goes back to what the client reports; a caller with no session is named', () =>
    Effect.gen(function* () {
      const registry = yield* makeConnectionRegistry()
      const kernel = yield* makeKernelWithBus([makeServerClientsPlugin()]).pipe(Effect.provideService(ServerConnections, registry))
      const terminal = registry.open({ id: 'c1', transport: 'websocket', participant: person('root'), remoteAddress: '127.0.0.1', client: web })
      terminal.started({ requestId: 'f1', operation: 'clients.rename', kind: 'invoke', input: {} })
      const fromTerminal = as('root', 'c1:f1')

      assert.deepStrictEqual(yield* kernel.invoke(clientsRename, { name: 'Desk Mac' }).pipe(withInvocation(fromTerminal)), {
        session: 'c1',
        name: 'Desk Mac',
        kept: false,
      })
      assert.strictEqual((yield* kernel.invoke(serverClients, {}).pipe(withInvocation(as('root')))).clients[0]?.name, 'Desk Mac')
      assert.deepStrictEqual(yield* kernel.invoke(clientsRename, { name: null }).pipe(withInvocation(fromTerminal)), { session: 'c1', name: null, kept: false })
      assert.strictEqual((yield* kernel.invoke(serverClients, {}).pipe(withInvocation(as('root')))).clients[0]?.name, null)

      const nobody = yield* Effect.flip(kernel.invoke(clientsRename, { name: 'Ghost' }).pipe(withInvocation(as('root', 'elsewhere'))))
      assert.deepInclude(nobody, { _tag: 'ClientActionRefused', reason: 'not-connected' })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('how long the registry keeps a quiet HTTP client', () => {
  it('is the option of this plugin when set, and the default of the registry when it is absent or refused', () => {
    assert.strictEqual(HttpIdle.from({ httpIdleMillis: 5_000 }), 5_000)
    assert.isUndefined(HttpIdle.from(undefined))
    assert.isUndefined(HttpIdle.from({}))
    const tooShort = { httpIdleMillis: 1 }
    assert.isUndefined(HttpIdle.from(tooShort))
    assert.isTrue(Option.isNone(Schema.decodeUnknownOption(ServerClientsOptions)(tooShort)), 'the plugin refuses the same value')
  })
})
