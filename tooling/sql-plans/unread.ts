/** A statement no source reading can finish: a part of it is known only while the code runs. */
export interface Unread {
  readonly file: string
  /** How the source reader starts the statement; absent, every unfinished statement of the file. */
  readonly begins?: string
  readonly why: string
  /** What the running code sends instead, one text per form: planned like any other statement. */
  readonly sent?: ReadonlyArray<string>
}

const dsh = "It reads DSH's own database file, once, when a person imports it."
const moved = 'A migration step: the table it names lives only inside it, and it runs once.'
const newest = 'ORDER BY updated_at DESC, run_id LIMIT ?'
/** The runs of a kind when nothing else narrows them: picked in the thread index, of the whole home or per thread. */
const ofKind = (filter: string, perThread = false) =>
  `rowid IN (SELECT rowid FROM (SELECT rowid, RANK() OVER (${perThread ? 'PARTITION BY thread_id ' : ''}ORDER BY updated_at DESC) AS near FROM runs INDEXED BY runs_thread_kind WHERE (${filter}${perThread ? ' AND thread_id IS NOT NULL' : ''})) WHERE near <= ?)`
// The list without a filter is not among them: it walks the index of the newest and stops at its limit (newest-plan.test.ts).
const lists = 'The filters come from the caller of runs.list or from recovery. These are the ones callers send; a new one gets its text here.'
const askedTitle = "(CASE WHEN notice_kind = 'questions.asked' THEN title END)"
/** Every usage read goes a step at a time through one of these, by its period and at most its thread. */
const usageSteps = ['usage_entries', 'usage_hours'].flatMap(table =>
  ['at >= ? AND at < ?', 'thread = ? AND at >= ? AND at < ?'].map(where => ({ table, where })),
)
const usageStep = 'It reads a step of the calls or of their kept hours, and the summed columns come from a list.'
const sharing = 'It counts the tables that hold other people, when somebody asks whether the server can go back to one user.'

