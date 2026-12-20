import { Schema } from 'effect'

/**
 * Several NOTREcode servers on one bot without the single-listener lock (multiplayer M45, D117 PROPOSED, VISION §6
 * item 34). Today one server holds a lock and every event goes to it. A server that says who it is (`Hello.server`)
 * is routed instead:
 *
 * - a mirrored thread belongs to the server that mirrors it, and its events reach only that server;
 * - a new post in a channel goes to one available server, by priority then id, and the thread opened from it (Discord
 *   gives it the post's id) stays with that server;
 * - an offline server's events wait in its own outbox until it comes back, and the chat shows one waiting line per
 *   outage instead of silence.
 *
 * Places no routed server watches keep the legacy path: the one outbox, as before. Pure synchronous SQL, the same
 * statements on the Durable Object's `storage.sql` and on node:sqlite in tests, so the rules are tested without workerd.
 */

type SqlValue = string | number | null

/** The part of SQLite the router uses: the Durable Object's `SqlStorage.exec` has this shape. */
export interface RouterSql {
  readonly exec: (query: string, ...bindings: Array<SqlValue>) => { readonly toArray: () => Array<Record<string, unknown>> }
}

/** How a server watches a place: a `mirror` thread is its own conversation, a `channel` takes new posts for anyone. */
export type RoutedKind = 'mirror' | 'channel'

export interface RoutedPlace {
  readonly place: string
  readonly guild: string
  readonly kind: RoutedKind
}

/** Where one event goes: the legacy outbox, or one routed server's, with whether it is connected now. */
export type Route = { readonly _tag: 'Legacy' } | { readonly _tag: 'Server'; readonly server: string; readonly online: boolean }

/** Held events per routed server while it is away; older ones are dropped and counted, never silently. */
const outboxLimit = 5_000

/** A claim from a channel post whose thread was never mirrored is forgotten after a day. */
const provisionalMs = 24 * 60 * 60_000

const decodeOwners = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ server: Schema.String })))
const decodeWatchers = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ server: Schema.String, priority: Schema.Number, kind: Schema.String })))
const decodeEvents = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ seq: Schema.Number, body: Schema.String })))
const decodePlaces = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ place: Schema.String, guild: Schema.String })))
const decodeServers = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ server: Schema.String, priority: Schema.Number, pending: Schema.Number })))
const decodeCount = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ count: Schema.Number })))
const decodeNames = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ server: Schema.String })))

const count = (sql: RouterSql, query: string, ...bindings: Array<SqlValue>) => decodeCount(sql.exec(query, ...bindings).toArray())[0]?.count ?? 0

const migrate = (sql: RouterSql) => {
  sql.exec('CREATE TABLE IF NOT EXISTS routed_servers (server TEXT PRIMARY KEY, priority INTEGER NOT NULL, seen_at INTEGER NOT NULL)')
  sql.exec(
    'CREATE TABLE IF NOT EXISTS routed_watch (server TEXT NOT NULL, place TEXT NOT NULL, guild TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (server, place))',
  )
  sql.exec('CREATE TABLE IF NOT EXISTS routed_owners (place TEXT PRIMARY KEY, server TEXT NOT NULL, firm INTEGER NOT NULL, claimed_at INTEGER NOT NULL)')
  sql.exec(
    'CREATE TABLE IF NOT EXISTS routed_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, server TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, UNIQUE (server, key))',
  )
  sql.exec('CREATE TABLE IF NOT EXISTS routed_waiting (place TEXT PRIMARY KEY, server TEXT NOT NULL, posted_at INTEGER NOT NULL)')
}

/** The unnamed server of the single-listener path: its watch list is kept so the polled places are everyone's together. */
const legacy = ''

/**
 * A routed server said who it is: it is known, and an outage it had is over (its waiting lines may be posted again).
 * Its presence is not stamped here: a socket is online while it is open, and only HTTP pulls stamp `seen_at`.
 */
