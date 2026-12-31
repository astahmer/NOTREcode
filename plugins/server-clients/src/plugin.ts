import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle, type KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { webGuestRemove, webGuestRevoke, webRevoke } from '@notrecode/web-auth/contracts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { ServerConnections } from '@notrecode/runtime-contracts/server-connections'
import type { ConnectionRegistry, SessionRecord } from '@notrecode/transport'
import { Clock, Duration, Effect, Option, Queue, Ref, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { sessionActivity } from './activity.ts'
import {
  ClientActionRefused,
  type ClientSession,
  clientsDisconnect,
  clientsRename,
  clientsRevoke,
  notServingHint,
  operations,
  serverActivity,
  serverClients,
  serverHistory,
  turnOperations,
} from './contracts.ts'
import { publishNewRemoteClient } from './notification.ts'
import { ServerClientsOptions, type ServerClientsSettings, settingsOf } from './settings.ts'
import { makeSessionStore, type SessionStore, type StoredSession } from './store.ts'
import { clientsChip, clientsPanel } from './ui-metadata.ts'

/**
 * The server's connected clients: the transport reports every session it opens and closes (chunk A's
 * `ConnectionRegistry`), this plugin persists one row per session, reads the live list from memory and notifies the
 * owner the first time a remote client connects from a new (participant, host) pair.
 *
 * Nothing runs in a process that serves no server: setup finds no `ServerConnections`, answers `serving: false` and
 * starts no table, fiber or timer. History is the only read that touches SQLite, and its table appears with the first
 * session it records.
 */

/** Persisted events are a signal, not a log: a burst older than the queue's cap is dropped, the next read re-reads memory. */
const queueCapacity = 256

/** History is pruned at most this often, on a session opening: no timer runs for retention. */
const pruneEveryMillis = 3_600_000

const millisPerDay = 86_400_000

const OwnerInfo = Schema.decodeUnknownOption(Schema.Struct({ participant: Schema.Struct({ id: Schema.String }) }))

/** Names a session gave itself (`clients.rename`), by `keyOf`: what each live session shows instead of its client's. */
type Names = ReadonlyMap<string, string>

/**
 * Where a session's name is kept: its browser login, else the paired device or peer it speaks for, so every tab and
 * the next connection share it. A server-token session has neither and keeps a name of its own while it is open.
 */
const keptKeyOf = (record: SessionRecord) =>
  record.login !== null ? `login:${record.login}` : record.via === 'token' ? undefined : `participant:${record.participant.id}`

const keyOf = (record: SessionRecord) => keptKeyOf(record) ?? `session:${record.id}`

const sessionOf = (record: SessionRecord, self: boolean, names: Names): ClientSession => ({
  id: record.id,
  transport: record.transport,
  participant: record.participant,
  via: record.via,
  client: record.client,
  name: names.get(keyOf(record)) ?? null,
  remoteAddress: record.remoteAddress,
  remote: record.remote,
  openedAt: record.openedAt,
  lastSeenAt: record.lastSeenAt,
  closedAt: record.closedAt,
  calls: record.calls,
  inFlight: record.inFlight.map(call => ({
    requestId: call.requestId,
    operation: call.operation,
    kind: call.kind,
    thread: call.thread,
    since: call.since,
  })),
  self,
  login: record.login,
})

/**
 * The caller's own session. HTTP tracks a call under the correlation id itself; a socket tracks it under its frame id,
 * and the transport's correlation id for that frame is `<connection id>:<frame id>`.
 */
const selfOf = (record: SessionRecord, correlationId: string) =>
  record.inFlight.some(call => call.requestId === correlationId || correlationId === `${record.id}:${call.requestId}`)

const viewOf = (registry: ConnectionRegistry, correlationId: string, names: Names) => {
  const records = registry.snapshot()
  return {
    serving: true,
    hint: null,
    clients: records.map(record => sessionOf(record, selfOf(record, correlationId), names)),
    remote: records.filter(record => record.remote).length,
    activeTurns: records.reduce((total, record) => total + record.inFlight.filter(call => turnOperations.has(call.operation)).length, 0),
  }
}

const notServingView = { serving: false, hint: notServingHint, clients: [], remote: 0, activeTurns: 0, threadTitles: {} }

const ThreadTitle = Schema.decodeUnknownOption(Schema.Struct({ title: Schema.String }))

const WatchedThreads = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.TaggedStruct('Snapshot', { threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })) }),
    Schema.TaggedStruct('Upserted', { thread: Schema.Struct({ id: Schema.String, title: Schema.String }) }),
  ]),
)

