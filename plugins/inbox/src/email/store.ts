import type { Migration } from '@notrecode/storage'
import { transaction } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

/**
 * The email outbox: one row per person per notification event, which is also what keeps a re-published event from
 * mailing twice. A row is `held` while the person's quiet hours hold it, `queued` once the router lets it through,
 * `sending` while one loop hands it to the relay, and `sent` or `dropped` after, or `failed` with the relay's answer
 * when it refused the mail for good (a 5xx). It is `uncertain` when nobody heard whether the relay took it: such a mail
 * may have arrived, so it is shown and never sent again. Only what a mail may carry is kept: the kind, the title and the subject's label, plus the
 * subject reference the router is asked about again; never the event's body, payload or actions.
 */
export const migrations: ReadonlyArray<Migration> = [
  {
    // The slice suffix keeps the id from colliding with a sibling branch that adds an email table.
    id: '001-email-outbox-m46',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE email_outbox (
            participant TEXT NOT NULL,
            event_key TEXT NOT NULL,
            kind TEXT NOT NULL,
            severity TEXT NOT NULL,
            subject_kind TEXT NOT NULL,
            subject_id TEXT NOT NULL,
            label TEXT,
            title TEXT NOT NULL,
            state TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            settled_at INTEGER,
            PRIMARY KEY (participant, event_key)
          )`,
          sql`CREATE INDEX email_outbox_by_state ON email_outbox (state, participant, created_at)`,
        ]),
      ),
    ),
  },
  {
    // The thread the event is about, so a held or gathered mail is checked against the reader again when it goes out:
    // a thread unshared while the mail waited mails nobody its title. Additive: older rows read null (no thread).
    id: '002-email-outbox-thread-m46',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE email_outbox ADD COLUMN thread TEXT`)),
  },
  {
    // M51, additive: the installation the router named the recipient under, so a held mail is asked about again with the
    // same rules and quiet hours that held it; and the relay's answer when it refused a mail for good, so Settings can
    // say why it never arrived. Older rows read null for both (asked as before, no reason to show).
    id: '003-email-outbox-m51',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(Effect.all([sql`ALTER TABLE email_outbox ADD COLUMN installation TEXT`, sql`ALTER TABLE email_outbox ADD COLUMN reason TEXT`])),
    ),
  },
  {
    // When a `sending` row's claim ends: several loops share this table (a second server, a plugin generation still
    // finishing), so a mail is claimed before it is sent. Additive: no older row is `sending`.
    id: '004-email-outbox-sending-until',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE email_outbox ADD COLUMN sending_until INTEGER`)),
  },
]

export const OutboxState = Schema.Literals(['held', 'queued', 'sending', 'sent', 'dropped', 'failed', 'uncertain'])
export type OutboxState = typeof OutboxState.Type

const Row = Schema.Struct({
  participant: Schema.String,
  event_key: Schema.String,
  kind: Schema.String,
  severity: Schema.Literals(['blocking', 'failed', 'ready', 'info']),
  subject_kind: Schema.String,
  subject_id: Schema.String,
  thread: Schema.NullOr(Schema.String),
  installation: Schema.NullOr(Schema.String),
  label: Schema.NullOr(Schema.String),
  title: Schema.String,
  state: OutboxState,
  reason: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  settled_at: Schema.NullOr(Schema.Number),
})
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeKeys = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ event_key: Schema.String })))

export interface OutboxEntry {
  readonly participant: string
  /** The event's key on `add`; read back, the row's key as stored (scoped for a federated row), which `settle` takes. */
  readonly eventKey: string
  readonly kind: string
  readonly severity: 'blocking' | 'failed' | 'ready' | 'info'
  readonly subject: { readonly kind: string; readonly id: string }
  /** The thread the event is about, or null: a mail goes only to someone who can still read it. */
  readonly thread: string | null
  /**
   * The installation the router named this person under when the event arrived, null for this one: with the id, who the
   * row is for. A non-null installation is someone who lives there, mailed only at an address the owner gave for them.
   */
  readonly installation: string | null
  readonly label: string | null
  readonly title: string
  readonly state: OutboxState
  /** The relay's answer for a `failed` row, what went unheard for an `uncertain` one; null otherwise. */
  readonly reason: string | null
  readonly createdAt: number
  readonly settledAt: number | null
}

const toEntry = (row: typeof Row.Type): OutboxEntry => ({
  participant: row.participant,
  eventKey: row.event_key,
  kind: row.kind,
  severity: row.severity,
  subject: { kind: row.subject_kind, id: row.subject_id },
  thread: row.thread,
  installation: row.installation,
  label: row.label,
  title: row.title,
  state: row.state,
  reason: row.reason,
  createdAt: row.created_at,
  settledAt: row.settled_at,
})

/**
 * The row key of one event for one person. The table's primary key is `(participant, event_key)` from M46, when a
 * participant id named one local person; since the same id on another installation is another person (PR #82 review),
 * a federated row keeps its installation in the key as well, so `alice` here and `alice` on installation B each get
 * their own row for the same event instead of the second publish answering "already mailed". A local row's key is the
 * event key unchanged, so every row written before this reads, settles and deduplicates exactly as it did; scoping the
 * key rather than rebuilding the table keeps the change additive for an installation already running it.
 */
const storedKey = (installation: string | null, eventKey: string) =>
  installation === null ? eventKey : JSON.stringify(['installation', installation, eventKey])

const columns = 'participant, event_key, kind, severity, subject_kind, subject_id, thread, installation, label, title, state, reason, created_at, settled_at'

/** Settled rows are kept this long so a late re-publish of the same event still finds its row and sends nothing. */
const keepSettledMillis = 30 * 86_400_000

/** How long a claim lasts: past the two minutes one submission may take, so only a sender that died or froze lets it lapse. */
const sendingLeaseMillis = 5 * 60_000

const senderGone = 'NOTREcode stopped before it heard whether the relay took this mail; it may have arrived and is not sent again'

export const makeEmailOutbox = (input: { readonly sql: SqlClient.SqlClient }) => {
  const { sql } = input
  const atomically = <A, E>(effect: Effect.Effect<A, E>) => transaction(effect).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  return {
    /**
     * Records one event for one person once; a second publish of the same event changes nothing and answers false. A
     * person is their id and installation together: `eventKey` is the event's own key, scoped here for a federated row,
     * and an entry read back carries the key as stored, the one `settle` takes.
     */
    add: (entry: Omit<OutboxEntry, 'createdAt' | 'settledAt' | 'reason'> & { readonly at: number; readonly reason?: string | null }) =>
      atomically(
        Effect.map(
          sql`INSERT INTO email_outbox (participant, event_key, kind, severity, subject_kind, subject_id, thread, installation, label, title, state, reason, created_at, settled_at)
            VALUES (${entry.participant}, ${storedKey(entry.installation, entry.eventKey)}, ${entry.kind}, ${entry.severity}, ${entry.subject.kind}, ${entry.subject.id}, ${entry.thread}, ${entry.installation}, ${entry.label}, ${entry.title}, ${entry.state}, ${entry.reason ?? null}, ${entry.at}, ${entry.state === 'held' || entry.state === 'queued' ? null : entry.at})
            ON CONFLICT (participant, event_key) DO NOTHING RETURNING event_key`,
          rows => rows.length > 0,
        ),
      ),
    inState: (state: OutboxState) =>
      Effect.flatMap(sql`SELECT ${sql.literal(columns)} FROM email_outbox WHERE state = ${state} ORDER BY participant, created_at`, rows =>
        Effect.map(decodeRows(rows), decoded => decoded.map(toEntry)),
      ),
    /**
     * One person's mails the relay refused for good or may not have taken, newest first: what Settings › Notifications › Email lists. The
     * person is an id and an installation (null for this one), so `alice` from installation B never reads the refusals of
     * the `alice` who lives here.
     */
    failedFor: (who: { readonly participant: string; readonly installation: string | null }, limit: number) =>
      Effect.flatMap(
        sql`SELECT ${sql.literal(columns)} FROM email_outbox WHERE participant = ${who.participant} AND installation IS ${who.installation} AND state IN ('failed', 'uncertain')
          ORDER BY settled_at DESC, created_at DESC LIMIT ${limit}`,
        rows => Effect.map(decodeRows(rows), decoded => decoded.map(toEntry)),
      ),
    /**
     * Takes one person's queued rows for sending and answers the keys this caller got: a row another loop took, sent or
     * dropped since it was read is not among them, so no mail goes out twice.
     */
    claim: (input: { readonly participant: string; readonly installation: string | null; readonly eventKeys: ReadonlyArray<string>; readonly at: number }) =>
      atomically(
        Effect.flatMap(
          sql`UPDATE email_outbox SET state = 'sending', sending_until = ${input.at + sendingLeaseMillis}
            WHERE participant = ${input.participant} AND installation IS ${input.installation} AND state = 'queued' AND ${sql.in('event_key', input.eventKeys)}
            RETURNING event_key`,
          rows => Effect.map(decodeKeys(rows), decoded => new Set(decoded.map(row => row.event_key))),
        ),
      ),
    /** Marks the mails whose sender never came back: sending them again could mail twice, so the person is told instead. */
    settleLapsed: (now: number) =>
      atomically(
        Effect.asVoid(
          sql`UPDATE email_outbox SET state = 'uncertain', settled_at = ${now}, reason = ${senderGone} WHERE state = 'sending' AND sending_until < ${now}`,
        ),
      ),
    /**
     * Settles rows by the keys `inState` read them with, for one person: their id and installation together. Only rows
     * still in one of the `from` states change, so a loop that read a row before another one sent it cannot put it back.
     */
    settle: (input: {
      readonly participant: string
      readonly installation: string | null
      readonly eventKeys: ReadonlyArray<string>
      readonly from: ReadonlyArray<OutboxState>
      readonly state: OutboxState
      readonly at: number
      readonly reason?: string | undefined
    }) =>
      input.eventKeys.length === 0
        ? Effect.void
        : atomically(
            Effect.asVoid(
              sql`UPDATE email_outbox SET state = ${input.state}, settled_at = ${input.at}, reason = ${input.reason ?? null}
                WHERE participant = ${input.participant} AND installation IS ${input.installation} AND ${sql.in('state', input.from)} AND ${sql.in('event_key', input.eventKeys)}`,
            ),
          ),
    prune: (now: number) =>
      atomically(
        Effect.asVoid(sql`DELETE FROM email_outbox WHERE state IN ('sent', 'dropped', 'failed', 'uncertain') AND settled_at < ${now - keepSettledMillis}`),
      ),
  }
}
