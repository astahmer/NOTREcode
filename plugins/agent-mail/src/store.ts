import { type Migration, migrate } from '@notrecode/storage'
import { Effect, Option, PubSub, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Mail, MailFailure, MailState, RecipientKind } from './contracts.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-agent-mail',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all(
        [
          sql`CREATE TABLE agent_mail (
            id TEXT PRIMARY KEY,
            from_id TEXT NOT NULL,
            from_kind TEXT NOT NULL,
            from_thread TEXT,
            to_address TEXT NOT NULL,
            to_kind TEXT NOT NULL,
            thread TEXT,
            agent TEXT,
            body TEXT NOT NULL,
            reply_to TEXT,
            depth INTEGER NOT NULL,
            state TEXT NOT NULL,
            reason TEXT,
            message_id TEXT,
            run_id TEXT,
            answer_id TEXT,
            created_at INTEGER NOT NULL,
            delivered_at INTEGER,
            read_at INTEGER,
            answered_at INTEGER
          )`,
          sql`CREATE INDEX agent_mail_pair ON agent_mail (from_id, to_address, created_at)`,
          sql`CREATE INDEX agent_mail_run ON agent_mail (run_id)`,
          sql`CREATE INDEX agent_mail_thread ON agent_mail (thread, created_at)`,
          sql`CREATE TABLE agent_mailboxes (address TEXT PRIMARY KEY, thread TEXT NOT NULL, created_at INTEGER NOT NULL)`,
        ],
        { discard: true },
      ),
    ),
  },
  {
    // The posted message's seq: a step whose prompt reached it (`agent.step.promptThrough`) read the mail.
    id: '002-agent-mail-message-seq',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE agent_mail ADD COLUMN message_seq INTEGER`)),
  },
  {
    // Where the answer to a peer's mail is pushed, and which of the peer's mails it answers (a plain `peers.call agents.send`).
    id: '003-agent-mail-reply-address',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all([sql`ALTER TABLE agent_mail ADD COLUMN reply_thread TEXT`, sql`ALTER TABLE agent_mail ADD COLUMN reply_mail TEXT`], { discard: true }),
    ),
  },
  {
    // The mail this one follows (the one it answers, or the one that woke the turn that sent it): the loop guard walks it.
    id: '004-agent-mail-parent',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE agent_mail ADD COLUMN parent TEXT`)),
  },
  {
    // The rate limit counts a sending thread's mail: every Claude Code child shares one MCP identity.
    id: '005-agent-mail-thread-pair',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE INDEX agent_mail_thread_pair ON agent_mail (from_thread, to_address, created_at)`),
    ),
  },
]

const Row = Schema.Struct({
  id: Schema.String,
  from_id: Schema.String,
  from_kind: Schema.String,
  from_thread: Schema.NullOr(Schema.String),
  to_address: Schema.String,
  to_kind: RecipientKind,
  thread: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(Schema.String),
  body: Schema.String,
  reply_to: Schema.NullOr(Schema.String),
  depth: Schema.Number,
  state: MailState,
  reason: Schema.NullOr(Schema.String),
  message_id: Schema.NullOr(Schema.String),
  message_seq: Schema.NullOr(Schema.Number),
  run_id: Schema.NullOr(Schema.String),
  answer_id: Schema.NullOr(Schema.String),
  reply_thread: Schema.NullOr(Schema.String),
  reply_mail: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  delivered_at: Schema.NullOr(Schema.Number),
  read_at: Schema.NullOr(Schema.Number),
  answered_at: Schema.NullOr(Schema.Number),
})
type Row = typeof Row.Type
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const Counted = Schema.Struct({ count: Schema.Number })
const decodeCount = Schema.decodeUnknownEffect(Schema.Array(Counted))
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))
const MailboxRow = Schema.Struct({ thread: Schema.String })
const decodeMailbox = Schema.decodeUnknownEffect(Schema.Array(MailboxRow))

/** Who the rate limit counts: the thread a mail was sent from, or the participant when it was sent from none. */
export interface Sender {
  readonly id: string
  readonly thread: string | null
}

/** A mail waiting in its thread's message queue: the queue posts it under `queuedId` as the correlation id. */
export interface Waiting {
  readonly id: string
  readonly thread: string
  readonly queuedId: string
}

/** A delivered mail whose read state a later turn may settle: where it was posted and at which seq. */
export interface Unread {
  readonly id: string
  readonly thread: string
  readonly messageSeq: number
}

const toMail = (row: Row): Mail => ({
  id: row.id,
  from: { id: row.from_id, kind: row.from_kind },
  fromThread: row.from_thread,
  to: row.to_address,
  toKind: row.to_kind,
  thread: row.thread,
  agent: row.agent,
  body: row.body,
  replyTo: row.reply_to,
  depth: row.depth,
  state: row.state,
  reason: row.reason,
  // While a mail waits in its thread's queue the column holds the queue row's id: no message exists yet.
  messageId: row.state === 'queued' ? null : row.message_id,
  runId: row.run_id,
  answerId: row.answer_id,
  reply: row.reply_thread === null ? null : { thread: row.reply_thread, mail: row.reply_mail },
  createdAt: row.created_at,
  deliveredAt: row.delivered_at,
  readAt: row.read_at,
  answeredAt: row.answered_at,
})

const storage = (what: string) => (cause: unknown) =>
  new MailFailure({ message: `${what}: ${String(cause)}`, hint: 'Check the installation database (notre doctor), then retry.' })

export interface NewMail {
  readonly id: string
  readonly from: { readonly id: string; readonly kind: string }
  readonly fromThread: string | null
  readonly to: string
  readonly toKind: Mail['toKind']
  readonly agent: string | null
  readonly body: string
  readonly replyTo: string | null
  /** The mail this one follows: the one it answers, or the one that woke the turn that sent it. */
  readonly parent: string | null
  /** Where a peer's answer goes, when this mail came from a peer that named a reply address. */
  readonly reply?: Mail['reply'] | null
  readonly depth: number
  readonly state: 'queued' | 'refused'
  readonly reason: string | null
  readonly at: number
}

export interface MailFilter {
  /** Rows matching any of these: (column, value) pairs ORed together. */
  readonly any: ReadonlyArray<{ readonly column: 'agent' | 'thread' | 'from_thread' | 'from_id' | 'to_address'; readonly value: string }>
  readonly thread: string | undefined
  readonly state: Mail['state'] | undefined
  readonly limit: number
}

/** The mail rows and per-agent mailbox threads, plus an in-process feed of every change (`agents.mail.watch`-style waits). */
export const makeStore = Effect.gen(function* () {
  yield* migrate({ plugin: 'agent-mail', migrations })
  const sql = yield* SqlClient.SqlClient
  // A watcher more than 1024 changes behind loses the oldest; `agents.mail.watch { id }` starts from the row, and agents.read is the record.
  const changes = yield* PubSub.sliding<Mail>(1_024)

  const get = (id: string) =>
    Effect.flatMap(sql`SELECT * FROM agent_mail WHERE id = ${id}`, decodeRows).pipe(
      Effect.map(rows => Option.map(Option.fromUndefinedOr(rows[0]), toMail)),
      Effect.mapError(storage('read mail')),
    )

  /** The mails whose id starts with `prefix`: what a shortened id may name. */
  const matching = (prefix: string) =>
    Effect.flatMap(sql`SELECT * FROM agent_mail WHERE id >= ${prefix} AND id < ${`${prefix}\uffff`} ORDER BY id LIMIT 20`, decodeRows).pipe(
      Effect.map(rows => rows.map(toMail)),
      Effect.mapError(storage('read mail')),
    )

  /** Re-reads the row after a write and publishes it, so watchers see the committed state. */
  const publish = (id: string) =>
    Effect.flatMap(get(id), mail =>
      Option.isSome(mail)
        ? Effect.as(PubSub.publish(changes, mail.value), mail.value)
        : Effect.fail(
            new MailFailure({
              message: `mail ${id} vanished between the write and the re-read`,
              hint: 'Another process removed the row: list the mailbox again (`agents.mail`), and retry the send if it is missing.',
            }),
          ),
    )

  const insert = (mail: NewMail) =>
    sql`INSERT INTO agent_mail (id, from_id, from_kind, from_thread, to_address, to_kind, agent, body, reply_to, depth, state, reason, created_at, reply_thread, reply_mail, parent)
      VALUES (${mail.id}, ${mail.from.id}, ${mail.from.kind}, ${mail.fromThread}, ${mail.to}, ${mail.toKind}, ${mail.agent}, ${mail.body},
        ${mail.replyTo}, ${mail.depth}, ${mail.state}, ${mail.reason}, ${mail.at}, ${mail.reply?.thread ?? null}, ${mail.reply?.mail ?? null}, ${mail.parent})`.pipe(
      Effect.mapError(storage('record mail')),
      Effect.andThen(publish(mail.id)),
    )

  const delivered = (input: {
    readonly id: string
    readonly thread: string | null
    readonly agent: string | null
    readonly messageId: string | null
    readonly messageSeq: number | null
    readonly runId: string | null
    readonly at: number
  }) =>
    sql`UPDATE agent_mail SET state = CASE WHEN read_at IS NULL THEN 'delivered' ELSE 'read' END, thread = ${input.thread}, agent = COALESCE(${input.agent}, agent),
        message_id = ${input.messageId}, message_seq = ${input.messageSeq}, run_id = ${input.runId}, delivered_at = ${input.at}
      WHERE id = ${input.id} AND state = 'queued'`.pipe(Effect.mapError(storage('record delivery')), Effect.andThen(publish(input.id)))

  /** The recipient's running turn could not take the mail: it stays `queued`, naming the queue row that will post it. */
  const waits = (input: { readonly id: string; readonly thread: string; readonly agent: string | null; readonly queuedId: string }) =>
    sql`UPDATE agent_mail SET thread = ${input.thread}, agent = COALESCE(${input.agent}, agent), message_id = ${input.queuedId}
      WHERE id = ${input.id} AND state = 'queued'`.pipe(Effect.mapError(storage('record the queued mail')), Effect.andThen(publish(input.id)))

  /** Only forward: a mail already answered keeps its state (a reply can be recorded before the read event arrives). */
  const read = (input: { readonly id: string; readonly runId: string | null; readonly at: number }) =>
    sql`UPDATE agent_mail SET state = 'read', read_at = ${input.at}, run_id = COALESCE(${input.runId}, run_id)
      WHERE id = ${input.id} AND state = 'delivered'`.pipe(Effect.mapError(storage('record read')), Effect.andThen(publish(input.id)))

  const answered = (input: { readonly id: string; readonly answerId: string; readonly at: number }) =>
    sql`UPDATE agent_mail SET state = 'answered', answered_at = ${input.at}, answer_id = ${input.answerId}, read_at = COALESCE(read_at, ${input.at})
      WHERE id = ${input.id} AND state IN ('queued', 'delivered', 'read')`.pipe(Effect.mapError(storage('record answer')), Effect.andThen(publish(input.id)))

  /** Delivered mails posted to a thread that no turn has read yet (the durable read check settles them). */
  const unread = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.succeed<ReadonlyArray<Unread>>([])
      : Effect.flatMap(
          sql`SELECT * FROM agent_mail WHERE ${sql.in('id', ids)} AND state = 'delivered' AND thread IS NOT NULL AND message_seq IS NOT NULL AND to_kind != 'human'`,
          decodeRows,
        ).pipe(
          Effect.map(rows =>
            rows.flatMap(row => (row.thread === null || row.message_seq === null ? [] : [{ id: row.id, thread: row.thread, messageSeq: row.message_seq }])),
          ),
          Effect.mapError(storage('read mail')),
        )

  /** The mails sent to these threads that no turn is known to have read: not posted yet, or posted and unread. */
  const waitingIn = (threads: ReadonlyArray<string>) =>
    threads.length === 0
      ? Effect.succeed<ReadonlyArray<Mail>>([])
      : Effect.flatMap(
          sql`SELECT * FROM agent_mail WHERE state = 'delivered' AND to_kind != 'human' AND ${sql.in('thread', threads)}
            UNION ALL SELECT * FROM agent_mail WHERE state = 'queued' AND to_kind != 'human' AND (${sql.in('thread', threads)} OR ${sql.in(
              'to_address',
              threads.map(thread => `thread:${thread}`),
            )})`,
          decodeRows,
        ).pipe(
          Effect.map(rows => rows.map(toMail)),
          Effect.mapError(storage('read waiting mail')),
        )

  /** Mails that wait in their thread's message queue, as far as this table knows (`settle` looks for their posts). */
  const waiting = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.succeed<ReadonlyArray<Waiting>>([])
      : Effect.flatMap(
          sql`SELECT * FROM agent_mail WHERE ${sql.in('id', ids)} AND state = 'queued' AND thread IS NOT NULL AND message_id IS NOT NULL`,
          decodeRows,
        ).pipe(
          Effect.map(rows =>
            rows.flatMap(row => (row.thread === null || row.message_id === null ? [] : [{ id: row.id, thread: row.thread, queuedId: row.message_id }])),
          ),
          Effect.mapError(storage('read mail')),
        )

  /**
   * A person read the notice for one mail: the mail is read, when it is theirs and still live. A read that lands between
   * the notice's publication and the mail's delivery is kept on the queued row, and `delivered` carries it forward, so
   * the two paths settle once whichever commits first and a repeated receipt changes nothing.
   */
  const receipt = (input: { readonly id: string; readonly recipient: string; readonly at: number }) =>
    Effect.flatMap(
      sql`UPDATE agent_mail SET state = CASE WHEN state = 'delivered' THEN 'read' ELSE state END, read_at = COALESCE(read_at, ${input.at})
        WHERE id = ${input.id} AND to_kind = 'human' AND to_address = ${input.recipient} AND state IN ('queued', 'delivered') RETURNING id`,
      rows => Effect.flatMap(decodeIds(rows), ids => Effect.forEach(ids, row => publish(row.id))),
    ).pipe(Effect.mapError(storage('record read')))

  const failed = (input: { readonly id: string; readonly reason: string }) =>
    sql`UPDATE agent_mail SET state = 'failed', reason = ${input.reason} WHERE id = ${input.id} AND state = 'queued'`.pipe(
      Effect.mapError(storage('record failure')),
      Effect.andThen(publish(input.id)),
    )

  const fromSender = (sender: Sender) => (sender.thread === null ? sql`from_id = ${sender.id} AND from_thread IS NULL` : sql`from_thread = ${sender.thread}`)

  /** Mails one sender sent to one address since `since`, refusals excluded: the rate limit's count. */
  const sentSince = (input: { readonly sender: Sender; readonly to: string; readonly since: number }) =>
    Effect.flatMap(
      sql`SELECT COUNT(*) AS count FROM agent_mail WHERE ${fromSender(input.sender)} AND to_address = ${input.to} AND created_at > ${input.since} AND state != 'refused'`,
      decodeCount,
    ).pipe(
      Effect.map(rows => rows[0]?.count ?? 0),
      Effect.mapError(storage('count mail')),
    )

  /** Mails the rate limit already refused from one sender to one address since `since`: only the first is announced. */
  const rateRefusedSince = (input: { readonly sender: Sender; readonly to: string; readonly since: number }) =>
    Effect.flatMap(
      sql`SELECT COUNT(*) AS count FROM agent_mail WHERE ${fromSender(input.sender)} AND to_address = ${input.to} AND created_at > ${input.since} AND state = 'refused' AND reason LIKE 'rate limit:%'`,
      decodeCount,
    ).pipe(
      Effect.map(rows => rows[0]?.count ?? 0),
      Effect.mapError(storage('count refused mail')),
    )

  /** How many live answers a mail already has (refused ones do not count): a mailbox thread takes a bounded number. */
  const answersTo = (id: string) =>
    sql`SELECT COUNT(*) AS count FROM agent_mail WHERE reply_to = ${id} AND state != 'refused'`.pipe(
      Effect.flatMap(decodeCount),
      Effect.map(rows => rows[0]?.count ?? 0),
      Effect.mapError(storage('count answers')),
    )

  /** The deepest mail a turn read (or is about to read): mail sent from that turn follows it, one hop deeper. */
  const ofRun = (runId: string) =>
    Effect.flatMap(sql`SELECT * FROM agent_mail WHERE run_id = ${runId} AND state != 'refused' ORDER BY depth DESC LIMIT 1`, decodeRows).pipe(
      Effect.map(rows => Option.map(Option.fromUndefinedOr(rows[0]), toMail)),
      Effect.mapError(storage('read mail')),
    )

  /** A mail and the mails it follows, nearest first, at most `limit` of them. */
  const chain = (input: { readonly id: string; readonly limit: number }) =>
    Effect.flatMap(
      sql`WITH RECURSIVE chain(id, parent, step) AS (
          SELECT id, parent, 0 FROM agent_mail WHERE id = ${input.id}
          UNION ALL SELECT agent_mail.id, agent_mail.parent, chain.step + 1 FROM agent_mail JOIN chain ON agent_mail.id = chain.parent WHERE chain.step + 1 < ${input.limit}
        )
        SELECT agent_mail.* FROM chain JOIN agent_mail ON agent_mail.id = chain.id ORDER BY chain.step`,
      decodeRows,
    ).pipe(
      Effect.map(rows => rows.map(toMail)),
      Effect.mapError(storage('read mail chain')),
    )

  const list = (filter: MailFilter) => {
    const any = filter.any.length === 0 ? sql`1 = 1` : sql.or(filter.any.map(entry => sql`${sql(entry.column)} = ${entry.value}`))
    const thread = filter.thread === undefined ? sql`1 = 1` : sql`(thread = ${filter.thread} OR from_thread = ${filter.thread})`
    const state = filter.state === undefined ? sql`1 = 1` : sql`state = ${filter.state}`
    return Effect.flatMap(
      // Newest first, and `rowid` breaks a same-millisecond tie: ids are random, so ordering by them would list answers
      // that arrived in one millisecond in any order, and a reader would see an older answer above a newer one.
      sql`SELECT * FROM agent_mail WHERE ${any} AND ${thread} AND ${state} ORDER BY created_at DESC, rowid DESC LIMIT ${filter.limit}`,
      decodeRows,
    ).pipe(
      Effect.map(rows => rows.map(toMail)),
      Effect.mapError(storage('list mail')),
    )
  }

  const mailbox = (address: string) =>
    Effect.flatMap(sql`SELECT thread FROM agent_mailboxes WHERE address = ${address}`, decodeMailbox).pipe(
      Effect.map(rows => Option.map(Option.fromUndefinedOr(rows[0]), row => row.thread)),
      Effect.mapError(storage('read mailbox')),
    )

  const saveMailbox = (input: { readonly address: string; readonly thread: string; readonly at: number }) =>
    sql`INSERT INTO agent_mailboxes (address, thread, created_at) VALUES (${input.address}, ${input.thread}, ${input.at}) ON CONFLICT (address) DO NOTHING`.pipe(
      Effect.mapError(storage('record mailbox')),
      Effect.andThen(mailbox(input.address)),
      Effect.map(Option.getOrElse(() => input.thread)),
    )

  return {
    get,
    matching,
    insert,
    delivered,
    waits,
    waiting,
    read,
    answered,
    failed,
    unread,
    waitingIn,
    receipt,
    sentSince,
    rateRefusedSince,
    answersTo,
    ofRun,
    chain,
    list,
    mailbox,
    saveMailbox,
    changes,
  }
})

export type Store = Effect.Success<typeof makeStore>
