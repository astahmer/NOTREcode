import { sameToken } from '@notrecode/runtime-contracts/tokens'
import { Clock, Effect, Redacted, Ref, Schema } from 'effect'
import type { RoutedIdentity } from './relay.ts'
import { decodeRelayEvent, decodeRelayRequest, encodeRelayEvent, placeOfEvent, type RelayEvent, type RelayPlatform } from './relay-wire.ts'
import { Router, type RouterSql } from './router.ts'

/**
 * The relay route a server serves when it hears the platform for several servers: Discord's Gateway holder (M60, D146
 * PROPOSED) and, since M66, the server behind Slack's one Request URL. Both answer the Cloudflare Worker's protocol
 * (`apps/chat-bridge-worker/src/object.ts`'s `fetch`) from the same router, so a peer pulls either without knowing which.
 */

/**
 * One request another server sent the relay route (`HubRequest` of `@notrecode/chat-bridge/contracts`): `path` is
 * relative to the route (`/relay`, `/relay/events`, `/relay/status`), the bearer token is checked here.
 */
interface HubRequest {
  readonly method: string
  readonly path: string
  readonly query: Readonly<Record<string, string>>
  readonly authorization?: string | undefined
  readonly body: string
}

/** What the relay route answers (`HubAnswer` of `@notrecode/chat-bridge/contracts`). */
interface HubAnswer {
  readonly status: number
  readonly body: string
  readonly contentType: 'application/json' | 'text/plain'
}

/** The router's SQLite, with a transaction so a route and its enqueue land together (`@notrecode/storage/sync-sqlite`). */
type HubSql = RouterSql & { readonly transaction: <A>(body: () => A) => A }

export interface HubOptions {
  readonly sql: HubSql
  /** This server, as the router names it among the others. */
  readonly server: RoutedIdentity
  /** The relay token the other servers present, `secret:CHAT_BRIDGE_RELAY_TOKEN`, as they would to the Worker. */
  readonly token: Redacted.Redacted<string>
  /** How long an offline server's conversation waits before it moves to an available one; 0 (the default) never moves it. */
  readonly failoverMs?: number | undefined
  /** How long after its last pull another server counts as available; fifteen seconds by default. */
  readonly presenceMs?: number | undefined
  /** How often failover is checked and this server's own held events are handled; a second by default. */
  readonly tickMs?: number | undefined
}

/** The router's file could not be read or written: the event is handled here instead, so nothing is lost. */
class HubStoreFailed extends Schema.TaggedError<HubStoreFailed>()('HubStoreFailed', { message: Schema.String, hint: Schema.String }) {}

/**
 * The others reach a hub by HTTP pull only, every two seconds (no socket here): fifteen seconds of silence is seven
 * missed pulls, so a server that stopped is seen as offline in seconds rather than the Worker's minute, which also counts
 * a socket's quiet as presence.
 */
export const pullPresenceMs = 15_000

/** What the relay answers besides a pull: a refusal with its repair, an acknowledgement, or `/relay/status`. */
type RelayAnswer =
  | { readonly message: string; readonly hint?: string }
  | { readonly ok: true }
  | {
      readonly servers: number
      readonly pending: number
      readonly places: ReadonlyArray<{ readonly place: string; readonly guild: string }>
      readonly routed: ReturnType<typeof Router.servers>
    }

const json = (status: number, value: RelayAnswer): HubAnswer => ({ status, body: JSON.stringify(value), contentType: 'application/json' })

/** One router call in a transaction; a failure carries its repair and leaves the event to be handled locally. */
const hubStore =
  (sql: HubSql) =>
  <A>(body: () => A) =>
    Effect.try({
      try: () => sql.transaction(body),
      catch: cause =>
        new HubStoreFailed({
          message: `the chat-bridge router could not use its SQLite file: ${cause instanceof Error ? cause.message : String(cause)}`,
          hint: 'Check that the installation home is writable, then restart `notre serve`.',
        }),
    })

/** The servers available now: those that pulled within the presence window, and this one. */
const onlineAt = (input: { readonly sql: HubSql; readonly self: string; readonly presenceMs: number }) => (at: number) =>
  hubStore(input.sql)(() => new Set([...Router.recent(input.sql, at - input.presenceMs), input.self]))

