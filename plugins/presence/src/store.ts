import { type Migration, migrate } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { PresenceKey, PresenceStorageFailure, WatcherKind, WatchVia } from './contracts/heartbeat.ts'
import { type AgentsChoice, type PresenceStatus } from './contracts/views.ts'

/**
 * One row per (thread, participant, session), renewed in place by each heartbeat.
 * `expires_at` is checked at read time and expired rows are deleted by the reads and heartbeats that see them: there is
 * no timer. `presence_prefs` holds what a participant shares: hiding *where* it is never hides *who* is watching.
 */
/**
 * Where migration 010 keeps an Invisible another installation sent before presence keyed peers: the old row named the
 * person but not the installation, so `*` stands for whichever one it was.
 */
const unknownInstallationKey = (id: string) => JSON.stringify(['*', id])

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-presence-leases',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE presence_leases (
          thread TEXT NOT NULL,
          participant TEXT NOT NULL,
          session TEXT NOT NULL,
          kind TEXT NOT NULL,
          via TEXT NOT NULL,
          name TEXT,
          run_id TEXT,
          since INTEGER NOT NULL,
          seen_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          PRIMARY KEY (thread, participant, session)
        )`
        yield* sql`CREATE INDEX presence_leases_expiry ON presence_leases (expires_at)`
      }),
    ),
  },
  {
    // A step of its own: installations that ran 001 keep their table and its live leases.
    id: '002-presence-focus',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE presence_leases ADD COLUMN focus_panel TEXT`
        yield* sql`ALTER TABLE presence_leases ADD COLUMN focus_anchor TEXT`
        yield* sql`CREATE TABLE presence_prefs (participant TEXT PRIMARY KEY, share_where INTEGER NOT NULL)`
      }),
    ),
  },
  {
    // When a lease's focus last moved, so following someone with two tabs tracks the one they last moved in.
    id: '003-presence-focus-at',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE presence_leases ADD COLUMN focus_at INTEGER`
        yield* sql`CREATE INDEX presence_leases_participant ON presence_leases (participant, expires_at)`
      }),
    ),
  },
  {
    // Who a lease's tab follows (owner round 40 council), so the person followed is told.
    id: '004-presence-following',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE presence_leases ADD COLUMN following TEXT`)),
  },
  {
    // Where an agent comes from (owner round 41): the machine that recorded the beat, and the person it acts for.
    id: '005-presence-origin',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE presence_leases ADD COLUMN host TEXT`
        yield* sql`ALTER TABLE presence_leases ADD COLUMN owner TEXT`
      }),
    ),
  },
  {
    // Who types in a thread's composer (plan §8.1): one short-lived row per person and thread, apart from the leases so
    // a composer that types before its tab's first heartbeat still shows, and a send deletes it.
    id: '006-presence-typing',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE presence_typing (
        thread TEXT NOT NULL,
        participant TEXT NOT NULL,
        kind TEXT NOT NULL,
        since INTEGER NOT NULL,
        until INTEGER NOT NULL,
        PRIMARY KEY (thread, participant)
      )`),
    ),
  },
  {
    // Whether a lease's tab presents (M12, spotlight): everyone else on the thread is offered to follow it.
    id: '007-presence-presenting',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE presence_leases ADD COLUMN presenting INTEGER NOT NULL DEFAULT 0`),
    ),
  },
  {
    // How agents show to this participant (M21): grouped under one row, one row each, or hidden.
    id: '008-presence-agents',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`ALTER TABLE presence_prefs ADD COLUMN agents TEXT NOT NULL DEFAULT 'grouped'`),
    ),
  },
  {
    // Who sees a person at all (M75). `status` is `visible`, `invisible`, or `invisible-peer` (another installation said
    // so, see `rememberForwarded`); "Hide where I am" stays `share_where = 0`, so every stored row keeps its meaning. `show_idle = 0` is "Don't show when I'm idle". A lease's `invisible` is a
    // heartbeat another installation forwarded for a person Invisible there: shown to its holder only.
    id: '009-presence-status-m75',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE presence_prefs ADD COLUMN status TEXT NOT NULL DEFAULT 'visible'`
        yield* sql`ALTER TABLE presence_prefs ADD COLUMN show_idle INTEGER NOT NULL DEFAULT 1`
        yield* sql`ALTER TABLE presence_leases ADD COLUMN invisible INTEGER NOT NULL DEFAULT 0`
      }),
    ),
  },
  {
    // Another installation's person is stored under `presenceIdOf` (PR #82 review 2, point 3), no longer under its bare
    // id, where it shared this installation's same-named person's status, leases and typing. The bare row gives that
    // person back: `invisible-peer` was only ever a forwarded status, never one chosen here (and the row may hold this
    // installation's person's other choices). A peer's lease and typing flag come back under the key with its next
    // heartbeat or keystroke. Its Invisible cannot wait for that (a hidden tab's open view beats no more), and the old row
    // never said which installation: it moves to `unknownInstallationKey`, which hides that id from every installation until one
    // of them beats again (`invisibleAmong`, `rememberForwarded`).
    id: '010-presence-peer-keys',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        const forwarded = yield* decodeHidden(yield* sql`SELECT participant FROM presence_prefs WHERE status = 'invisible-peer'`).pipe(Effect.orDie)
        for (const row of forwarded)
          yield* sql`INSERT INTO presence_prefs (participant, share_where, status) VALUES (${unknownInstallationKey(row.participant)}, 1, 'invisible-peer')
            ON CONFLICT (participant) DO NOTHING`
        yield* sql`UPDATE presence_prefs SET status = 'visible' WHERE status = 'invisible-peer' AND participant NOT LIKE '[%'`
        yield* sql`DELETE FROM presence_leases WHERE kind = 'peer'`
        yield* sql`DELETE FROM presence_typing WHERE kind = 'peer'`
      }),
    ),
  },
]

