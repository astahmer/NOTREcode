import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Clock, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type HistoryEntry, WorkstreamFailure } from './contracts.ts'
import { WorkstreamHeadline } from './headline.ts'
import { type WorkFile, WorkstreamMarkdown } from './markdown.ts'

/**
 * The board's change history as the workstream operations make it (plugins/workstream/README.md):
 * one row per changed field of one item, with who made it, from which surface, in which thread, old → new. The
 * operations append only after their write succeeded, so a preview or a refused call leaves nothing.
 */

/** One field of one item that a call changed. */
export interface FieldChange {
  readonly item: string
  readonly field: string
  readonly before: string | null
  readonly after: string | null
}

/** The fields of an ask a history row follows, each as the one string a row prints. */
const askFields = (ask: {
  readonly text: string
  readonly state: string
  readonly answer: string | null
  readonly revs: ReadonlyArray<string>
  readonly dupe: string | null
  readonly reason: string | null
  readonly subject: string | null
  readonly questions: ReadonlyArray<{ readonly decision: { readonly option: string; readonly by: string; readonly date: string } | null }>
}): ReadonlyArray<readonly [string, string | null]> => [
  ['text', ask.text],
  ['state', ask.state],
  ['answer', ask.answer],
  ['revs', ask.revs.length === 0 ? null : ask.revs.join(' ')],
  ['dupe', ask.dupe],
  ['reason', ask.reason],
  ['subject', ask.subject],
  ...ask.questions.map(
    (question, index) =>
      [`decision ${String(index + 1)}`, question.decision === null ? null : `${question.decision.option} by ${question.decision.by}`] as const,
  ),
]

/** The fields of a checklist item a history row follows: the author's status word, the words, the box. */
const itemFields = (item: { readonly text: string; readonly checked: boolean }): ReadonlyArray<readonly [string, string | null]> => {
  const headline = WorkstreamHeadline.of(item.text)
  return [
    ['status', headline.label],
    ['text', headline.note],
    ['done', item.checked ? 'yes' : 'no'],
  ]
}

/** What changed between two snapshots of one item or ask, in field order. */
const fieldChanges = (input: { readonly item: string; readonly before: ReturnType<typeof askFields>; readonly after: ReturnType<typeof askFields> }) => {
  const before = new Map(input.before)
  return input.after.flatMap(([field, value]): ReadonlyArray<FieldChange> => {
    const old = before.get(field) ?? null
    return old === value ? [] : [{ item: input.item, field, before: old, after: value }]
  })
}

type Fields = ReturnType<typeof itemFields>

/** Every item and ask with an id in these files, with the words a created or removed row prints and its fields. */
const nodesOf = (files: ReadonlyArray<WorkFile>) => {
  const nodes = new Map<string, { readonly path: string; readonly title: string; readonly fields: Fields }>()
  for (const file of files) {
    for (const item of file.items)
      if (item.id !== null) nodes.set(item.id, { path: file.path, title: WorkstreamHeadline.of(item.text).title, fields: itemFields(item) })
    for (const ask of file.asks) nodes.set(ask.id, { path: file.path, title: ask.title, fields: askFields(ask) })
  }
  return nodes
}

/**
 * What one commit did to the items of the files it changed, by item id: created, removed, moved to another file, and
 * each field that changed. A line reflowed with no field change is no row (the research's noise rule).
 */
const fileChanges = (input: { readonly before: ReadonlyArray<WorkFile>; readonly after: ReadonlyArray<WorkFile> }): ReadonlyArray<FieldChange> => {
  const before = nodesOf(input.before)
  const after = nodesOf(input.after)
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort()
  return ids.flatMap((item): ReadonlyArray<FieldChange> => {
    const old = before.get(item)
    const next = after.get(item)
    if (old === undefined) return next === undefined ? [] : [{ item, field: 'created', before: null, after: next.title }]
    if (next === undefined) return [{ item, field: 'removed', before: old.title, after: null }]
    const moved: ReadonlyArray<FieldChange> = old.path === next.path ? [] : [{ item, field: 'file', before: old.path, after: next.path }]
    return [...moved, ...fieldChanges({ item, before: old.fields, after: next.fields })]
  })
}

/** A diff line read alone, as the one line of a work file: a line that is no item, or is malformed, reads as nothing. */
const linesAsFiles = (path: string, lines: ReadonlyArray<string>): ReadonlyArray<WorkFile> =>
  lines.flatMap(line => {
    const file = WorkstreamMarkdown.parse({ path, text: ['---', 'work: workstream', 'id: 00000000', '---', line].join('\n') })
    return file === undefined ? [] : [file]
  })

/**
 * What one commit did to the items, from its diff alone: the removed lines are the items before, the added ones after,
 * so a line moved between files reads as `file`. Sub-lines under an ask (its questions) are not read this way.
 */
const diffChanges = (files: ReadonlyArray<{ readonly path: string; readonly removed: ReadonlyArray<string>; readonly added: ReadonlyArray<string> }>) =>
  fileChanges({
    before: files.flatMap(file => linesAsFiles(file.path, file.removed)),
    after: files.flatMap(file => linesAsFiles(file.path, file.added)),
  })