/**
 * Each time `threads.watch` names a known thread under another title (a rename), forgets that title and emits once, so
 * the next view asks `threads.get` again, through its guards. A refusal stays known. Nothing without `threads.watch`.
 */
const renamesOf = (options: { readonly handle: KernelHandleShape; readonly known: Ref.Ref<ReadonlyMap<string, string | null>> }) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const kernel = yield* options.handle.current
      if (Option.isNone(yield* Effect.option(kernel.operation('threads.watch')))) return Stream.empty

      return kernel.streamEncoded('threads.watch', {}).pipe(
        Stream.map(event =>
          Option.match(WatchedThreads(event), {
            onNone: () => [],
            onSome: decoded => (decoded._tag === 'Snapshot' ? decoded.threads : [decoded.thread]),
          }),
        ),
        Stream.mapEffect(threads =>
          Ref.modify(options.known, known => {
            const renamed = threads.filter(thread => {
              const title = known.get(thread.id)
              return title !== undefined && title !== null && title !== thread.title
            })
            if (renamed.length === 0) return [false, known]
            const left = new Map(known)
            for (const thread of renamed) left.delete(thread.id)
            return [true, left]
          }),
        ),
        Stream.filter(changed => changed),
      )
    }),
  ).pipe(Stream.catchCause(() => Stream.empty))

/** Every thread id the sessions' in-flight calls name, once. */
const threadIdsOf = (clients: ReadonlyArray<ClientSession>) => [
  ...new Set(clients.flatMap(client => client.inFlight.flatMap(call => (call.thread === null ? [] : [call.thread])))),
]

/**
 * Titles through `threads.get` as the caller, so a guard that hides a thread from it hides the title too. The threads
 * plugin is an optional dependency: without `threads.get` nothing is asked. `known` keeps what one subscriber already
 * asked, title or refusal, so a view update asks only for the threads that newly appeared, all in one pass.
 */
const titlesOf = (options: {
  readonly handle: KernelHandleShape
  readonly clients: ReadonlyArray<ClientSession>
  readonly known: Ref.Ref<ReadonlyMap<string, string | null>>
}) =>
  Effect.gen(function* () {
    const kernel = yield* options.handle.current
    const ids = threadIdsOf(options.clients)
    if (ids.length === 0 || Option.isNone(yield* Effect.option(kernel.operation('threads.get')))) return {}
    const known = yield* Ref.get(options.known)
    const asked = yield* Effect.forEach(
      ids.filter(id => !known.has(id)),
      id =>
        kernel.invokeEncoded('threads.get', { thread: id }).pipe(
          Effect.map(thread => [id, Option.getOrNull(Option.map(ThreadTitle(thread), each => each.title || null))] as const),
          Effect.catchCause(() => Effect.succeed([id, null] as const)),
        ),
      { concurrency: 8 },
    )
    const all = yield* Ref.updateAndGet(options.known, before => new Map([...before, ...asked]))

    return Object.fromEntries(
      ids.flatMap(id => {
        const title = all.get(id)
        return title === undefined || title === null ? [] : [[id, title] as const]
      }),
    )
    // A view read before the kernel is ready names no title: the next view asks again.
  }).pipe(Effect.catchTag('KernelNotReady', () => Effect.succeed({})))

/** The host a notification names: the client's own host, else the address it came from. */
const hostOf = (record: SessionRecord) => record.client?.host ?? record.remoteAddress ?? ''

const storedOf = (record: SessionRecord): StoredSession => ({
  id: record.id,
  transport: record.transport,
  participant: record.participant,
  via: record.via,
  client: record.client,
  remoteAddress: record.remoteAddress,
  remote: record.remote,
  openedAt: record.openedAt,
  lastSeenAt: record.lastSeenAt,
  calls: record.calls,
})