const LeaseRow = Schema.Struct({
  participant: Schema.String,
  session: Schema.String,
  kind: WatcherKind,
  via: WatchVia,
  name: Schema.NullOr(Schema.String),
  run_id: Schema.NullOr(Schema.String),
  focus_panel: Schema.NullOr(Schema.String),
  focus_anchor: Schema.NullOr(Schema.String),
  following: Schema.NullOr(Schema.String),
  host: Schema.NullOr(Schema.String),
  owner: Schema.NullOr(Schema.String),
  presenting: Schema.Number,
  invisible: Schema.Number,
  since: Schema.Number,
  seen_at: Schema.Number,
})
export type LeaseRow = typeof LeaseRow.Type
const decodeLeases = Schema.decodeUnknownEffect(Schema.Array(LeaseRow))
const decodeParticipants = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ participant: Schema.String })))
const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ thread: Schema.String })))
const decodeFocus = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      focus_panel: Schema.NullOr(Schema.String),
      focus_anchor: Schema.NullOr(Schema.String),
      following: Schema.NullOr(Schema.String),
      presenting: Schema.Number,
      invisible: Schema.Number,
      seen_at: Schema.Number,
    }),
  ),
)
const decodeMoves = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      thread: Schema.String,
      run_id: Schema.NullOr(Schema.String),
      focus_panel: Schema.NullOr(Schema.String),
      focus_anchor: Schema.NullOr(Schema.String),
    }),
  ),
)
const EverywhereRow = Schema.Struct({ thread: Schema.String, ...LeaseRow.fields })
/** A fresh lease with its thread, as the thread list's rows read them. */
export type EverywhereRow = typeof EverywhereRow.Type
const decodeEverywhere = Schema.decodeUnknownEffect(Schema.Array(EverywhereRow))
const TypingRow = Schema.Struct({
  thread: Schema.String,
  participant: Schema.String,
  kind: WatcherKind,
  since: Schema.Number,
  until: Schema.Number,
})
export type TypingRow = typeof TypingRow.Type
const decodeTyping = Schema.decodeUnknownEffect(Schema.Array(TypingRow))
/** The live typing flags one overview read takes at most, the latest first (`typists`). */
const typistsLimit = 500
const decodeUntil = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ until: Schema.Number })))
const decodeHidden = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ participant: Schema.String })))
const decodePrefs = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ share_where: Schema.Number, agents: Schema.String, status: Schema.String, show_idle: Schema.Number })),
)