/** One relay request from another server, answered as the Worker answers it. */
const serveRelay =
  (input: {
    readonly options: HubOptions
    /** True while this server hears the platform; a standby server answers 503, so the others retry instead of pulling nothing. */
    readonly active: Ref.Ref<boolean>
    /** Why this server answers 503 while it is not active, in the platform's words. */
    readonly inactive: string
    /** The answer to an interaction this server acknowledged, from the server that owns its place. */
    readonly answer: (id: string, text: string, update: boolean) => Effect.Effect<void>
    /** Listen in one more Discord server another server watches in; a Slack hub has one workspace and nothing to do. */
    readonly admit: (guild: string) => Effect.Effect<void>
    /**
     * The platform of a place a peer watches or an event is held for, given what the peer or the event named (M70, D166
     * PROPOSED): its router key, and whether a Discord server is admitted for it. A Discord-only hub answers Discord.
     */
    readonly platformOf?: (place: string, named: RelayPlatform | undefined) => RelayPlatform
    /** Whether every event names its platform (a hub routing several), or only Slack's (Discord's stay as the Worker sends them). */
    readonly tagAll?: boolean
  }) =>
  (request: HubRequest): Effect.Effect<HubAnswer> =>
    Effect.gen(function* () {
      const { sql } = input.options
      const self = input.options.server.id
      const store = hubStore(sql)
      const platformOf = input.platformOf ?? ((_place: string, named: RelayPlatform | undefined) => named ?? 'discord')
      const tagged = (event: RelayEvent): RelayEvent => {
        const platform = platformOf(placeOfEvent(event), event.platform)
        return platform === 'slack' || input.tagAll === true ? { ...event, platform } : event
      }
      const given = request.authorization?.startsWith('Bearer ') === true ? request.authorization.slice('Bearer '.length) : ''
      if (!sameToken(given, Redacted.value(input.options.token)))
        return json(401, { message: 'the relay token was refused; store the same value as secret:CHAT_BRIDGE_RELAY_TOKEN on both servers' })
      if (!(yield* Ref.get(input.active))) return json(503, { message: input.inactive })
      if (request.path === '/relay/socket') return json(426, { message: 'this relay answers HTTP pulls only: GET /relay/events' })
      const at = yield* Clock.currentTimeMillis
      if (request.path === '/relay/events' && request.method === 'GET') {
        const peer = request.query['server'] ?? ''
        if (peer === '' || peer === self) return json(400, { message: 'name this server with ?server=<id>: set chat-bridge.routing to routed on it' })
        const read = Number(request.query['after'] ?? '0')
        const pulled = yield* store(() => {
          Router.seen(sql, { server: peer, now: at })
          return {
            events: Router.events(sql, { server: peer, after: Number.isFinite(read) ? read : 0 }),
            moved: Router.released(sql, peer).map(Router.placeOfKey),
          }
        })
        const events = pulled.events.flatMap(row => {
          const event = decodeRelayEvent(row.body)
          return event._tag === 'None' ? [] : [encodeRelayEvent({ ...tagged(event.value), seq: row.seq })]
        })
        const tail = pulled.moved.length === 0 ? '' : `,"moved":${JSON.stringify(pulled.moved)}`
        return { status: 200, body: `{"events":[${events.join(',')}]${tail}}`, contentType: 'application/json' } satisfies HubAnswer
      }
      if (request.path === '/relay/status' && request.method === 'GET') {
        const online = yield* onlineAt({ sql, self, presenceMs: input.options.presenceMs ?? pullPresenceMs })(at)
        const status = yield* store(() => ({ routed: Router.servers(sql, online), places: Router.polled(sql) }))
        return json(200, {
          servers: status.routed.filter(each => each.online && each.server !== self).length,
          pending: status.routed.reduce((sum, each) => sum + each.pending, 0),
          places: status.places.map(each => ({ place: Router.placeOfKey(each.place), guild: each.guild })),
          routed: status.routed,
        })
      }
      if (request.path !== '/relay' || request.method !== 'POST') return json(404, { message: 'not found' })
      const decoded = decodeRelayRequest(request.body)
      if (decoded._tag === 'None' || decoded.value._tag === 'Hello')
        return json(400, { message: 'send one relay request: Ack, Answer, Update, Watch, Choices or Touch' })
      const relayed = decoded.value
      if (relayed._tag === 'Ack') {
        if (relayed.server === undefined || relayed.server === self) return json(400, { message: 'an Ack names its server' })
        const peer = relayed.server
        yield* store(() => {
          Router.seen(sql, { server: peer, now: at })
          Router.ack(sql, { server: peer, seq: relayed.seq })
        })
      }
      if (relayed._tag === 'Watch') {
        if (relayed.server === undefined || relayed.server === self)
          return json(400, { message: 'name this server: set chat-bridge.routing to routed on it, the hub routes only named servers' })
        const peer = relayed.server
        const places = relayed.places.map(each => ({ ...each, platform: platformOf(each.place, each.platform) }))
        yield* store(() => {
          Router.watch(sql, {
            server: peer,
            priority: relayed.priority ?? 0,
            places: places.map(each => ({ place: Router.keyOf(each.platform, each.place), guild: each.guild, kind: each.kind ?? 'mirror' })),
            now: at,
          })
          Router.seen(sql, { server: peer, now: at })
        })
        // Only a Discord server is joined: a Slack workspace is the one the app is installed in.
        const guilds = new Set(places.filter(each => each.platform === 'discord').map(each => each.guild))
        yield* Effect.forEach(guilds, input.admit, { discard: true })
      }
      if (relayed._tag === 'Answer' || relayed._tag === 'Update') yield* input.answer(relayed.id, relayed.text, relayed._tag === 'Update')

      return json(200, { ok: true })
    }).pipe(Effect.catchTag('HubStoreFailed', error => Effect.succeed(json(500, { message: error.message, hint: error.hint }))))

/** The relay route a hub serves, and the router calls it shares with the hub's own loop. */
export class RelayRoute {
  static readonly store = hubStore
  static readonly onlineAt = onlineAt
  static readonly serve = serveRelay
}
