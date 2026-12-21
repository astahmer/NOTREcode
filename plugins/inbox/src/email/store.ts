import type { Migration } from '@notrecode/storage'
import { transaction } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

/**
 * The email outbox: one row per person per notification event, which is also what keeps a re-published event from
 * mailing twice. A row is `held` while the person's quiet hours hold it, `queued` once the router lets it through, and
 * `sent` or `dropped` after, or `failed` with the relay's answer when it refused the mail for good (a 5xx). Only what a mail may carry is kept: the kind, the title and the subject's label, plus the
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
]

export const OutboxState = Schema.Literals(['held', 'queued', 'sent', 'dropped', 'failed'])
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

export interface OutboxEntry {
  readonly participant: string
  readonly eventKey: string
  readonly kind: string
  readonly severity: 'blocking' | 'failed' | 'ready' | 'info'
  readonly subject: { readonly kind: string; readonly id: string }
  /** The thread the event is about, or null: a mail goes only to someone who can still read it. */
  readonly thread: string | null
  /** The installation the router named this person under when the event arrived, or null (asked without one). */
  readonly installation: string | null
  readonly label: string | null
  readonly title: string
  readonly state: OutboxState
  /** The relay's answer for a `failed` row; null otherwise. */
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

const columns = 'participant, event_key, kind, severity, subject_kind, subject_id, thread, installation, label, title, state, reason, created_at, settled_at'

/** Settled rows are kept this long so a late re-publish of the same event still finds its row and sends nothing. */
const keepSettledMillis = 30 * 86_400_000

export const makeEmailOutbox = (input: { readonly sql: SqlClient.SqlClient }) => {
  const { sql } = input
  const atomically = <A, E>(effect: Effect.Effect<A, E>) => transaction(effect).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  return {
    /** Records one event for one person once; a second publish of the same event changes nothing and answers false. */
    add: (entry: Omit<OutboxEntry, 'createdAt' | 'settledAt' | 'reason'> & { readonly at: number; readonly reason?: string | null }) =>
      atomically(
        Effect.map(
          sql`INSERT INTO email_outbox (participant, event_key, kind, severity, subject_kind, subject_id, thread, installation, label, title, state, reason, created_at, settled_at)
            VALUES (${entry.participant}, ${entry.eventKey}, ${entry.kind}, ${entry.severity}, ${entry.subject.kind}, ${entry.subject.id}, ${entry.thread}, ${entry.installation}, ${entry.label}, ${entry.title}, ${entry.state}, ${entry.reason ?? null}, ${entry.at}, ${entry.state === 'held' || entry.state === 'queued' ? null : entry.at})
            ON CONFLICT (participant, event_key) DO NOTHING RETURNING event_key`,
          rows => rows.length > 0,
        ),
      ),
    inState: (state: OutboxState) =>
      Effect.flatMap(sql`SELECT ${sql.literal(columns)} FROM email_outbox WHERE state = ${state} ORDER BY participant, created_at`, rows =>
        Effect.map(decodeRows(rows), decoded => decoded.map(toEntry)),
      ),
    /** One person's mails the relay refused for good, newest first: what Settings › Notifications › Email lists. */
    failedFor: (participant: string, limit: number) =>
      Effect.flatMap(
        sql`SELECT ${sql.literal(columns)} FROM email_outbox WHERE participant = ${participant} AND state = 'failed'
          ORDER BY settled_at DESC, created_at DESC LIMIT ${limit}`,
        rows => Effect.map(decodeRows(rows), decoded => decoded.map(toEntry)),
      ),
    settle: (input: {
      readonly participant: string
      readonly eventKeys: ReadonlyArray<string>
      readonly state: OutboxState
      readonly at: number
      readonly reason?: string | undefined
    }) =>
      input.eventKeys.length === 0
        ? Effect.void
        : atomically(
            Effect.asVoid(
              sql`UPDATE email_outbox SET state = ${input.state}, settled_at = ${input.at}, reason = ${input.reason ?? null}
                WHERE participant = ${input.participant} AND ${sql.in('event_key', input.eventKeys)}`,
            ),
          ),
    prune: (now: number) =>
      atomically(Effect.asVoid(sql`DELETE FROM email_outbox WHERE state IN ('sent', 'dropped', 'failed') AND settled_at < ${now - keepSettledMillis}`)),
  }
}
export type EmailOutbox = ReturnType<typeof makeEmailOutbox>