const storageFailure = (cause: { readonly message: string }) =>
  new PresenceStorageFailure({
    message: `presence could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

export interface Heartbeat {
  readonly thread: string
  readonly participant: string
  readonly session: string
  readonly kind: WatcherKind
  readonly via: WatchVia
  readonly name: string | null
  readonly runId: string | null
  /** Omit to keep the stored focus, null to clear it. */
  readonly focus: { readonly panel: string; readonly anchor: string | null } | null | undefined
  /** Omit to keep who the tab follows, null for nobody. */
  readonly following: string | null | undefined
  /** Omit to keep whether the tab presents. */
  readonly presenting: boolean | undefined
  /** Shown to its holder only (M75); each heartbeat sets it again. */
  readonly invisible: boolean
  /** The machine this heartbeat runs on, from the host facts (`null` when unknown). */
  readonly host: string | null
  /** The person the caller acts for: itself, or the person whose turn an agent runs. */
  readonly owner: string | null
  readonly now: number
  readonly expiresAt: number
}

export const makeLeaseStore = Effect.fn('presence store open')(function* (sql: SqlClient.SqlClient) {
  // Created by the first presence call, not at boot: an installation where nobody opens a thread has no table.
  const ready = yield* Effect.cached(
    migrate({ plugin: 'presence', migrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(storageFailure)),
  )
  const run = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
    Effect.flatMap(ready, () => effect.pipe(Effect.mapError(storageFailure)))

  /** Deletes one thread's expired leases; returns how many went, so the caller announces the change. */
  const expire = (options: { readonly thread: string; readonly now: number }) =>
    run(Effect.map(sql`DELETE FROM presence_leases WHERE thread = ${options.thread} AND expires_at <= ${options.now} RETURNING thread`, rows => rows.length))

  /** Every thread's expired leases: the coarse sweep a heartbeat runs at most every `sweepEveryMillis`. */
  const sweep = (now: number) =>
    run(
      Effect.map(Effect.flatMap(sql`DELETE FROM presence_leases WHERE expires_at <= ${now} RETURNING thread`, decodeThreads), rows => [
        ...new Set(rows.map(row => row.thread)),
      ]),
    )

  /**
   * Inserts or renews; a renewal of an expired row starts a new lease. Returns whether this heartbeat started one,
   * whether it moved the stored focus (a focus change is a presence change, a plain renewal is not), and when the lease
   * was seen before it: a tab coming back after it went quiet is a change too, since the rows left it out meanwhile.
   */
  const beat = (heartbeat: Heartbeat) =>
    run(
      sql.withTransaction(
        Effect.gen(function* () {
          // The focus before this heartbeat decides whether it changed, and an omitted focus keeps it.
          const before = yield* Effect.flatMap(
            sql`SELECT focus_panel, focus_anchor, following, presenting, invisible, seen_at FROM presence_leases
              WHERE thread = ${heartbeat.thread} AND participant = ${heartbeat.participant} AND session = ${heartbeat.session}
                AND expires_at > ${heartbeat.now}`,
            decodeFocus,
          )
          const renewed = before.length > 0
          const previous = renewed ? (before[0] ?? null) : null
          const kept = previous === null || previous.focus_panel === null ? null : { panel: previous.focus_panel, anchor: previous.focus_anchor }
          const focus = heartbeat.focus === undefined ? kept : heartbeat.focus
          const panel = focus === null ? null : focus.panel
          const anchor = focus === null ? null : focus.anchor
          const changed = renewed && ((previous?.focus_panel ?? null) !== panel || (previous?.focus_anchor ?? null) !== anchor)
          const following = heartbeat.following === undefined ? (previous?.following ?? null) : heartbeat.following
          const followChanged = renewed && (previous?.following ?? null) !== following
          const presenting = heartbeat.presenting === undefined ? (previous?.presenting ?? 0) === 1 : heartbeat.presenting
          const presentingChanged = renewed && ((previous?.presenting ?? 0) === 1) !== presenting
          // Turning a lease invisible or back is a change everyone else sees: the holder leaves or comes back.
          const invisibleChanged = renewed && ((previous?.invisible ?? 0) === 1) !== heartbeat.invisible
          if (renewed) {
            yield* sql`UPDATE presence_leases
              SET kind = ${heartbeat.kind}, via = ${heartbeat.via}, name = ${heartbeat.name}, run_id = ${heartbeat.runId},
                  focus_panel = ${panel}, focus_anchor = ${anchor}, focus_at = CASE WHEN ${changed ? 1 : 0} = 1 THEN ${heartbeat.now} ELSE focus_at END, following = ${following},
                  presenting = ${presenting ? 1 : 0}, invisible = ${heartbeat.invisible ? 1 : 0}, host = ${heartbeat.host}, owner = ${heartbeat.owner}, seen_at = ${heartbeat.now}, expires_at = ${heartbeat.expiresAt}
              WHERE thread = ${heartbeat.thread} AND participant = ${heartbeat.participant} AND session = ${heartbeat.session}
                AND expires_at > ${heartbeat.now}`
            return { joined: false, focusChanged: changed || followChanged || presentingChanged || invisibleChanged, seenBefore: previous?.seen_at ?? null }
          }

          yield* sql`INSERT OR REPLACE INTO presence_leases (thread, participant, session, kind, via, name, run_id, focus_panel, focus_anchor, focus_at, following, presenting, invisible, host, owner, since, seen_at, expires_at)
            VALUES (${heartbeat.thread}, ${heartbeat.participant}, ${heartbeat.session}, ${heartbeat.kind}, ${heartbeat.via}, ${heartbeat.name}, ${heartbeat.runId}, ${panel}, ${anchor}, ${heartbeat.now}, ${following}, ${presenting ? 1 : 0}, ${heartbeat.invisible ? 1 : 0}, ${heartbeat.host}, ${heartbeat.owner}, ${heartbeat.now}, ${heartbeat.now}, ${heartbeat.expiresAt})`

          return { joined: true, focusChanged: false, seenBefore: null }
        }),
      ),
    )

  /** Live leases of one thread, most recently seen first. */
  const live = (options: { readonly thread: string; readonly now: number; readonly limit: number }) =>
    run(
      Effect.flatMap(
        sql`SELECT participant, session, kind, via, name, run_id, focus_panel, focus_anchor, following, presenting, invisible, host, owner, since, seen_at FROM presence_leases
          WHERE thread = ${options.thread} AND expires_at > ${options.now} ORDER BY seen_at DESC LIMIT ${options.limit}`,
        decodeLeases,
      ),
    )

  /**
   * Every live lease of one participant (or of the leases an agent run announced), the latest move first: where a
   * follower goes. The caller filters out the threads its follower cannot read. `shown` leaves out the leases shown to
   * their holder only (M75): a follower never learns where those are; the holder's own announcements need them all.
   */
  const moves = (options: {
    readonly participant: string
    readonly runId: string | null
    readonly now: number
    readonly limit: number
    readonly shown?: boolean
  }) =>
    run(
      Effect.flatMap(
        sql`SELECT thread, run_id, focus_panel, focus_anchor FROM presence_leases
          WHERE (participant = ${options.participant} OR (${options.runId} IS NOT NULL AND run_id = ${options.runId})) AND expires_at > ${options.now}
            AND (${options.shown === true ? 1 : 0} = 0 OR invisible = 0)
          ORDER BY COALESCE(focus_at, since) DESC, seen_at DESC LIMIT ${options.limit}`,
        decodeMoves,
      ),
    )

  /**
   * Fresh leases on every thread (seen after `freshAfter`, or any live one of a person who hides being idle, as the
   * header shows it), most recently seen first, leaving out every participant that hides where it is or is Invisible,
   * and every lease shown to its holder only: the thread list's rows, where the thread itself is the place. The caller drops the threads its reader cannot read (and itself: an Invisible reader loses nothing).
   */
  const everywhere = (options: { readonly now: number; readonly freshAfter: number; readonly limit: number }) =>
    run(
      Effect.flatMap(
        sql`SELECT thread, participant, session, kind, via, name, run_id, focus_panel, focus_anchor, following, presenting, invisible, host, owner, since, seen_at FROM presence_leases
          WHERE expires_at > ${options.now} AND invisible = 0
            AND (seen_at > ${options.freshAfter} OR participant IN (SELECT participant FROM presence_prefs WHERE show_idle = 0))
            AND participant NOT IN (SELECT participant FROM presence_prefs WHERE share_where = 0 OR status IN ('invisible', 'invisible-peer'))
          ORDER BY seen_at DESC LIMIT ${options.limit}`,
        decodeEverywhere,
      ),
    )

  /** The participants that hid where they are: their leases stay, their focus reads as null. */
  const hidden = (participants: ReadonlyArray<string>) =>
    run(
      Effect.map(
        Effect.flatMap(sql`SELECT participant FROM presence_prefs WHERE share_where = 0`, decodeHidden),
        rows => new Set(rows.flatMap(row => (participants.includes(row.participant) ? [row.participant] : []))),
      ),
    )

  /**
   * One participant's stored choices, the defaults when it has no row: shares where, agents grouped, Visible, shows idle.
   * An unknown stored value reads as the default.
   */
  const prefsOf = (participant: string) =>
    run(
      Effect.map(
        Effect.flatMap(sql`SELECT share_where, agents, status, show_idle FROM presence_prefs WHERE participant = ${participant}`, decodePrefs),
        rows => {
          const row = rows[0]
          const agents: AgentsChoice = row?.agents === 'all' || row?.agents === 'hidden' ? row.agents : 'grouped'
          const invisible = row?.status === 'invisible' || row?.status === 'invisible-peer'
          const shareWhere = row?.share_where !== 0
          const status: PresenceStatus = invisible ? 'invisible' : shareWhere ? 'visible' : 'hide-where'

          return { status, where: shareWhere && !invisible, agents, showIdle: row?.show_idle !== 0 }
        },
      ),
    )

  /** Whether a participant shares where it is; sharing is the default, and an Invisible participant shares nothing. */
  const sharesWhere = (participant: string) => Effect.map(prefsOf(participant), prefs => prefs.where)

  /**
   * The participants among `participants` that are Invisible, or that chose not to show idle (M75). Another
   * installation's person is Invisible too while migration 010's `unknownInstallationKey` row for its id stands.
   */
  const invisibleAmong = (participants: ReadonlyArray<string>) =>
    run(
      Effect.map(Effect.flatMap(sql`SELECT participant FROM presence_prefs WHERE status IN ('invisible', 'invisible-peer')`, decodeHidden), rows => {
        const invisible = new Set(rows.map(row => row.participant))
        return new Set(
          participants.filter(participant => {
            const peer = PresenceKey.peerOf(participant)
            return invisible.has(participant) || (peer !== undefined && invisible.has(unknownInstallationKey(peer.id)))
          }),
        )
      }),
    )
  const hidingIdleAmong = (participants: ReadonlyArray<string>) =>
    run(
      Effect.map(
        Effect.flatMap(sql`SELECT participant FROM presence_prefs WHERE show_idle = 0`, decodeHidden),
        rows => new Set(rows.flatMap(row => (participants.includes(row.participant) ? [row.participant] : []))),
      ),
    )

  /**
   * Stores a status (M75): `hide-where` is `share_where = 0` with the status visible, so the older switch and this choice
   * stay one setting; `invisible` keeps `share_where` as it was, for the day the person shows again. Omitted fields keep
   * their value.
   */
  const setStatus = (options: { readonly participant: string; readonly status: PresenceStatus | undefined; readonly showIdle: boolean | undefined }) =>
    run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO presence_prefs (participant, share_where) VALUES (${options.participant}, 1) ON CONFLICT (participant) DO NOTHING`
          if (options.status === 'invisible') yield* sql`UPDATE presence_prefs SET status = 'invisible' WHERE participant = ${options.participant}`
          if (options.status === 'visible' || options.status === 'hide-where')
            yield* sql`UPDATE presence_prefs SET status = 'visible', share_where = ${options.status === 'visible' ? 1 : 0} WHERE participant = ${options.participant}`
          if (options.showIdle !== undefined)
            yield* sql`UPDATE presence_prefs SET show_idle = ${options.showIdle ? 1 : 0} WHERE participant = ${options.participant}`
        }),
      ),
    )

  /**
   * Remembers what another installation's heartbeat said of its person (M75), under its `presenceIdOf` key, so it never
   * reads as this installation's same-named person (PR #82 review 2, point 3): Invisible there holds here past the lease,
   * so the thread that person still has open (a hidden tab's live view) never shows them either. Stored as
   * `invisible-peer`, so a heartbeat without the mark turns back only what a heartbeat set, never a status the participant
   * chose here; a person never seen invisible gets no row. Any heartbeat of the id ends migration 010's `unknownInstallationKey`
   * row for it: from then on, what each installation says holds.
   */
  const rememberForwarded = (options: { readonly participant: string; readonly invisible: boolean }) => {
    const peer = PresenceKey.peerOf(options.participant)
    return run(
      Effect.gen(function* () {
        if (peer !== undefined) yield* sql`DELETE FROM presence_prefs WHERE participant = ${unknownInstallationKey(peer.id)}`
        yield* options.invisible
          ? sql`INSERT INTO presence_prefs (participant, share_where, status) VALUES (${options.participant}, 1, 'invisible-peer')
            ON CONFLICT (participant) DO UPDATE SET status = 'invisible-peer' WHERE status = 'visible'`
          : sql`UPDATE presence_prefs SET status = 'visible' WHERE participant = ${options.participant} AND status = 'invisible-peer'`
      }),
    )
  }

  const setSharesWhere = (options: { readonly participant: string; readonly where: boolean }) =>
    run(
      sql`INSERT INTO presence_prefs (participant, share_where) VALUES (${options.participant}, ${options.where ? 1 : 0})
        ON CONFLICT (participant) DO UPDATE SET share_where = excluded.share_where`,
    )

  /** How agents show to a participant; `grouped` is the default, and an unknown stored value reads as it. */
  const agentsOf = (participant: string) => Effect.map(prefsOf(participant), prefs => prefs.agents)

  /** Stores how agents show to a participant; a first row keeps sharing where (the default). */
  const setAgents = (options: { readonly participant: string; readonly agents: AgentsChoice }) =>
    run(
      sql`INSERT INTO presence_prefs (participant, share_where, agents) VALUES (${options.participant}, 1, ${options.agents})
        ON CONFLICT (participant) DO UPDATE SET agents = excluded.agents`,
    )

  /** Ends every presentation of one participant (hiding where ends presenting); returns the threads it presented on. */
  const stopPresenting = (participant: string) =>
    run(
      Effect.map(
        Effect.flatMap(sql`UPDATE presence_leases SET presenting = 0 WHERE participant = ${participant} AND presenting = 1 RETURNING thread`, decodeThreads),
        rows => [...new Set(rows.map(row => row.thread))],
      ),
    )

  /**
   * Who else presents on a thread now (M12): one presenter per thread at a time, so a second Present asks to take over. A
   * lapsed lease does not count, a stale one still does (its presenter only stepped away).
   */
  const presentersElse = (options: { readonly thread: string; readonly participant: string; readonly now: number }) =>
    run(
      Effect.map(
        Effect.flatMap(
          sql`SELECT DISTINCT participant FROM presence_leases
            WHERE thread = ${options.thread} AND participant != ${options.participant} AND presenting = 1 AND expires_at > ${options.now}`,
          decodeParticipants,
        ),
        rows => rows.map(row => row.participant),
      ),
    )

  /** A take over (M12): every other presentation on the thread ends, so the caller is its one presenter. */
  const handOver = (options: { readonly thread: string; readonly participant: string }) =>
    run(sql`UPDATE presence_leases SET presenting = 0 WHERE thread = ${options.thread} AND participant != ${options.participant} AND presenting = 1`)

  const leave = (options: { readonly thread: string; readonly participant: string; readonly session: string }) =>
    run(
      Effect.map(
        sql`DELETE FROM presence_leases WHERE thread = ${options.thread} AND participant = ${options.participant} AND session = ${options.session} RETURNING thread`,
        rows => rows.length > 0,
      ),
    )

  /**
   * Marks one person typing in a thread until `until`, and drops every lapsed flag on the way: no timer clears them.
   * Answers whether this keystroke started the flag (a change to announce) rather than renewing it.
   */
  const startTyping = (options: {
    readonly thread: string
    readonly participant: string
    readonly kind: WatcherKind
    readonly now: number
    readonly until: number
  }) =>
    run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM presence_typing WHERE until <= ${options.now}`
          const before = yield* sql`SELECT 1 FROM presence_typing WHERE thread = ${options.thread} AND participant = ${options.participant}`
          yield* sql`INSERT INTO presence_typing (thread, participant, kind, since, until)
            VALUES (${options.thread}, ${options.participant}, ${options.kind}, ${options.now}, ${options.until})
            ON CONFLICT (thread, participant) DO UPDATE SET kind = excluded.kind, until = excluded.until`

          return before.length === 0
        }),
      ),
    )

  /** Ends one person's typing in a thread (a send); answers whether a live flag went, so only a real change announces. */
  const stopTyping = (options: { readonly thread: string; readonly participant: string; readonly now: number }) =>
    run(
      Effect.map(
        Effect.flatMap(sql`DELETE FROM presence_typing WHERE thread = ${options.thread} AND participant = ${options.participant} RETURNING until`, decodeUntil),
        rows => rows.some(row => row.until > options.now),
      ),
    )

  /**
   * Live typing flags, leaving out each participant that hides where it is or is Invisible: typing in a thread is being there. Bounded
   * to the latest 500 (`typistsLimit`), as the leases are (`overviewLeases`): every overview follower reads this on each
   * notice, so a flood of flags (many threads, a buggy client) costs one bounded read, and past it the oldest go unshown.
   */
  const typists = (now: number) =>
    run(
      Effect.flatMap(
        sql`SELECT thread, participant, kind, since, until FROM presence_typing
          WHERE until > ${now} AND participant NOT IN (SELECT participant FROM presence_prefs WHERE share_where = 0 OR status IN ('invisible', 'invisible-peer'))
          ORDER BY since DESC LIMIT ${typistsLimit}`,
        decodeTyping,
      ),
    )

  return {
    expire,
    sweep,
    beat,
    live,
    moves,
    everywhere,
    leave,
    hidden,
    sharesWhere,
    setSharesWhere,
    prefsOf,
    invisibleAmong,
    hidingIdleAmong,
    setStatus,
    rememberForwarded,
    agentsOf,
    setAgents,
    startTyping,
    stopTyping,
    typists,
    stopPresenting,
    presentersElse,
    handOver,
  }
})

export type LeaseStore = Effect.Success<ReturnType<typeof makeLeaseStore>>