type SessionEvent = { readonly _tag: 'opened'; readonly record: SessionRecord } | { readonly _tag: 'closed'; readonly record: SessionRecord }

/**
 * Writes what the registry announces. The listeners are plain callbacks, so they only enqueue; one scoped fiber drains
 * the bounded queue in order, which keeps SQLite writes off the transport's path and out of its failure modes.
 */
const makeWriter = (options: {
  readonly settings: ServerClientsSettings
  readonly store: SessionStore
  readonly handle: KernelHandleShape
  readonly queue: Queue.Queue<SessionEvent>
  readonly lastPrune: Ref.Ref<number>
}) => {
  const { settings, store, handle, queue, lastPrune } = options

  /** The owner is the runtime's configured participant. Read through `runtime.info`, not `RuntimeConfig`: this plugin is
   * loaded by the runtime itself, so importing that package would be a workspace cycle. */
  const ownerId = Effect.gen(function* () {
    const kernel = yield* handle.current
    const found = yield* Effect.option(kernel.operation('runtime.info'))
    if (Option.isNone(found)) return Option.none<string>()
    const info = yield* kernel.invokeEncoded('runtime.info', {})

    return Option.map(OwnerInfo(info), each => each.participant.id)
  })

  const notifyOwner = (record: SessionRecord) =>
    Effect.gen(function* () {
      const owner = yield* ownerId
      if (Option.isNone(owner)) return yield* Effect.logDebug(`server clients: no runtime.info, so no new-client notification for ${record.id}`)
      const host = hostOf(record) === '' ? 'an unknown address' : hostOf(record)
      const kernel = yield* handle.current
      yield* publishNewRemoteClient({
        owner: owner.value,
        sessionId: record.id,
        title: 'New remote client',
        body: `${record.client?.name ?? record.transport} on ${host} as ${record.participant.id}`,
      }).pipe(Effect.provideService(Kernel, kernel))
    }).pipe(Effect.catchCause(cause => Effect.logDebug(`server clients: no inbox notification for ${record.id} (load the inbox plugin to get one)`, cause)))

  /** Retention needs no timer: the first session open after an hour prunes closed rows older than `historyDays`. */
  const pruneIfDue = (now: number) =>
    Effect.gen(function* () {
      const due = yield* Ref.modify(lastPrune, last => (now - last >= pruneEveryMillis ? [true, now] : [false, last]))
      if (!due) return
      const removed = yield* store.prune(now - settings.historyDays * millisPerDay)
      if (removed > 0) yield* Effect.logDebug(`server clients: pruned ${removed} closed sessions older than ${settings.historyDays} days`)
    })

  const opened = (record: SessionRecord) =>
    Effect.gen(function* () {
      yield* pruneIfDue(record.openedAt)
      // Never-seen pairs only, claimed before the notification so a reopened record (an idle HTTP session's own key) or a
      // second transport cannot announce the same machine twice: a leaked token on a new machine is the news.
      if (!settings.notifyNewRemoteClient || !record.remote) return yield* store.insertOpened(storedOf(record))
      const first = yield* store.claimPair({ participant: record.participant.id, host: hostOf(record), at: record.openedAt })
      if (first) yield* notifyOwner(record)
      // Recorded last: the row is how a reader (and `server.history`) sees that this session was fully handled.
      yield* store.insertOpened(storedOf(record))
    })

  const closed = (record: SessionRecord) =>
    store.markClosed({ id: record.id, closedAt: record.closedAt ?? record.lastSeenAt, lastSeenAt: record.lastSeenAt, calls: record.calls })

  const write = (event: SessionEvent) => (event._tag === 'opened' ? opened(event.record) : closed(event.record))

  const subscribe = (registry: ConnectionRegistry) =>
    Effect.gen(function* () {
      const unsubscribeOpened = registry.subscribeOpened(record => void Queue.offerUnsafe(queue, { _tag: 'opened', record }))
      const unsubscribeClosed = registry.subscribeClosed(record => void Queue.offerUnsafe(queue, { _tag: 'closed', record }))
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsubscribeOpened()
          unsubscribeClosed()
        }),
      )
      // A broken database must not silence the plugin for good: one warning with its hint per failed row, then the next.
      const drain = Effect.forever(
        Queue.take(queue).pipe(
          Effect.flatMap(event =>
            write(event).pipe(Effect.catchTag('ServerClientsStorageFailure', error => Effect.logWarning(`${error.message} ${error.hint}`))),
          ),
        ),
      )
      yield* Effect.forkScoped(drain)
    })

  return { subscribe }
}

