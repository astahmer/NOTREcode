import type {
  DurableObjectNamespace,
  DurableObjectState,
  Response as WorkerResponse,
  WebSocket as WorkerWebSocket,
  WebSocketPair as WorkerWebSocketPair,
} from '@cloudflare/workers-types'
import { Clock, Effect, ManagedRuntime, Match, Redacted, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { answerInteraction, discordApi, pageSize, postMessage, readPage } from './discord.ts'
import { routeInteraction } from './interactions.ts'
import { Router } from './router.ts'
import { Cadence, defaultSchedule, type PlaceState, PollSchedule } from './schedule.ts'
import { sameSecret } from './secret.ts'
import {
  decodeRelayEvent,
  decodeRelayRequest,
  encodeRelayEvent,
  encodeRelayWelcome,
  type RelayEvent,
  type RelayRequest,
  type WatchedPlace,
} from '@notrecode/chat-discord/relay-wire'

/** The Durable Object's callbacks are sync: they read Effect's default clock, the one `Clock.currentTimeMillis` yields. */
const currentTimeMillis = (): number => Clock.Clock.defaultValue().currentTimeMillisUnsafe()

// workerd globals, typed by @cloudflare/workers-types; `declare` emits nothing, so the bundle imports nothing for them.
declare const WebSocketPair: typeof WorkerWebSocketPair
declare const Response: typeof WorkerResponse

/** The Worker's bindings: Discord credentials and the relay token are secrets (`wrangler secret put`), the rest vars. */
export interface ChatBridgeEnv {
  readonly BRIDGE: DurableObjectNamespace
  readonly DISCORD_BOT_TOKEN?: string
  readonly DISCORD_PUBLIC_KEY?: string
  readonly DISCORD_APPLICATION_ID?: string
  readonly RELAY_TOKEN?: string
  /** Discord's REST root; tests point it at a loopback fixture. */
  readonly DISCORD_API_BASE?: string
  readonly POLL_ACTIVE_MS?: string
  readonly POLL_IDLE_MS?: string
  readonly POLL_ACTIVE_WINDOW_MS?: string
  readonly POLL_MAX_PER_TICK?: string
  /**
   * How long a routed conversation's messages may wait for its offline server before it moves to another available
   * server (M50, D127 PROPOSED). Unset or 0: never, as before; a server built before M50 would not adopt it.
   */
  readonly ROUTED_FAILOVER_MS?: string
}

/** Interaction tokens live 15 minutes on Discord's side; one never leaves the object, and is forgotten after that. */
const interactionLifetimeMs = 15 * 60_000

/** Undelivered events kept while the server is away; older ones are dropped and counted, never silently. */
const outboxLimit = 5_000

/** A routed server pulling over HTTP counts as available this long after its last request (its pulls are seconds apart). */
const pullPresenceMs = 60_000

/** What the chat reads once while a routed server is away (M45, D117): the message is kept, not lost. */
const waitingLine = 'A message is waiting here: the NOTREcode server that holds this conversation is offline. It gets the message as soon as it is back.'

/** What the chat reads once when its conversation moves to another server (M50, D127): who answers changed, not where. */
const movedLine =
  'This conversation moved to another NOTREcode server: the one that held it stayed offline. New messages here, and the ones waiting, go to the new one; earlier history stays with the old one.'

/** Where an event happened: its place is what decides who gets it. */
const placeOf = (event: RelayEvent) =>
  Match.valueTags(event, { Message: each => each.message.place, Command: each => each.command.place, Component: each => each.component.place })

/**
 * An event in a moved conversation says so: a person's message with the thread's link, so the new server adopts the
 * thread; a slash command or a button press with a flag, so the new server answers why it cannot act yet.
 */
const handedOver = (event: RelayEvent): RelayEvent =>
  Match.valueTags(event, {
    Message: each => ({
      ...each,
      message: { ...each.message, moved: { url: `https://discord.com/channels/${each.message.guild}/${each.message.place}` } },
    }),
    Command: each => ({ ...each, command: { ...each.command, moved: true } }),
    Component: each => ({ ...each, component: { ...each.component, moved: true } }),
  })

const PlaceRow = Schema.Struct({
  place: Schema.String,
  guild: Schema.String,
  cursor: Schema.NullOr(Schema.String),
  last_activity_at: Schema.NullOr(Schema.Number),
  empty_polls: Schema.Number,
  due_at: Schema.Number,
  blocked_until: Schema.Number,
  problem: Schema.NullOr(Schema.String),
})
const decodePlaceRows = Schema.decodeUnknownSync(Schema.Array(PlaceRow))
const decodeOutboxRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ seq: Schema.Number, body: Schema.String })))
const decodeMetaRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ value: Schema.String })))
const decodeInteractionRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ token: Schema.String, kind: Schema.Literals(['command', 'component']) })))
const decodeChoices = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const decodeSchedule = Schema.decodeUnknownSync(PollSchedule)
const decodeSocketState = Schema.decodeUnknownOption(Schema.Struct({ authed: Schema.Boolean, server: Schema.optionalKey(Schema.String) }))

