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
 *   outage instead of silence;
 * - a conversation whose server stays away longer than the failover window (off unless the Worker sets one) moves to an
 *   available server listening in the same Discord server, its held events with it (M50, D127 PROPOSED).
 *
 * Places no routed server watches keep the legacy path: the one outbox, as before. Pure synchronous SQL, the same
 * statements on the Durable Object's `storage.sql` and on node:sqlite in tests, so the rules are tested without workerd.
 */

type SqlValue = string | number | null

/** The part of SQLite the router uses: the Durable Object's `SqlStorage.exec` has this shape. */
export interface RouterSql {
  readonly exec: (query: string, ...bindings: Array<SqlValue>) => { readonly toArray: () => ReadonlyArray<object> }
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
const decodeStale = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ place: Schema.String, server: Schema.String, guild: Schema.String })))
const decodePlaceNames = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ place: Schema.String })))
const decodeHeld = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ seq: Schema.Number, key: Schema.String, body: Schema.String })))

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
  // M50: a conversation moved by failover, until its new server mirrors it. Added beside the M45 tables, none altered.
  sql.exec('CREATE TABLE IF NOT EXISTS routed_moved (place TEXT PRIMARY KEY, from_server TEXT NOT NULL, to_server TEXT NOT NULL, moved_at INTEGER NOT NULL)')
  // M50: the server a failover took a conversation from, until it stops listing it, so it learns when it is back.
  sql.exec('CREATE TABLE IF NOT EXISTS routed_released (place TEXT NOT NULL, server TEXT NOT NULL, released_at INTEGER NOT NULL, PRIMARY KEY (place, server))')
}

/** The unnamed server of the single-listener path: its watch list is kept so the polled places are everyone's together. */
const singleListener = ''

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

/**
 * A server pulled or posted over HTTP: it counts as available for a while, as a socket does while it is open. Like a
 * socket's `Hello`, it also ends the outage its waiting lines were posted for: an HTTP server sends no new `Hello` when it
 * is back, and a waiting line left standing would make failover (M50) count a later one-minute gap from that old line.
 */
const seen = (sql: RouterSql, input: { readonly server: string; readonly now: number }) => {
  sql.exec('UPDATE routed_servers SET seen_at = ? WHERE server = ?', input.now, input.server)
  sql.exec('DELETE FROM routed_waiting WHERE server = ?', input.server)
}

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
  if (input.server === singleListener) return
  join(sql, input)
  const mirrors = new Set(input.places.filter(each => each.kind === 'mirror').map(each => each.place))
  // A conversation handed here by failover is kept though not listed yet: the server mirrors it once its first message lands.
  const held = decodeOwners(
    sql
      .exec(
        `SELECT o.place AS server FROM routed_owners o WHERE o.server = ? AND o.firm = 1
         AND NOT EXISTS (SELECT 1 FROM routed_moved m WHERE m.place = o.place AND m.to_server = o.server)`,
        input.server,
      )
      .toArray(),
  )
  for (const row of held) if (!mirrors.has(row.server)) sql.exec('DELETE FROM routed_owners WHERE place = ?', row.server)
  for (const place of mirrors) claim(sql, { place, server: input.server, firm: true, now: input.now })
  for (const place of mirrors) sql.exec('DELETE FROM routed_moved WHERE place = ? AND to_server = ?', place, input.server)
  // A conversation it lost and no longer lists: it was told and let go, so the record goes.
  for (const row of decodePlaceNames(sql.exec('SELECT place FROM routed_released WHERE server = ?', input.server).toArray()))
    if (!mirrors.has(row.place)) sql.exec('DELETE FROM routed_released WHERE place = ? AND server = ?', row.place, input.server)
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
        singleListener,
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

/** One conversation handed from an absent server to an available one. */
export interface RoutedMove {
  readonly place: string
  readonly guild: string
  readonly from: string
  readonly to: string
}

/**
 * Moves each conversation whose messages have waited longer than `afterMs` for an offline owner (its waiting line is
 * that old) to an online routed server listening in a channel of the same Discord server, by priority then id: that
 * server has a channel there to file the conversation under. Nobody such online, or `afterMs` 0: it keeps waiting.
 * Channel posts and the lock path are never moved: only an owned conversation has an owner to give up.
 */
const failover = (sql: RouterSql, input: { readonly online: ReadonlySet<string>; readonly now: number; readonly afterMs: number }) => {
  if (!(input.afterMs > 0)) return []
  const stale = decodeStale(
    sql
      .exec(
        `SELECT w.place AS place, w.server AS server, COALESCE((SELECT MIN(guild) FROM routed_watch r WHERE r.place = w.place), '') AS guild
         FROM routed_waiting w JOIN routed_owners o ON o.place = w.place AND o.server = w.server WHERE w.posted_at <= ? ORDER BY w.place`,
        input.now - input.afterMs,
      )
      .toArray(),
  )
  const moves: Array<RoutedMove> = []
  for (const each of stale) {
    if (input.online.has(each.server)) continue
    const candidates = decodeNames(
      sql
        .exec(
          `SELECT w.server AS server FROM routed_watch w LEFT JOIN routed_servers s ON s.server = w.server
           WHERE w.kind = 'channel' AND w.guild = ? AND w.server <> ? AND w.server <> ?
           GROUP BY w.server ORDER BY COALESCE(MAX(s.priority), 0) DESC, w.server ASC`,
          each.guild,
          each.server,
          singleListener,
        )
        .toArray(),
    )
    const to = candidates.find(candidate => input.online.has(candidate.server))?.server
    if (to === undefined) continue
    sql.exec('UPDATE routed_owners SET server = ?, firm = 1, claimed_at = ? WHERE place = ?', to, input.now, each.place)
    sql.exec('DELETE FROM routed_waiting WHERE place = ?', each.place)
    sql.exec('INSERT OR REPLACE INTO routed_moved (place, from_server, to_server, moved_at) VALUES (?, ?, ?, ?)', each.place, each.server, to, input.now)
    sql.exec('INSERT OR REPLACE INTO routed_released (place, server, released_at) VALUES (?, ?, ?)', each.place, each.server, input.now)
    moves.push({ place: each.place, guild: each.guild, from: each.server, to })
  }
  return moves
}