const checkbox = /^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*)$/u
const leadingStatus = /^\*\*[A-Z][A-Z -]{0,22}[A-Z]\*\*\s+/u

/**
 * An item's checklist line with one field put back: its box (`done`) or its author's status word (`status`), every other
 * word and mark kept. Its words (`text`) are not rebuilt: the history keeps them as plain text, the line holds Markdown.
 */
const itemLineWith = (input: { readonly line: string; readonly field: string; readonly value: string | null }): string | undefined => {
  const match = checkbox.exec(input.line)
  if (match === null) return undefined
  const [, open = '', box = ' ', close = '', body = ''] = match
  if (input.field === 'done') return `${open}${input.value === 'yes' ? 'x' : ' '}${close}${body}`
  if (input.field !== 'status') return undefined
  const words = body.replace(leadingStatus, '')
  return `${open}${box}${close}${input.value === null ? words : `**${input.value.toUpperCase()}** ${words}`}`
}

const migration = {
  id: '003-workstream-history',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(
      sql`CREATE TABLE workstream_history (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        root TEXT NOT NULL,
        item TEXT NOT NULL,
        field TEXT NOT NULL,
        before TEXT,
        after TEXT,
        operation TEXT NOT NULL,
        actor_kind TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        on_behalf_of TEXT,
        channel TEXT,
        thread TEXT
      )`,
    ),
  ),
}