const DeviceRevokeFailure = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String, hint: Schema.optionalKey(Schema.String) }))

/** Ending or revoking someone's access is a person's decision: an agent or a service asking is refused, never queued. */
const personOnly = Effect.fn('clients caller check')(function* (options: { readonly session: string; readonly action: string }) {
  const caller = (yield* CurrentInvocation).participant
  if (Participants.actsAsPerson(caller)) return
  return yield* new ClientActionRefused({
    session: options.session,
    reason: 'not-a-person',
    message: `${caller.kind} "${caller.id}" cannot ${options.action} a client of this server`,
    hint: 'Only a person ends or revokes a connection: ask a person to do it from the Clients panel or with notre clients.',
  })
})

/**
 * The names sessions gave themselves, read from SQLite with the first view rather than at boot (a server nobody asks
 * keeps no table), then held in memory: every view reads it, a rename writes through.
 */
const makeNames = Effect.fn('clients names open')(function* (store: SessionStore) {
  const held = yield* Ref.make<Names | null>(null)

  const current = Effect.gen(function* () {
    const known = yield* Ref.get(held)
    if (known !== null) return known
    // A name is a label: an unreadable table shows what the clients report, and the next rename says why it failed.
    const read: Names = yield* store.names().pipe(Effect.orElseSucceed(() => new Map()))
    return yield* Ref.modify(held, now => [now ?? read, now ?? read])
  })
  const set = (options: { readonly key: string; readonly name: string | null }) =>
    Effect.flatMap(current, () =>
      Ref.update(held, now => {
        const next = new Map(now ?? [])
        if (options.name === null) next.delete(options.key)
        else next.set(options.key, options.name)
        return next
      }),
    )
  return { current, set }
})

type NamesHolder = Effect.Success<ReturnType<typeof makeNames>>