/**
 * Hands `from`'s held events of one place to `to`, in their order and after `to`'s own. `rewrite` answers an event's new
 * body, or undefined for an event of another place (it stays). Returns how many moved.
 */
const transfer = (
  sql: RouterSql,
  input: { readonly place: string; readonly from: string; readonly to: string; readonly rewrite: (body: string) => string | undefined },
) => {
  let moved = 0
  for (const row of decodeHeld(sql.exec('SELECT seq, key, body FROM routed_outbox WHERE server = ? ORDER BY seq', input.from).toArray())) {
    const body = input.rewrite(row.body)
    if (body === undefined) continue
    sql.exec('DELETE FROM routed_outbox WHERE seq = ?', row.seq)
    enqueue(sql, { server: input.to, key: row.key, body })
    moved++
  }
  return moved
}

/** Whether `place` was moved by failover and its new server has not mirrored it yet: its messages carry the hand-over. */
const moved = (sql: RouterSql, place: string) => count(sql, 'SELECT COUNT(*) AS count FROM routed_moved WHERE place = ?', place) > 0

/**
 * The conversations failover took from `server` that another server owns now, for its `Welcome` and its HTTP pulls: it
 * was away when they moved, and without this it would read their Discord history again and answer beside the new owner.
 * Kept while `server` still lists them (its `Watch` goes out before it is told), dropped once it does not.
 */
const released = (sql: RouterSql, server: string) =>
  decodePlaceNames(
    sql
      .exec(
        `SELECT r.place AS place FROM routed_released r JOIN routed_owners o ON o.place = r.place
         WHERE r.server = ? AND o.server <> r.server ORDER BY r.place`,
        server,
      )
      .toArray(),
  ).map(row => row.place)

const events = (sql: RouterSql, input: { readonly server: string; readonly after: number }) =>
  decodeEvents(sql.exec('SELECT seq, body FROM routed_outbox WHERE server = ? AND seq > ? ORDER BY seq', input.server, input.after).toArray())

/** Everything up to `seq` was handled by this server; another server's held events are untouched. */
const ack = (sql: RouterSql, input: { readonly server: string; readonly seq: number }) =>
  sql.exec('DELETE FROM routed_outbox WHERE server = ? AND seq <= ?', input.server, input.seq)

/** One held event handled, out of order: a hub's own event for a platform it listens on, while another one's waits. */
const done = (sql: RouterSql, input: { readonly server: string; readonly seq: number }) =>
  sql.exec('DELETE FROM routed_outbox WHERE server = ? AND seq = ?', input.server, input.seq)

/**
 * Discord and Slack in one router (M70, D166 PROPOSED): a hub hearing both keys each place by platform and
 * conversation, so a Discord thread and a Slack channel never share a claim. Discord's places stay bare, as the Worker
 * and every router before M70 keep them; Slack's carry `slack:`. The Worker hears Discord only and never calls these.
 */
const slackKey = 'slack:'

const keyOf = (platform: 'discord' | 'slack', place: string) => (platform === 'slack' ? `${slackKey}${place}` : place)

/** The place a key names, as its platform spells it. */
const placeOfKey = (key: string) => (key.startsWith(slackKey) ? key.slice(slackKey.length) : key)

const platformOfKey = (key: string): 'discord' | 'slack' => (key.startsWith(slackKey) ? 'slack' : 'discord')

/**
 * A Slack router written before M70 (M66) keyed Slack places bare: they are qualified once, in place, so its claims,
 * waiting lines and moves hold. A Slack channel id is capitals and digits from `C`, `G` or `D`; a Discord id is digits,
 * so no Discord row is touched. Idempotent: a qualified key no longer matches.
 */
const rekeySlack = (sql: RouterSql) => {
  for (const table of ['routed_watch', 'routed_owners', 'routed_waiting', 'routed_moved', 'routed_released'])
    sql.exec(`UPDATE OR REPLACE ${table} SET place = ? || place WHERE place GLOB '[CGD][A-Z0-9]*'`, slackKey)
}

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
  static readonly legacy = singleListener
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
  static readonly done = done
  static readonly keyOf = keyOf
  static readonly placeOfKey = placeOfKey
  static readonly platformOfKey = platformOfKey
  static readonly rekeySlack = rekeySlack
  static readonly pending = pending
  static readonly lastSeq = lastSeq
  static readonly polled = polled
  static readonly servers = servers
  static readonly failover = failover
  static readonly transfer = transfer
  static readonly moved = moved
  static readonly released = released
}