/** Where the last broadcast stopped in each outbox: the legacy one and the routed servers' one. */
interface Seqs {
  readonly legacy: number
  readonly routed: number
}

const numberVar = (value: string | undefined, fallback: number) => (value === undefined || value === '' ? fallback : Number(value))

const runtime = ManagedRuntime.make(FetchHttpClient.layer)

/**
 * One object per bot. It reads each watched place's history on an adaptive alarm, receives Discord's signed HTTP
 * interactions from the Worker, and keeps an outbox the owner's NOTREcode server drains over a hibernatable WebSocket (or
 * HTTP pulls). It holds no Gateway socket, so between alarms and requests it is evicted and billed nothing.
 */
export class ChatBridgeObject {
  readonly #state: DurableObjectState
  readonly #env: ChatBridgeEnv
  readonly #schedule: PollSchedule
  /**
   * Next read per place, in memory only: writing it on every poll would cost a SQLite row per read. After an eviction
   * the stored (older) due time applies, which only means one early read.
   */
  readonly #dueAt = new Map<string, number>()

  constructor(state: DurableObjectState, env: ChatBridgeEnv) {
    this.#state = state
    this.#env = env
    this.#schedule = decodeSchedule({
      activeMs: numberVar(env.POLL_ACTIVE_MS, defaultSchedule.activeMs),
      idleMs: numberVar(env.POLL_IDLE_MS, defaultSchedule.idleMs),
      activeWindowMs: numberVar(env.POLL_ACTIVE_WINDOW_MS, defaultSchedule.activeWindowMs),
      maxPollsPerTick: numberVar(env.POLL_MAX_PER_TICK, defaultSchedule.maxPollsPerTick),
    })
    const sql = state.storage.sql
    sql.exec(`CREATE TABLE IF NOT EXISTS places (
      place TEXT PRIMARY KEY, guild TEXT NOT NULL, cursor TEXT, last_activity_at INTEGER, empty_polls INTEGER NOT NULL,
      due_at INTEGER NOT NULL, blocked_until INTEGER NOT NULL, problem TEXT)`)
    sql.exec('CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, body TEXT NOT NULL)')
    sql.exec('CREATE TABLE IF NOT EXISTS interactions (id TEXT PRIMARY KEY, token TEXT NOT NULL, kind TEXT NOT NULL, expires_at INTEGER NOT NULL)')
    sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    Router.migrate(sql)
  }

  get #api() {
    return this.#env.DISCORD_API_BASE ?? discordApi
  }

  #meta(key: string) {
    return decodeMetaRows(this.#state.storage.sql.exec('SELECT value FROM meta WHERE key = ?', key).toArray())[0]?.value
  }

  #setMeta(key: string, value: string) {
    this.#state.storage.sql.exec('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value)
  }

  #places(): ReadonlyArray<PlaceState & { readonly problem: string | null }> {
    return decodePlaceRows(this.#state.storage.sql.exec('SELECT * FROM places').toArray()).map(row => ({
      place: row.place,
      guild: row.guild,
      cursor: row.cursor,
      lastActivityAt: row.last_activity_at,
      emptyPolls: row.empty_polls,
      dueAt: this.#dueAt.get(row.place) ?? row.due_at,
      blockedUntil: row.blocked_until,
      problem: row.problem,
    }))
  }

  /** Stores a place; when only its due time changed against `previous`, it is kept in memory and nothing is written. */
  #savePlace(state: PlaceState, problem: string | null, previous?: PlaceState & { readonly problem: string | null }) {
    this.#dueAt.set(state.place, state.dueAt)
    const unchanged =
      previous !== undefined &&
      previous.guild === state.guild &&
      previous.cursor === state.cursor &&
      previous.lastActivityAt === state.lastActivityAt &&
      previous.emptyPolls === state.emptyPolls &&
      previous.blockedUntil === state.blockedUntil &&
      previous.problem === problem
    if (unchanged) return
    this.#state.storage.sql.exec(
      `INSERT INTO places (place, guild, cursor, last_activity_at, empty_polls, due_at, blocked_until, problem) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (place) DO UPDATE SET guild = excluded.guild, cursor = excluded.cursor, last_activity_at = excluded.last_activity_at,
       empty_polls = excluded.empty_polls, due_at = excluded.due_at, blocked_until = excluded.blocked_until, problem = excluded.problem`,
      state.place,
      state.guild,
      state.cursor,
      state.lastActivityAt,
      state.emptyPolls,
      state.dueAt,
      state.blockedUntil,
      problem,
    )
  }

  /** Appends one event under its unique key (message or interaction id); a key already queued is not queued twice. */
  #enqueue(key: string, event: RelayEvent) {
    const sql = this.#state.storage.sql
    sql.exec('INSERT OR IGNORE INTO outbox (key, body) VALUES (?, ?)', key, encodeRelayEvent(event))
    const overflow = sql.exec('SELECT seq FROM outbox ORDER BY seq DESC LIMIT -1 OFFSET ?', outboxLimit).toArray().length
    if (overflow > 0) {
      sql.exec('DELETE FROM outbox WHERE seq IN (SELECT seq FROM outbox ORDER BY seq ASC LIMIT ?)', overflow)
      this.#setMeta('dropped', String(Number(this.#meta('dropped') ?? '0') + overflow))
    }
  }

  #events(after: number): ReadonlyArray<string> {
    return decodeOutboxRows(this.#state.storage.sql.exec('SELECT seq, body FROM outbox WHERE seq > ? ORDER BY seq', after).toArray()).flatMap(row => {
      // Stored with `seq: 0`: the row's own seq is only known once it is inserted.
      const event = decodeRelayEvent(row.body)
      return event._tag === 'None' ? [] : [encodeRelayEvent({ ...event.value, seq: row.seq })]
    })
  }

  /** One routed server's held events, stamped with their seq like the legacy outbox's. */
  #routedEvents(server: string, after: number): ReadonlyArray<string> {
    return Router.events(this.#state.storage.sql, { server, after }).flatMap(row => {
      const event = decodeRelayEvent(row.body)
      return event._tag === 'None' ? [] : [encodeRelayEvent({ ...event.value, seq: row.seq })]
    })
  }

  /** Pushes what was queued since `after`: a lock-path socket gets the legacy outbox, a routed one only its own events. */
  #broadcast(after: Seqs) {
    const legacy = this.#events(after.legacy)
    const routed = new Map<string, ReadonlyArray<string>>()
    for (const socket of this.#state.getWebSockets()) {
      const state = decodeSocketState(socket.deserializeAttachment())
      if (state._tag === 'None' || !state.value.authed) continue
      const server = state.value.server
      if (server === undefined) {
        for (const event of legacy) quietly(() => socket.send(event))
        continue
      }
      const events = routed.get(server) ?? this.#routedEvents(server, after.routed)
      routed.set(server, events)
      for (const event of events) quietly(() => socket.send(event))
    }
  }

  #lastSeq(): Seqs {
    const legacy = Number(this.#state.storage.sql.exec('SELECT COALESCE(MAX(seq), 0) AS seq FROM outbox').one()['seq'] ?? 0)
    return { legacy, routed: Router.lastSeq(this.#state.storage.sql) }
  }

  /** The routed servers reachable now: an open socket that named its server, or an HTTP pull in the last minute. */
  #online(): ReadonlySet<string> {
    const online = new Set(Router.recent(this.#state.storage.sql, currentTimeMillis() - pullPresenceMs))
    for (const socket of this.#state.getWebSockets()) {
      const state = decodeSocketState(socket.deserializeAttachment())
      if (state._tag === 'Some' && state.value.authed && state.value.server !== undefined) online.add(state.value.server)
    }
    return online
  }

  /**
   * Queues one event where the router sends it: the legacy outbox, or a routed server's own. Answers the place whose
   * waiting line is due: its server is offline and the chat has not been told yet in this outage.
   */
  #deliver(input: {
    readonly key: string
    readonly place: string
    readonly event: RelayEvent
    readonly online: ReadonlySet<string>
    readonly announce: boolean
  }): string | undefined {
    const sql = this.#state.storage.sql
    const now = currentTimeMillis()
    const route = Router.route(sql, { place: input.place, message: input.key, online: input.online, now })
    if (route._tag === 'Legacy') {
      this.#enqueue(input.key, input.event)
      return undefined
    }
    const event = Router.moved(sql, input.place) ? handedOver(input.event) : input.event
    const dropped = Router.enqueue(sql, { server: route.server, key: input.key, body: encodeRelayEvent(event) })
    if (dropped > 0) this.#setMeta('dropped', String(Number(this.#meta('dropped') ?? '0') + dropped))
    if (!route.online && input.announce && Router.waiting(sql, { place: input.place, server: route.server, now })) return input.place
    return undefined
  }

  /**
   * Moves each conversation that waited past the failover window to an available server, with the events held for it
   * (M50, D127). Answers the places whose chat reads the moved line.
   */
  #failover(online: ReadonlySet<string>): ReadonlyArray<string> {
    const sql = this.#state.storage.sql
    const afterMs = numberVar(this.#env.ROUTED_FAILOVER_MS, 0)
    return this.#state.storage.transactionSync(() =>
      Router.failover(sql, { online, now: currentTimeMillis(), afterMs }).map(move => {
        Router.transfer(sql, {
          place: move.place,
          from: move.from,
          to: move.to,
          rewrite: body => {
            const event = decodeRelayEvent(body)
            return event._tag === 'Some' && placeOf(event.value) === move.place ? encodeRelayEvent(handedOver(event.value)) : undefined
          },
        })
        return move.place
      }),
    )
  }

  /** Polls what every server watches together; a place first listed now starts at the cursor its watcher gave. */
  #syncPlaces(listed: ReadonlyArray<WatchedPlace>) {
    const sql = this.#state.storage.sql
    const now = currentTimeMillis()
    const known = new Map(this.#places().map(state => [state.place, state]))
    const polled = Router.polled(sql)
    const wanted = new Set(polled.map(each => each.place))
    const cursors = new Map(listed.flatMap(each => (each.after === undefined ? [] : [[each.place, each.after] as const])))
    for (const place of known.keys()) {
      if (wanted.has(place)) continue
      sql.exec('DELETE FROM places WHERE place = ?', place)
      this.#dueAt.delete(place)
    }
    for (const each of polled) {
      if (known.has(each.place)) continue
      this.#savePlace(
        { place: each.place, guild: each.guild, cursor: cursors.get(each.place) ?? null, lastActivityAt: now, emptyPolls: 0, dueAt: now, blockedUntil: 0 },
        null,
      )
    }
  }

  #arm() {
    const at = Cadence.nextAlarm({
      places: this.#places(),
      now: currentTimeMillis(),
      globalBlockedUntil: Number(this.#meta('globalBlockedUntil') ?? '0'),
    })
    if (at === null) return this.#state.storage.deleteAlarm()
    return this.#state.storage.setAlarm(at)
  }

  #touch(place: string) {
    const state = this.#places().find(each => each.place === place)
    if (state !== undefined) this.#savePlace(Cadence.touch(state, this.#schedule, currentTimeMillis()), state.problem)
  }

  /**
   * One server request, from the socket or HTTP. `Hello` is handled by the socket only. `socketServer` is the routed
   * server a socket said it was in its `Hello`; over HTTP a routed server names itself in `Ack` and `Watch`.
   */
  async #handle(request: RelayRequest, socketServer?: string) {
    const sql = this.#state.storage.sql
    return Match.valueTags(request, {
      Hello: () => undefined,
      Ack: ack => {
        const server = socketServer ?? ack.server
        if (server === undefined) return void sql.exec('DELETE FROM outbox WHERE seq <= ?', ack.seq)
        if (socketServer === undefined) Router.seen(sql, { server, now: currentTimeMillis() })
        Router.ack(sql, { server, seq: ack.seq })
      },
      Choices: choices => {
        this.#setMeta(`choices:${choices.name}`, JSON.stringify(choices.choices))
      },
      Touch: touch => {
        this.#touch(touch.place)
        return this.#arm()
      },
      Watch: watch => {
        const server = socketServer ?? watch.server ?? Router.legacy
        this.#setMeta('bot', watch.bot)
        this.#state.storage.transactionSync(() => {
          // Each server's list replaces only its own: the lock path's list is the unnamed server's, as before.
          Router.watch(sql, {
            server,
            priority: watch.priority ?? 0,
            places: watch.places.map(each => ({ place: each.place, guild: each.guild, kind: each.kind ?? 'mirror' })),
            now: currentTimeMillis(),
          })
          if (socketServer === undefined && server !== Router.legacy) Router.seen(sql, { server, now: currentTimeMillis() })
          this.#syncPlaces(watch.places)
        })
        return this.#arm()
      },
      Answer: answer => this.#answer(answer),
      Update: update => this.#answer(update),
    })
  }

  async #answer(request: Extract<RelayRequest, { readonly _tag: 'Answer' | 'Update' }>) {
    const sql = this.#state.storage.sql
    sql.exec('DELETE FROM interactions WHERE expires_at < ?', currentTimeMillis())
    const held = decodeInteractionRows(sql.exec("SELECT token, kind FROM interactions WHERE id = ? AND token <> ''", request.id).toArray())[0]
    const applicationId = this.#env.DISCORD_APPLICATION_ID
    if (held === undefined || applicationId === undefined) return
    await runtime.runPromise(
      answerInteraction({ api: this.#api, applicationId, token: held.token, kind: held.kind, text: request.text, update: request._tag === 'Update' }),
    )
    // The token is forgotten at once; the row stays until it expires, so a replay of the request is still recognised.
    sql.exec("UPDATE interactions SET token = '' WHERE id = ?", request.id)
  }

  /** One alarm: read every due place, queue people's messages, push them to connected servers, arm the next one. */
  async alarm() {
    const before = this.#lastSeq()
    try {
      await this.#tick()
    } catch (error) {
      // Caught so the alarm is always re-armed: Cloudflare retries a throwing alarm only six times.
      console.error('chat-bridge poll failed', error instanceof Error ? error.message : 'unknown')
    }
    this.#broadcast(before)
    await this.#arm()
  }

  async #tick() {
    const token = this.#env.DISCORD_BOT_TOKEN
    if (token === undefined || token === '') return
    const now = currentTimeMillis()
    this.#state.storage.sql.exec('DELETE FROM interactions WHERE expires_at < ?', now)
    const places = this.#places()
    const due = Cadence.duePlaces({ places, schedule: this.#schedule, now, globalBlockedUntil: Number(this.#meta('globalBlockedUntil') ?? '0') })
    const bot = this.#meta('bot') ?? null
    const online = this.#online()
    const secret = Redacted.make(token)
    const moved = this.#failover(online)
    const results = await runtime.runPromise(
      Effect.forEach(due, state => readPage({ api: this.#api, token: secret, place: state.place, after: state.cursor }).pipe(Effect.result), {
        concurrency: 'unbounded',
      }),
    )
    const announce = new Set<string>()
    this.#state.storage.transactionSync(() => {
      for (const [index, state] of due.entries()) {
        const result = results[index]
        if (result === undefined) continue
        const at = currentTimeMillis()
        if (result._tag === 'Failure') {
          this.#savePlace({ ...state, dueAt: at + this.#schedule.idleMs }, 'Discord could not be reached', state)
          continue
        }
        const page = result.success
        if (page._tag === 'Limited') {
          if (page.global) this.#setMeta('globalBlockedUntil', String(at + page.retryAfterMs))
          this.#savePlace({ ...state, blockedUntil: at + page.retryAfterMs }, null, state)
          continue
        }
        if (page._tag === 'Refused') {
          const problem =
            page.status === 401
              ? 'Discord refused the bot token: run `wrangler secret put DISCORD_BOT_TOKEN` again'
              : `Discord refused reading this place (${page.status}): grant the bot View Channel and Read Message History there`
          this.#savePlace({ ...state, dueAt: at + this.#schedule.idleMs }, problem, state)
          continue
        }
        const applied = Cadence.applyPage({ state, messages: page.messages, bot, bucket: page.bucket, pageSize, schedule: this.#schedule, now: at })
        for (const message of applied.messages) {
          const line = this.#deliver({
            key: message.id,
            place: state.place,
            online,
            announce: true,
            event: {
              _tag: 'Message',
              seq: 0,
              message: {
                id: message.id,
                place: state.place,
                guild: state.guild,
                authorId: message.authorId,
                authorName: message.authorName,
                ...(message.authorAvatar === undefined ? {} : { authorAvatar: message.authorAvatar }),
                text: message.text,
              },
            },
          })
          if (line !== undefined) announce.add(line)
        }
        this.#savePlace(applied.state, null, state)
      }
    })
    // After the transaction: a waiting or moved line that fails to post is not retried (the messages are still held).
    const lines = [...moved.map(place => ({ place, text: movedLine })), ...[...announce].map(place => ({ place, text: waitingLine }))]
    await runtime.runPromise(
      Effect.forEach(lines, line => postMessage({ api: this.#api, token: secret, place: line.place, text: line.text }).pipe(Effect.ignore), {
        concurrency: 'unbounded',
        discard: true,
      }),
    )
  }

  async fetch(request: Request): Promise<WorkerResponse> {
    const url = new URL(request.url)
    if (url.pathname === '/interactions' && request.method === 'POST') return this.#interaction(await request.text())
    if (url.pathname === '/relay/socket') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return Response.json({ message: 'open a WebSocket here' }, { status: 426 })
      const pair = new WebSocketPair()
      // Hibernatable: the object is billed nothing while the socket is idle, and wakes on each frame or alarm.
      this.#state.acceptWebSocket(pair[1])
      pair[1].serializeAttachment({ authed: false })
      return new Response(null, { status: 101, webSocket: pair[0] })
    }
    if (url.pathname === '/relay/events' && request.method === 'GET') {
      const read = Number(url.searchParams.get('after') ?? '0')
      const after = Number.isFinite(read) ? read : 0
      const server = url.searchParams.get('server')
      if (server !== null && server !== '') Router.seen(this.#state.storage.sql, { server, now: currentTimeMillis() })
      const routed = server !== null && server !== ''
      const events = routed ? this.#routedEvents(server, after) : this.#events(after)
      // A routed server also reads which conversations failover took from it (M50); a lock-path pull is as before.
      const moved = routed ? Router.released(this.#state.storage.sql, server) : []
      const tail = moved.length === 0 ? '' : `,"moved":${JSON.stringify(moved)}`
      return new Response(`{"events":[${events.join(',')}]${tail}}`, { headers: { 'content-type': 'application/json' } })
    }
    if (url.pathname === '/relay' && request.method === 'POST') {
      const decoded = decodeRelayRequest(await request.text())
      if (decoded._tag === 'None' || decoded.value._tag === 'Hello')
        return Response.json({ message: 'send one relay request: Ack, Answer, Update, Watch, Choices or Touch' }, { status: 400 })
      const before = this.#lastSeq()
      await this.#handle(decoded.value)
      this.#broadcast(before)
      return Response.json({ ok: true })
    }
    if (url.pathname === '/relay/status' && request.method === 'GET') {
      return Response.json({
        configured: { botToken: Boolean(this.#env.DISCORD_BOT_TOKEN), applicationId: Boolean(this.#env.DISCORD_APPLICATION_ID) },
        schedule: this.#schedule,
        places: this.#places().map(state => ({ place: state.place, guild: state.guild, dueAt: state.dueAt, problem: state.problem })),
        pending: this.#events(0).length,
        dropped: Number(this.#meta('dropped') ?? '0'),
        alarmAt: await this.#state.storage.getAlarm(),
        servers: this.#state.getWebSockets().length,
        routed: Router.servers(this.#state.storage.sql, this.#online()),
      })
    }
    return Response.json({ message: 'not found' }, { status: 404 })
  }

  async #interaction(body: string): Promise<WorkerResponse> {
    const decision = routeInteraction({
      body,
      choices: name => {
        const stored = this.#meta(`choices:${name}`)
        return stored === undefined ? [] : decodeChoices(stored)
      },
    })
    if (decision._tag === 'Reply') return Response.json(decision.body, { status: decision.status })
    const before = this.#lastSeq()
    const sql = this.#state.storage.sql
    const online = this.#online()
    const queued = this.#state.storage.transactionSync(() => {
      // Kept for 15 minutes, longer than the 5-minute signature window, so a replayed request always finds its row.
      if (sql.exec('SELECT id FROM interactions WHERE id = ?', decision.id).toArray().length > 0) return false
      sql.exec(
        'INSERT INTO interactions (id, token, kind, expires_at) VALUES (?, ?, ?, ?)',
        decision.id,
        decision.token,
        decision.event._tag === 'Command' ? 'command' : 'component',
        currentTimeMillis() + interactionLifetimeMs,
      )
      // The private placeholder already tells the person it is pending: no waiting line for an interaction.
      this.#deliver({ key: decision.id, place: decision.place, event: { ...decision.event, seq: 0 }, online, announce: false })
      this.#touch(decision.place)
      return true
    })
    // The same interaction id twice is a replay of a request Discord already sent: acknowledged, never queued again.
    if (!queued) return Response.json({ message: 'interaction already received' }, { status: 409 })
    this.#broadcast(before)
    await this.#arm()
    return Response.json(decision.ack)
  }

  async webSocketMessage(socket: WorkerWebSocket, message: string | ArrayBuffer) {
    const decoded = decodeRelayRequest(typeof message === 'string' ? message : new TextDecoder().decode(message))
    const state = decodeSocketState(socket.deserializeAttachment())
    const authed = state._tag === 'Some' && state.value.authed
    if (!authed) {
      const expected = this.#env.RELAY_TOKEN
      if (decoded._tag === 'Some' && decoded.value._tag === 'Hello' && expected !== undefined && (await sameSecret(decoded.value.token, expected))) {
        const server = decoded.value.server
        socket.serializeAttachment(server === undefined ? { authed: true } : { authed: true, server })
        if (server !== undefined) Router.join(this.#state.storage.sql, { server, priority: decoded.value.priority ?? 0 })
        const pending = server === undefined ? this.#events(0) : this.#routedEvents(server, 0)
        // A routed server back from an outage reads which conversations failover took from it meanwhile (M50).
        const moved = server === undefined ? [] : Router.released(this.#state.storage.sql, server)
        quietly(() =>
          socket.send(
            encodeRelayWelcome(moved.length === 0 ? { _tag: 'Welcome', pending: pending.length } : { _tag: 'Welcome', pending: pending.length, moved }),
          ),
        )
        for (const event of pending) quietly(() => socket.send(event))
        return
      }
      return quietly(() => socket.close(4401, 'send Hello with the relay token first'))
    }
    if (decoded._tag === 'None') return
    const before = this.#lastSeq()
    await this.#handle(decoded.value, state._tag === 'Some' ? state.value.server : undefined)
    this.#broadcast(before)
  }

  webSocketClose(socket: WorkerWebSocket, code: number) {
    quietly(() => socket.close(code === 1005 ? 1000 : code, 'closing'))
  }
}

/** A socket that already closed throws on send/close in workerd; the server reconnects and drains the outbox again. */
const quietly = (action: () => void) => {
  try {
    action()
  } catch {
    // The server is gone; unacked events stay in the outbox.
  }
}