const join = (sql: RouterSql, input: { readonly server: string; readonly priority: number }) => {
  sql.exec(
    'INSERT INTO routed_servers (server, priority, seen_at) VALUES (?, ?, 0) ON CONFLICT (server) DO UPDATE SET priority = excluded.priority',
    input.server,
    input.priority,
  )
  sql.exec('DELETE FROM routed_waiting WHERE server = ?', input.server)
}

/** A server pulled or posted over HTTP: it counts as available for a while, as a socket does while it is open. */
const seen = (sql: RouterSql, input: { readonly server: string; readonly now: number }) =>
  sql.exec('UPDATE routed_servers SET seen_at = ? WHERE server = ?', input.now, input.server)

/** Routed servers that pulled since `since`: the HTTP side of "online". */
const recent = (sql: RouterSql, since: number) =>
  decodeNames(sql.exec('SELECT server FROM routed_servers WHERE seen_at >= ?', since).toArray()).map(row => row.server)

/**
 * One server's whole watch list, replacing its previous one. A routed server claims each mirror nobody owns yet; one
 * another server owns stays with it (two servers never answer one conversation). A mirror it no longer lists is
 * released, so the next server mirroring it may claim it.
 */
const watch = (
  sql: RouterSql,
  input: { readonly server: string; readonly priority: number; readonly places: ReadonlyArray<RoutedPlace>; readonly now: number },
) => {
  sql.exec('DELETE FROM routed_watch WHERE server = ?', input.server)
  for (const each of input.places)
    sql.exec('INSERT OR REPLACE INTO routed_watch (server, place, guild, kind) VALUES (?, ?, ?, ?)', input.server, each.place, each.guild, each.kind)
  if (input.server === legacy) return
  join(sql, input)
  const mirrors = new Set(input.places.filter(each => each.kind === 'mirror').map(each => each.place))
  const held = decodeOwners(sql.exec('SELECT place AS server FROM routed_owners WHERE server = ? AND firm = 1', input.server).toArray())
  for (const row of held) if (!mirrors.has(row.server)) sql.exec('DELETE FROM routed_owners WHERE place = ?', row.server)
  for (const place of mirrors) claim(sql, { place, server: input.server, firm: true, now: input.now })
}

/** Takes a place for a server unless another server holds it; a firm claim settles a provisional one the same server holds. */
const claim = (sql: RouterSql, input: { readonly place: string; readonly server: string; readonly firm: boolean; readonly now: number }) => {
  const [owner] = decodeOwners(sql.exec('SELECT server FROM routed_owners WHERE place = ?', input.place).toArray())
  if (owner !== undefined && owner.server !== input.server) return
  sql.exec(
    'INSERT INTO routed_owners (place, server, firm, claimed_at) VALUES (?, ?, ?, ?) ON CONFLICT (place) DO UPDATE SET firm = MAX(firm, excluded.firm)',
    input.place,
    input.server,
    input.firm ? 1 : 0,
    input.now,
  )
}

/**
 * Where an event in `place` goes. Its owner first, online or not (it gets it when it is back). Otherwise the routed
 * servers watching the place: an online one by priority then id, or, with none online, the one that would be picked
 * first. The thread a channel post may open carries the post's id, so the post's server provisionally owns `message`.
 * A place no routed server watches stays on the legacy path.
 */
const route = (
  sql: RouterSql,
  input: { readonly place: string; readonly message: string; readonly online: ReadonlySet<string>; readonly now: number },
): Route => {
  sql.exec('DELETE FROM routed_owners WHERE firm = 0 AND claimed_at < ?', input.now - provisionalMs)
  const [owner] = decodeOwners(sql.exec('SELECT server FROM routed_owners WHERE place = ?', input.place).toArray())
  if (owner !== undefined) return { _tag: 'Server', server: owner.server, online: input.online.has(owner.server) }
  const watchers = decodeWatchers(
    sql
      .exec(
        `SELECT w.server AS server, COALESCE(s.priority, 0) AS priority, w.kind AS kind FROM routed_watch w
         LEFT JOIN routed_servers s ON s.server = w.server WHERE w.place = ? AND w.server <> ? ORDER BY priority DESC, w.server ASC`,
        input.place,
        legacy,
      )
      .toArray(),
  )
  const picked = watchers.find(each => input.online.has(each.server)) ?? watchers[0]
  if (picked === undefined) return { _tag: 'Legacy' }
  if (picked.kind === 'mirror') claim(sql, { place: input.place, server: picked.server, firm: true, now: input.now })
  else claim(sql, { place: input.message, server: picked.server, firm: false, now: input.now })
  return { _tag: 'Server', server: picked.server, online: input.online.has(picked.server) }
}