export const unread: ReadonlyArray<Unread> = [
  {
    file: 'plugins/threads/src/thread-turns.ts',
    begins: 'SELECT id, seq, at, json_extract(author',
    why: 'The order is a word of the text: up when a turn is read on, down when the older ones are filled in.',
    sent: ['ASC', 'DESC'].map(
      order => `SELECT id, seq, at, json_extract(author, '$.kind') FROM messages WHERE thread_id = ? AND seq > ? AND seq <= ? ORDER BY seq ${order} LIMIT ?`,
    ),
  },
  { file: 'plugins/backlog/src/import-dsh.ts', why: dsh },
  { file: 'plugins/memory/src/import-dsh.ts', why: dsh },
  { file: 'plugins/usage/src/usage-import-dsh.ts', why: dsh },
  { file: 'packages/outside-sync/src/store.ts', why: 'Each connected service brings its own table names. Nobody checks these statements here.' },
  { file: 'packages/runtime/src/sharing.ts', why: sharing },
  { file: 'packages/storage/src/index.ts', begins: 'SELECT max(rowid) AS end FROM ?', why: 'The last row of a table comes off the end of its key.' },
  { file: 'plugins/ai-accounts/src/account-id-sweep.ts', begins: 'UPDATE "?" SET', why: 'It renames an account everywhere, once per renamed account.' },
  { file: 'plugins/members/src/requests.ts', begins: 'SELECT id, org, participant, NULL AS installation', why: moved },
  { file: 'plugins/members/src/requests.ts', begins: 'DELETE FROM team_requests', why: moved },
  { file: 'plugins/tracing/src/trace-store.ts', begins: 'INSERT INTO trace_hourly_', why: moved },
  { file: 'plugins/tracing/src/trace-store.ts', begins: 'INSERT INTO trace_spans_appended', why: moved },
  { file: 'plugins/usage/src/usage-archive.ts', begins: 'INSERT INTO usage_hourly SELECT', why: moved },
  {
    file: 'plugins/artifacts/src/catalog.ts',
    begins: 'SELECT id, media_type, size',
    why: 'The filter is built from what the caller asks for.',
    sent: [
      'SELECT id FROM artifacts ORDER BY created_at DESC, id DESC LIMIT ?',
      "SELECT id FROM artifacts WHERE (INSTR(LOWER(COALESCE(name, '')), ?) > 0) ORDER BY created_at DESC, id DESC LIMIT ?",
    ],
  },
  {
    file: 'plugins/agent-mail/src/store.ts',
    begins: 'SELECT * FROM (SELECT rowid FROM agent_mail WHERE ? = ?',
    why: 'The mailbox names the columns its addresses are in.',
    sent: ['agent', 'thread', 'from_thread', 'from_id', 'to_address'].map(
      column => `SELECT * FROM (SELECT rowid FROM agent_mail WHERE ${column} = ? AND 1 = 1 AND 1 = 1 ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
    ),
  },
  {
    file: 'plugins/delegation/src/plugin.ts',
    begins: 'UPDATE delegations SET woken_at',
    why: 'The caller hands over which children it woke for.',
    sent: ['UPDATE delegations SET woken_at = ? WHERE "run_id" IN (?)'],
  },
  {
    file: 'plugins/inbox/src/store.ts',
    begins: 'UPDATE inbox_items SET ?',
    why: 'The change and its guard come from a table of actions.',
    sent: [
      'UPDATE inbox_items SET seen_at = ?, updated_at = ? WHERE participant_id = ? AND installation IS ? AND "id" IN (?, ?) AND seen_at IS NULL',
      `UPDATE inbox_items SET status = 'read', updated_at = ? WHERE participant_id = ? AND installation IS ? AND "id" IN (?, ?) AND status = 'unread'`,
    ],
  },
  {
    file: 'plugins/inbox/src/store.ts',
    begins: 'SELECT thread, kind, notice_kind',
    why: 'The groups are spelled with the literals of their index; both callers count the whole inbox of one person.',
    sent: [
      `SELECT thread, kind, notice_kind, ${askedTitle} AS ask, (status = 'unread') AS unread, (seen_at IS NULL) AS unseen, COUNT(*) AS count, MAX(created_at) AS newest FROM inbox_items INDEXED BY inbox_items_pending WHERE (participant_id = ? AND installation IS ? AND archived_at IS NULL AND resolved_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (snooze IS NULL OR snoozed_until <= ?) AND (status = 'unread' OR seen_at IS NULL)) GROUP BY thread, kind, notice_kind, ${askedTitle}, (status = 'unread'), (seen_at IS NULL)`,
    ],
  },
  {
    file: 'plugins/runs/src/journal.ts',
    begins: 'SELECT ? FROM runs WHERE run_id IN (SELECT picked.run_id',
    why: lists,
    sent: ['', 'kind = ? AND ', '"kind" IN (?, ?) AND ', '"state" IN (?, ?) AND '].map(
      filter =>
        `SELECT * FROM runs WHERE run_id IN (SELECT picked.run_id FROM json_each(?) AS named CROSS JOIN runs AS picked WHERE picked.run_id IN (SELECT run_id FROM runs WHERE (${filter}thread_id = named.value) ${newest})) ${newest}`,
    ),
  },
  {
    file: 'plugins/runs/src/journal.ts',
    begins: 'SELECT ? FROM runs WHERE run_id IN (SELECT run_id FROM (SELECT run_id, ROW_NUMBER()',
    why: lists,
    sent: [ofKind('kind = ?', true), '"state" IN (?, ?) AND +thread_id IN (?, ?)', '"state" IN (?, ?) AND kind = ? AND +thread_id IN (?, ?)'].map(
      filter =>
        `SELECT * FROM runs WHERE run_id IN (SELECT run_id FROM (SELECT run_id, ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY updated_at DESC, run_id) AS thread_rank FROM runs WHERE (${filter} AND thread_id IS NOT NULL)) WHERE thread_rank <= ?) ${newest}`,
    ),
  },
  {
    file: 'plugins/runs/src/journal.ts',
    begins: 'SELECT ? FROM runs INDEXED BY runs_compensation WHERE',
    why: lists,
    sent: [
      ...['kind = ?', '"kind" IN (?, ?)'].map(filter => `SELECT * FROM runs WHERE (${ofKind(filter)}) ORDER BY +updated_at DESC, run_id LIMIT ?`),
      ...[
        'project = ?',
        'thread_id = ?',
        'thread_id IN (?, ?)',
        'kind = ? AND thread_id = ?',
        '"kind" IN (?, ?) AND thread_id = ?',
        '"run_id" IN (?, ?)',
        '"state" IN (?, ?)',
        '"state" IN (?, ?) AND kind = ?',
        '"state" IN (?, ?) AND project = ?',
        '"state" IN (?, ?) AND (project = ? OR "run_id" IN (?, ?))',
        '"state" IN (?, ?) AND +thread_id = ?',
        '"state" IN (?, ?) AND kind = ? AND +thread_id = ?',
        '"state" IN (?, ?) AND thread_id = ?',
      ].map(filter => `SELECT * FROM runs WHERE (${filter}) ${newest}`),
      ...['project = ?', '(project = ? OR "run_id" IN (?, ?))', '1 = 1'].map(
        scope => `SELECT * FROM runs INDEXED BY runs_compensation WHERE ("compensation" IN (?, ?) AND ${scope}) ${newest}`,
      ),
    ],
  },
  {
    file: 'plugins/runs/src/run-archive.ts',
    begins: 'SELECT * FROM ? WHERE run_id = ?',
    why: 'One statement per table of a run.',
    sent: ['runs', 'run_activities', 'run_signals', 'run_waits', 'run_records'].map(table => `SELECT * FROM ${table} WHERE run_id = ?`),
  },
  {
    file: 'plugins/spaces/src/store.ts',
    begins: 'SELECT id, space_id, parent_id',
    why: 'One condition per word searched for.',
    sent: ["SELECT id FROM space_pages WHERE (LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(text_cache) LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT 20"],
  },
  {
    file: 'plugins/usage/src/usage-hours.ts',
    begins: 'INSERT INTO usage_hours (at',
    why: 'The summed columns come from a list. It counts one restored day.',
    sent: ['INSERT INTO usage_hours (at, thread, calls) SELECT at - at % 3600000, thread, SUM(1) FROM usage_entries WHERE at >= 1 AND at < 2 GROUP BY 1, 2'],
  },
  {
    file: 'plugins/usage/src/usage-hours.ts',
    begins: 'SELECT at FROM ? WHERE',
    why: 'Where the next step starts, in the calls or in their kept hours.',
    sent: usageSteps.map(({ table, where }) => `SELECT at FROM ${table} WHERE (${where}) ORDER BY at LIMIT 1 OFFSET 4000`),
  },
  {
    file: 'plugins/usage/src/usage-dashboard-sql.ts',
    why: usageStep,
    sent: usageSteps.map(
      ({ table, where }) => `SELECT thread, project, MAX(at) FROM ${table} WHERE (${where} AND COALESCE(purpose, 'other') = ? AND +account = ?) GROUP BY 1, 2`,
    ),
  },
  {
    file: 'plugins/usage/src/usage-store-sql.ts',
    begins: 'SELECT ? AS "key", ? FROM ? WHERE',
    why: usageStep,
    sent: usageSteps.map(
      ({ table, where }) =>
        `SELECT model AS "key", SUM(input_tokens) FROM ${table} WHERE (${where} AND participant = ? AND model = ? AND +provider = ? AND +account = ? AND +project = ?) GROUP BY 1`,
    ),
  },
  {
    file: 'plugins/usage/src/usage-store-sql.ts',
    begins: 'SELECT at - at % ? AS "hour", outcome',
    why: usageStep,
    sent: usageSteps.map(
      ({ table, where }) =>
        `SELECT at - at % 3600000 AS "hour", outcome, SUM(1) FROM ${table} WHERE (${where} AND COALESCE(purpose, 'other') = ? AND +account = ? AND LOWER(model) LIKE ?) GROUP BY 1, 2`,
    ),
  },
]