/** The `clients.*` actions over this process's registry; a process that serves nothing refuses them with where to go. */
const clientActions = (options: {
  readonly registry: ConnectionRegistry | undefined
  readonly store: SessionStore
  readonly names: NamesHolder | undefined
}) => {
  const openSession = (session: string) =>
    Effect.gen(function* () {
      if (options.registry === undefined)
        return yield* new ClientActionRefused({ session, reason: 'not-serving', message: 'no server runs in this process', hint: notServingHint })
      const record = options.registry.snapshot().find(each => each.id === session)
      if (record === undefined)
        return yield* new ClientActionRefused({
          session,
          reason: 'not-connected',
          message: `no open session ${session}`,
          hint: 'It may have closed already: notre server clients lists the sessions open now.',
        })

      return { registry: options.registry, record }
    })

  const disconnect = (input: typeof clientsDisconnect.input.Type) =>
    Effect.gen(function* () {
      yield* personOnly({ session: input.session, action: 'disconnect' })
      const open = yield* openSession(input.session)
      if (open.registry.disconnect(input.session)) return { session: input.session, disconnected: true }
      return yield* new ClientActionRefused({
        session: input.session,
        reason: 'not-connected',
        message: `${input.session} is an HTTP client: it holds no connection to end`,
        hint: 'Its next call opens it again; revoke the credential it calls with to keep it out.',
      })
    })

  /** A delegated revoke's refusal, in the delegate's own words when it gave some. */
  const delegated = (options: { readonly session: string; readonly operation: string; readonly hint: string; readonly input: unknown }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* kernel.invokeEncoded(options.operation, options.input).pipe(
        Effect.mapError(error => {
          const inner = DeviceRevokeFailure('error' in error ? error.error : error)
          return new ClientActionRefused({
            session: options.session,
            reason: 'revoke-failed',
            message: Option.match(inner, { onNone: () => `${options.operation} failed (${error._tag})`, onSome: each => each.message }),
            hint: Option.match(inner, { onNone: () => options.hint, onSome: each => each.hint ?? options.hint }),
          })
        }),
      )
    })

  /** Whether an operation is loaded, so a missing plugin is named instead of failing as an unknown operation. */
  const loaded = (operation: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel

      return Option.isSome(yield* Effect.option(kernel.operation(operation)))
    })

  /** What revoking a session ends: the paired device behind a relay channel, or the browser login behind a token. */
  const targetOf = (record: SessionRecord) => {
    const address = record.remoteAddress ?? ''
    if (record.via === 'device' && address.startsWith('relay:')) return { kind: 'device' as const, target: address.slice('relay:'.length) }
    if (record.login !== null) return { kind: 'login' as const, target: record.login }
    return undefined
  }

  const revoke = (input: typeof clientsRevoke.input.Type) =>
    Effect.gen(function* () {
      yield* personOnly({ session: input.session, action: 'revoke' })
      const open = yield* openSession(input.session)
      const found = targetOf(open.record)
      if (found === undefined)
        return yield* new ClientActionRefused({
          session: input.session,
          reason: 'not-revocable',
          message: `${input.session} connects with a server token, not as a paired device or a browser sign-in`,
          hint: 'Disconnect it instead, or remove the token it uses from server.tokens.',
        })
      const answer = { session: input.session, kind: found.kind, target: found.target }
      if (found.kind === 'login' && input.self !== true) {
        const correlationId = (yield* CurrentInvocation).correlationId
        const caller = open.registry.snapshot().find(record => selfOf(record, correlationId))
        if (caller?.login === found.target)
          return yield* new ClientActionRefused({
            session: input.session,
            reason: 'current-browser',
            message: 'this is the browser you are using: revoking its sign-in signs it out',
            hint: 'Pass self: true (notre clients revoke --self true) to sign this browser out, or revoke it from another one.',
          })
      }
      if (input.confirm !== true) return { ...answer, revoked: false }
      if (found.kind === 'device') {
        if (!(yield* loaded('devices.revoke')))
          return yield* new ClientActionRefused({
            session: input.session,
            reason: 'no-devices',
            message: 'devices.revoke is not loaded, so no device can be revoked here',
            hint: 'Enable the relay plugin (notre plugins enable relay), then revoke again.',
          })
        yield* delegated({
          session: input.session,
          operation: 'devices.revoke',
          input: { id: found.target, confirm: true },
          hint: 'notre devices list shows the paired devices; revoke it there.',
        })
        return { ...answer, revoked: true }
      }
      if (!(yield* loaded('web.revoke')))
        return yield* new ClientActionRefused({
          session: input.session,
          reason: 'no-logins',
          message: 'web.revoke is not loaded, so no browser sign-in can be revoked here',
          hint: 'Enable the web-auth plugin (notre plugins enable web-auth), then revoke again.',
        })
      yield* delegated({
        session: input.session,
        operation: 'web.revoke',
        input: { id: found.target, confirm: true },
        hint: 'notre web sessions lists the browser sign-ins; revoke it there.',
      })

      return { ...answer, revoked: true }
    })

  const rename = (input: typeof clientsRename.input.Type) =>
    Effect.gen(function* () {
      const correlationId = (yield* CurrentInvocation).correlationId
      if (options.registry === undefined || options.names === undefined)
        return yield* new ClientActionRefused({ session: '', reason: 'not-serving', message: 'no server runs in this process', hint: notServingHint })
      const records = options.registry.snapshot()
      const record = records.find(each => selfOf(each, correlationId))
      if (record === undefined)
        return yield* new ClientActionRefused({
          session: '',
          reason: 'not-connected',
          message: 'this call comes from no session this server tracks',
          hint: 'Rename from the page or the notre that is connected to this server: its clients popover, or notre clients rename <name> --remote-url <address>.',
        })
      const typed = input.name?.trim() ?? ''
      const name = typed === '' ? null : typed
      const kept = keptKeyOf(record)
      if (kept !== undefined) yield* options.store.setName({ key: kept, name, at: yield* Clock.currentTimeMillis })
      yield* options.names.set({ key: keyOf(record), name })

      return { session: record.id, name, kept: kept !== undefined }
    })

  return [
    contribute(clientsDisconnect).impl({ name: 'registry', strength: 'default', run: disconnect }),
    contribute(clientsRevoke).impl({ name: 'registry', strength: 'default', run: revoke }),
    contribute(clientsRename).impl({ name: 'registry', strength: 'default', run: rename }),
    // A revoked login's sockets would only be refused on their next call; closing them before the revoke answers pushes
    // the sign-out to its tabs at once, whoever revoked it (notre web revoke, Settings, clients.revoke).
    whenLoaded(
      contribute(webRevoke).finalize({
        name: 'close-revoked-login',
        map: (output, input) =>
          Effect.sync(() => {
            const registry = options.registry
            if (registry !== undefined) for (const record of registry.snapshot()) if (record.login === input.id) registry.disconnect(record.id)
            return output
          }),
      }),
    ),
    whenLoaded(
      contribute(webGuestRevoke).finalize({
        name: 'close-revoked-guests',
        map: (output, input) =>
          Effect.sync(() => {
            const registry = options.registry
            if (registry !== undefined)
              for (const record of registry.snapshot()) if (record.participant.id.startsWith(`${input.prefix}:`)) registry.disconnect(record.id)
            return output
          }),
      }),
    ),
    // One guest removed from a link for anyone (D86): only that guest's sockets close; the link's other guests stay.
    whenLoaded(
      contribute(webGuestRemove).finalize({
        name: 'close-removed-guest',
        map: (output, input) =>
          Effect.sync(() => {
            const registry = options.registry
            if (registry !== undefined)
              for (const record of registry.snapshot()) if (record.participant.id === input.participant) registry.disconnect(record.id)
            return output
          }),
      }),
    ),
  ]
}