/** Holds one event for a server under its unique key (a message or interaction id); returns how many old ones it dropped. */
const enqueue = (sql: RouterSql, input: { readonly server: string; readonly key: string; readonly body: string }) => {
  sql.exec('INSERT OR IGNORE INTO routed_outbox (server, key, body) VALUES (?, ?, ?)', input.server, input.key, input.body)
  const overflow = Math.max(0, count(sql, 'SELECT COUNT(*) AS count FROM routed_outbox WHERE server = ?', input.server) - outboxLimit)
  if (overflow > 0)
    sql.exec('DELETE FROM routed_outbox WHERE seq IN (SELECT seq FROM routed_outbox WHERE server = ? ORDER BY seq ASC LIMIT ?)', input.server, overflow)
  return overflow
}

/** Whether the waiting line should be posted in `place` now: once per place until its server comes back. */
const waiting = (sql: RouterSql, input: { readonly place: string; readonly server: string; readonly now: number }) => {
  if (count(sql, 'SELECT COUNT(*) AS count FROM routed_waiting WHERE place = ?', input.place) > 0) return false
  sql.exec('INSERT INTO routed_waiting (place, server, posted_at) VALUES (?, ?, ?)', input.place, input.server, input.now)
  return true
}

const events = (sql: RouterSql, input: { readonly server: string; readonly after: number }) =>
  decodeEvents(sql.exec('SELECT seq, body FROM routed_outbox WHERE server = ? AND seq > ? ORDER BY seq', input.server, input.after).toArray())

/** Everything up to `seq` was handled by this server; another server's held events are untouched. */
const ack = (sql: RouterSql, input: { readonly server: string; readonly seq: number }) =>
  sql.exec('DELETE FROM routed_outbox WHERE server = ? AND seq <= ?', input.server, input.seq)

const pending = (sql: RouterSql, server: string) => count(sql, 'SELECT COUNT(*) AS count FROM routed_outbox WHERE server = ?', server)

const lastSeq = (sql: RouterSql) => count(sql, 'SELECT COALESCE(MAX(seq), 0) AS count FROM routed_outbox')

/** Every place some server watches, once: what the alarm reads. */
const polled = (sql: RouterSql) => decodePlaces(sql.exec('SELECT place, MIN(guild) AS guild FROM routed_watch GROUP BY place ORDER BY place').toArray())

/** The routed servers for `/relay/status`: who, by which priority, connected or not, and how much waits for each. */
const servers = (sql: RouterSql, online: ReadonlySet<string>) =>
  decodeServers(
    sql
      .exec(
        `SELECT s.server AS server, s.priority AS priority, (SELECT COUNT(*) FROM routed_outbox o WHERE o.server = s.server) AS pending
         FROM routed_servers s ORDER BY s.server`,
      )
      .toArray(),
  ).map(row => ({ server: row.server, priority: row.priority, online: online.has(row.server), pending: row.pending }))

export class Router {
  static readonly legacy = legacy
  static readonly migrate = migrate
  static readonly join = join
  static readonly seen = seen
  static readonly recent = recent
  static readonly watch = watch
  static readonly route = route
  static readonly enqueue = enqueue
  static readonly waiting = waiting
  static readonly events = events
  static readonly ack = ack
  static readonly pending = pending
  static readonly lastSeq = lastSeq
  static readonly polled = polled
  static readonly servers = servers
}
