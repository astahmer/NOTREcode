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
/** The archived hours of the days whose calls are gone, as every usage read takes them. */
const archivedUsage =
  "SELECT at, model, thread, account, purpose, outcome, timed_calls, ttft_calls FROM usage_archived_hours WHERE at - at % 86400000 IN (SELECT CAST(strftime('%s', day) AS INTEGER) * 1000 FROM (SELECT day FROM usage_archive_segments GROUP BY day HAVING COUNT(pruned_at) = COUNT(*) AND COUNT(restored_at) = 0))"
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
  {
    file: 'plugins/usage/src/usage-store-sql.ts',
    begins: 'SELECT "key", ? FROM ( SELECT thread AS "key"',
    why: 'The table of totals is made from a list of sums. Its search is by its key, that of the archived hours by their index on thread.',
  },
  { file: 'plugins/usage/src/usage-archive.ts', begins: 'INSERT INTO usage_hourly SELECT', why: moved },
  {
    file: 'plugins/usage/src/usage-archive.ts',
    begins: 'INSERT INTO usage_archived_hours',
    why: 'The summed columns come from a list.',
    sent: [
      'INSERT INTO usage_archived_hours (at, thread, calls) SELECT at - at % 3600000, thread, COUNT(*) FROM usage_entries WHERE at >= ? AND at < ? AND id > ? AND id <= ? GROUP BY at - at % 3600000, thread',
    ],
  },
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
    file: 'plugins/usage/src/usage-store-sql.ts',
    begins: 'SELECT MAX(at) AS "at" FROM (SELECT at, provider',
    why: 'Each caller hands over its filter. Without one it stops at the newest archived hour.',
    sent: ['1 = 1', 'at >= ? AND at < ?', 'thread = ?', 'account = ?', "at >= ? AND at < ? AND outcome = 'succeeded' AND timed_calls + ttft_calls > 0"].map(
      filter => `SELECT MAX(at) AS "at" FROM (${archivedUsage}) WHERE (${filter})`,
    ),
  },
  {
    file: 'plugins/usage/src/usage-store-sql.ts',
    begins: 'SELECT at FROM (SELECT hour, CAST(',
    why: 'Each caller hands over its filter. The table is closed and small (small.ts).',
  },
  {
    file: 'plugins/usage/src/usage-store-sql.ts',
    begins: 'SELECT (at + ?) - (((at + ?) % ?) + ?) % ? - ? AS "slot"',
    why: 'The summed columns come from a list. The Overview always names its period.',
    sent: ['usage_entries', `(${archivedUsage}) AS archived`].map(
      calls =>
        `SELECT model, thread, MAX(at) FROM ${calls} WHERE at >= ? AND at < ? AND (? IS NULL OR COALESCE(purpose, 'other') = ?) AND (? IS NULL OR account = ?) GROUP BY model, thread`,
    ),
  },
]