const storageFailure = (cause: { readonly message: string }) =>
  new WorkstreamFailure({
    message: `the workstream history could not be read or written: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

/**
 * The changes per trunk commit, kept by commit id: a landed commit never changes, so a history page parses it once per
 * installation instead of once per run. It is a rebuildable projection, never the source of truth
 * (`plugins/workstream/README.md`), and a row names the work roots it was read under, because another
 * `workstream.roots` reads other paths.
 */
const cacheMigration = {
  id: '004-workstream-commit-changes',
  run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.asVoid(
      sql`CREATE TABLE workstream_commit_changes (
        commit_id TEXT NOT NULL,
        roots TEXT NOT NULL,
        at INTEGER NOT NULL,
        changes TEXT NOT NULL,
        PRIMARY KEY (commit_id, roots)
      )`,
    ),
  ),
}

/** How long a parsed commit stays cached; an older one is re-diffed, which is the same answer at a bounded disk cost. */
const cacheRetention = 90 * 24 * 3_600_000

const decodeCachedRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ commit: Schema.String, changes: Schema.String })))
const decodeCount = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ count: Schema.Int })))
/** The changes a cached row holds, as JSON: one declaration decodes a row and writes it, so the two never drift. */
const CachedChanges = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ item: Schema.String, field: Schema.String, before: Schema.NullOr(Schema.String), after: Schema.NullOr(Schema.String) })),
)
const decodeCachedChanges = Schema.decodeUnknownOption(CachedChanges)
const encodeCachedChanges = Schema.encodeSync(CachedChanges)

/** The cached changes a row holds, or none when the row is unreadable: the cache is never authoritative. */
const cachedOf = (text: string): ReadonlyArray<FieldChange> => Option.getOrElse(decodeCachedChanges(text), () => [])

const makeStore = (sql: SqlClient.SqlClient) => {
  /**
   * Appends what one call changed, as its caller: the participant, whoever it acts for, the surface and the thread. A
   * failed append is logged and never fails the call, whose write already happened.
   */
  const record = (input: { readonly root: string; readonly operation: string; readonly changes: ReadonlyArray<FieldChange> }) =>
    Effect.gen(function* () {
      if (input.changes.length === 0) return
      const invocation = yield* CurrentInvocation
      const at = yield* Clock.currentTimeMillis
      const actor = invocation.participant
      yield* sql
        .withTransaction(
          Effect.forEach(
            input.changes,
            change =>
              sql`INSERT INTO workstream_history (at, root, item, field, before, after, operation, actor_kind, actor_id, on_behalf_of, channel, thread)
                VALUES (${at}, ${input.root}, ${change.item}, ${change.field}, ${change.before}, ${change.after}, ${input.operation},
                        ${actor.kind}, ${actor.id}, ${actor.onBehalfOf?.id ?? null}, ${invocation.channel ?? null}, ${invocation.scope.thread ?? null})`,
            { discard: true },
          ),
        )
        .pipe(Effect.mapError(storageFailure))
    }).pipe(
      Effect.catchTag('WorkstreamFailure', failure => Effect.logWarning(`workstream history not recorded for ${input.operation}: ${failure.message}`)),
      Effect.withSpan('workstream history record', { attributes: { operation: input.operation, changes: input.changes.length } }),
    )
  /** The recorded rows of one repository, newest first, narrowed in SQL so a long history reads only what is asked. */
  const list = (input: {
    readonly root: string
    readonly item?: string | undefined
    readonly actor?: string | undefined
    readonly since: number
    readonly limit: number
    readonly seq?: number | undefined
  }) =>
    sql`SELECT seq, at, root, item, field, before, after, operation, actor_kind AS "actorKind", actor_id AS "actorId",
          on_behalf_of AS "onBehalfOf", channel, thread
        FROM workstream_history
        WHERE root = ${input.root} AND at >= ${input.since} ${input.item === undefined ? sql`` : sql`AND item = ${input.item}`}
          ${input.actor === undefined ? sql`` : sql`AND (actor_id = ${input.actor} OR actor_kind = ${input.actor})`}
          ${input.seq === undefined ? sql`` : sql`AND seq = ${input.seq}`}
        ORDER BY seq DESC LIMIT ${input.limit}`.pipe(
      Effect.flatMap(decodeStoredRows),
      Effect.map(rows =>
        rows.map((row): HistoryEntry => ({
          id: `op:${String(row.seq)}`,
          at: row.at,
          project: row.root,
          item: row.item,
          title: null,
          field: row.field,
          before: row.before,
          after: row.after,
          actor: { kind: row.actorKind, id: row.actorId, name: row.actorId, onBehalfOf: row.onBehalfOf },
          source: 'operation',
          operation: row.operation,
          commit: null,
          channel: row.channel,
          thread: row.thread,
        })),
      ),
      Effect.mapError(storageFailure),
    )
  /** One recorded row by its sequence, or none. */
  const entry = (input: { readonly root: string; readonly seq: number }) =>
    Effect.map(list({ root: input.root, since: 0, limit: 1, seq: input.seq }), rows => rows[0])
  /** How many recorded rows one repository holds in a window: `total` counts down from this, without reading them. */
  const count = (input: { readonly root: string; readonly item?: string | undefined; readonly actor?: string | undefined; readonly since: number }) =>
    sql`SELECT COUNT(*) AS "count"
        FROM workstream_history
        WHERE root = ${input.root} AND at >= ${input.since} ${input.item === undefined ? sql`` : sql`AND item = ${input.item}`}
          ${input.actor === undefined ? sql`` : sql`AND (actor_id = ${input.actor} OR actor_kind = ${input.actor})`}`.pipe(
      Effect.flatMap(decodeCount),
      Effect.map(rows => rows[0]?.count ?? 0),
      Effect.mapError(storageFailure),
    )
  /**
   * What the cache already holds of these commits, as an earlier read parsed them. A read that fails (a database from
   * before the table, a row another version wrote) reads as empty: the diffs are read again, and the answer is the same.
   */
  const cachedChanges = (input: { readonly roots: string; readonly commits: ReadonlyArray<string> }) =>
    input.commits.length === 0
      ? Effect.succeed(new Map<string, ReadonlyArray<FieldChange>>())
      : Effect.option(
          sql`SELECT commit_id AS "commit", changes FROM workstream_commit_changes WHERE roots = ${input.roots} AND ${sql.in('commit_id', input.commits)}`.pipe(
            Effect.flatMap(decodeCachedRows),
          ),
        ).pipe(
          Effect.map(
            Option.match({
              onNone: () => new Map<string, ReadonlyArray<FieldChange>>(),
              onSome: rows => new Map(rows.map(row => [row.commit, cachedOf(row.changes)] as const)),
            }),
          ),
        )
  /** Keeps what a read parsed, so the next page over the same commits pays no diff: a write that fails changes nothing. */
  const rememberChanges = (input: { readonly roots: string; readonly changes: ReadonlyArray<readonly [string, ReadonlyArray<FieldChange>]> }) =>
    input.changes.length === 0
      ? Effect.void
      : Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          yield* sql.withTransaction(
            Effect.forEach(
              input.changes,
              ([commit, changes]) =>
                sql`INSERT OR REPLACE INTO workstream_commit_changes (commit_id, roots, at, changes)
                  VALUES (${commit}, ${input.roots}, ${now}, ${encodeCachedChanges(changes)})`,
              { discard: true },
            ),
          )
          yield* sql`DELETE FROM workstream_commit_changes WHERE at < ${now - cacheRetention}`
        }).pipe(
          Effect.mapError(storageFailure),
          // A cache write that fails costs the next read its diffs, never this page's answer: say so, and keep the page.
          Effect.catchTag('WorkstreamFailure', failure => Effect.logWarning(`workstream history cache not written: ${failure.message}`)),
        )
  return { record, list, entry, count, cachedChanges, rememberChanges }
}

const decodeStoredRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      seq: Schema.Int,
      at: Schema.Int,
      root: Schema.String,
      item: Schema.String,
      field: Schema.String,
      before: Schema.NullOr(Schema.String),
      after: Schema.NullOr(Schema.String),
      operation: Schema.String,
      actorKind: Schema.String,
      actorId: Schema.String,
      onBehalfOf: Schema.NullOr(Schema.String),
      channel: Schema.NullOr(Schema.String),
      thread: Schema.NullOr(Schema.String),
    }),
  ),
)

export const WorkstreamHistory = { askFields, itemFields, fieldChanges, diffChanges, itemLineWith, migration, cacheMigration, makeStore }