const exposures = exposeTools({
  name: 'server-clients',
  entries: [
    {
      _tag: 'Tool',
      operation: serverClients.id,
      title: 'Who is connected to this server',
      cli: { path: ['server', 'clients'], positional: [], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          { when: 'hint', lines: ['{hint}'] },
          '{clients|count} connected[[ · {remote} remote]][[ · {activeTurns} running]]',
          {
            each: 'clients',
            lines: [
              '{id} · {participant.id} · {transport} via {via}[[ · {client.name}]][[ · {remoteAddress}]][[ · {inFlight|count} in flight]][[ · {self|yes:this session}]]',
            ],
            empty: 'Nobody is connected.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: serverHistory.id,
      title: 'Past client sessions of this server',
      cli: { path: ['server', 'history'], positional: [], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          '{sessions|count} sessions',
          {
            each: 'sessions',
            lines: [
              '{id} · {participant.id} · {transport} via {via}[[ · {client.name}]] · calls {calls} · opened {openedAt|time}[[ · closed {closedAt|time}]]',
            ],
            empty: 'No session recorded yet.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: clientsDisconnect.id,
      title: 'Disconnect a client of this server',
      cli: { path: ['clients', 'disconnect'], positional: ['session'], capabilities: [] },
      render: { _tag: 'Text', lines: ['Disconnected {session}. It may dial again; notre clients revoke {session} keeps a paired device out.'] },
    },
    {
      _tag: 'Tool',
      operation: clientsRevoke.id,
      title: 'Revoke the device or browser sign-in behind a session',
      cli: { path: ['clients', 'revoke'], positional: ['session'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          '{revoked|yes:Revoked }{revoked|no:Would revoke }{kind} {target} ({session})',
          { when: '{revoked|no:x}', lines: ['Nothing changed: add --confirm true to revoke it.'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: clientsRename.id,
      title: 'Rename this browser or device on this server',
      cli: { path: ['clients', 'rename'], positional: ['name'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          '[[Named {session} “{name}”]]{name|no:Cleared the name of {session}}',
          { when: '{kept|no:x}', lines: ['A server-token session keeps it until it closes.'] },
        ],
      },
    },
    {
      _tag: 'Internal',
      operation: serverActivity.id,
      reason: 'subscription: tools are unary calls; follow it with `notre ops watch server.activity`',
    },
  ],
})

/** The three reads over one registry (when this process serves) and one session table. */
export const makeServerClientsPlugin = (options: ServerClientsOptions = {}) =>
  definePlugin({
    id: 'server-clients',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = settingsOf(yield* Schema.decodeUnknownEffect(ServerClientsOptions)(options))
      const registry = yield* Effect.serviceOption(ServerConnections)
      // The chip is the phone's read of the same answer (a panel needs the layout); both hide themselves when the
      // caller lacks @admin or this process serves no server, so the status bar never shows an error.
      const ui = settings.panel ? [contributeUi({ plugin: 'server-clients', entries: [clientsChip, clientsPanel] })] : []
      const handle = yield* KernelHandle
      const sql = yield* SqlClient.SqlClient
      const store = yield* makeSessionStore(sql)

      const history = (input: typeof serverHistory.input.Type) =>
        Effect.map(store.history({ limit: input.limit ?? 50, participant: input.participant }), sessions => ({ sessions }))

      if (Option.isNone(registry)) {
        return [
          contribute(serverClients).impl({ name: 'registry', strength: 'default', run: () => Effect.succeed(notServingView) }),
          contribute(serverActivity).impl({ name: 'registry', strength: 'default', run: () => Stream.make(notServingView) }),
          contribute(serverHistory).impl({ name: 'registry', strength: 'default', run: history }),
          ...clientActions({ registry: undefined, store, names: undefined }),
          ...sessionActivity,
          whenLoaded(exposures),
          ...ui,
        ]
      }

      // A row left open by a crashed server would read as live: close them once, when this process starts serving.
      yield* store.closeDangling(yield* Clock.currentTimeMillis)
      const queue = yield* Queue.sliding<SessionEvent>(queueCapacity)
      const lastPrune = yield* Ref.make(Number.NEGATIVE_INFINITY)
      yield* makeWriter({ settings, store, handle, queue, lastPrune }).subscribe(registry.value)
      const names = yield* makeNames(store)

      const activity = (input: typeof serverActivity.input.Type) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const correlationId = (yield* CurrentInvocation).correlationId
            const known = yield* Ref.make<ReadonlyMap<string, string | null>>(new Map())
            const sent = yield* Ref.make('')

            const titled = Effect.gen(function* () {
              const view = viewOf(registry.value, correlationId, yield* names.current)

              return { ...view, threadTitles: yield* titlesOf({ handle, clients: view.clients, known }) }
            })
            // What a follower without calls draws: who is connected, under which name, and how many turns run.
            const shapeOf = (view: ReturnType<typeof viewOf>) =>
              JSON.stringify([view.activeTurns, view.remote, view.clients.map(client => [client.id, client.name ?? null])])
            // A change that is only a call start or end is skipped before its titles are read.
            const changed = Effect.gen(function* () {
              if (input.calls !== false) return true
              const shape = shapeOf(viewOf(registry.value, correlationId, yield* names.current))
              const previous = yield* Ref.getAndSet(sent, shape)

              return previous !== shape
            })
            const first = Effect.tap(titled, view => Ref.set(sent, shapeOf(view)))
            const updates = Stream.merge(registry.value.changes, renamesOf({ handle, known })).pipe(
              // The changes are a signal, not a log: keep only the newest and read the registry at most four times a
              // second, before the shape check, so a burst of call starts and ends costs one read, not one per call.
              // Shape, not enforce: the latest state always arrives.
              Stream.buffer({ capacity: 1, strategy: 'sliding' }),
              Stream.throttle({
                cost: batch => batch.length,
                units: 1,
                duration: Duration.millis(settings.activityThrottleMillis),
                strategy: 'shape',
              }),
              Stream.filterEffect(() => changed),
              Stream.mapEffect(() => titled),
            )
            return Stream.concat(Stream.fromEffect(first), updates)
          }),
        )

      return [
        contribute(serverClients).impl({
          name: 'registry',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const view = viewOf(registry.value, (yield* CurrentInvocation).correlationId, yield* names.current)
              const known = yield* Ref.make<ReadonlyMap<string, string | null>>(new Map())

              return { ...view, threadTitles: yield* titlesOf({ handle, clients: view.clients, known }) }
            }),
        }),
        contribute(serverActivity).impl({ name: 'registry', strength: 'default', run: activity }),
        contribute(serverHistory).impl({ name: 'registry', strength: 'default', run: history }),
        ...clientActions({ registry: registry.value, store, names }),
        ...sessionActivity,
        whenLoaded(exposures),
        ...ui,
      ]
    }),
  })
