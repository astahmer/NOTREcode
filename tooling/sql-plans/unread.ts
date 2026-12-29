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
// The cache report ranks threads after combining the raw and hourly parts. Keep the two columns used in the ordering.
const cacheParts = usageSteps.map(
  ({ table, where }) =>
    `SELECT at - at % 86400000 AS day, provider, CASE WHEN substr(model, 1, length(provider) + 1) = provider || '/' THEN substr(model, length(provider) + 2) ELSE model END AS model,
      CASE WHEN at >= ? THEN thread END AS thread, SUM(input_tokens) AS inputTokens, SUM(cached_tokens) AS cachedTokens
      FROM ${table} WHERE (${where}) GROUP BY 1, 2, 3, 4`,
)
const cacheTotals = 'SUM(inputTokens) AS inputTokens, SUM(cachedTokens) AS cachedTokens'
/** What `threads.search` narrows the threads by: nothing but the archive, one project, the people who started them. */
const searched = [
  'threads.archived_at IS NULL',
  'threads.archived_at IS NULL AND threads.project = ?',
  "threads.archived_at IS NULL AND json_extract(threads.created_by, '$.id') = ?",
]
const searchFilter =
  'The filter comes from the store, which knows the project and the people a search asks for. These are its forms; a new one gets its text here.'
const sharing = 'It counts the tables that hold other people, when somebody asks whether the server can go back to one user.'

/** The questions board: the scope of a read is the recipient or one thread, with the threads the reader may not read left out. */
const boardScopes = ['recipient = ?', '(thread_id = ? OR relay_thread_id = ?)']
const boardHidden = ['', ' AND (thread_id IS NULL OR thread_id NOT IN (?))']
const boardSpots = boardScopes.flatMap(scope => boardHidden.map(hidden => `${scope}${hidden}`))
const boardGroup =
  "CASE WHEN status = 'open' THEN 'open' WHEN status IN ('skipped', 'withdrawn', 'expired', 'closed', 'declined') THEN 'history' ELSE 'answered' END"
const boardGroups = [
  '',
  "status = 'open'",
  "status IN ('skipped', 'withdrawn', 'expired', 'closed', 'declined')",
  "status NOT IN ('open', 'skipped', 'withdrawn', 'expired', 'closed', 'declined')",
]
const boardRank = "CASE WHEN status = 'open' THEN 0 ELSE 1 END"
const boardUpdated =
  "MAX(json_extract(question, '$.createdAt'), COALESCE(json_extract(question, '$.answer.at'), 0), COALESCE(json_extract(question, '$.proposal.at'), 0))"
const boardCursor = `(${boardRank} > ? OR (${boardRank} = ? AND (${boardUpdated} < ? OR (${boardUpdated} = ? AND ('q:' || id) < ?))))`

export const unread: ReadonlyArray<Unread> = [
  {
    file: 'plugins/agent-loop/src/questions.ts',
    begins: "SELECT CASE WHEN status = 'open' THEN 'open' WHEN status IN (?)",
    why: 'The history statuses are one list in question-board.ts, written into the group expression as its literals.',
    sent: boardSpots.map(spot => `SELECT ${boardGroup} AS grp, COUNT(*) AS n FROM inbox_questions WHERE ${spot} GROUP BY grp`),
  },
  {
    file: 'plugins/agent-loop/src/questions.ts',
    begins: 'SELECT DISTINCT thread_id AS threadId FROM inbox_questions WHERE',
    why: 'The scope is written by the caller of the board: one person or one thread, and the threads the reader may not read are not in it.',
    sent: boardScopes.map(scope => `SELECT DISTINCT thread_id AS threadId FROM inbox_questions WHERE ${scope} AND thread_id IS NOT NULL`),
  },
  {
    file: 'plugins/agent-loop/src/questions.ts',
    begins: 'SELECT question FROM inbox_questions WHERE ?',
    why: 'The scope, the group and the cursor come from the caller of the board: a page of one group, from its cursor on or from its start.',
    sent: boardSpots
      .flatMap(spot =>
        boardGroups.map(
          group =>
            `SELECT question FROM inbox_questions WHERE ${spot}${group === '' ? '' : ` AND ${group}`} ORDER BY ${boardRank} ASC, ${boardUpdated} DESC, 'q:' || id DESC LIMIT ?`,
        ),
      )
      .concat(
        boardSpots.map(
          spot =>
            `SELECT question FROM inbox_questions WHERE ${spot} AND ${boardCursor} ORDER BY ${boardRank} ASC, ${boardUpdated} DESC, 'q:' || id DESC LIMIT ?`,
        ),
      ),
  },
  {
    file: 'plugins/agent-loop/src/questions.ts',
    begins: "SELECT thread_id AS threadId, json_extract(question, '$.answer.at') AS at FROM inbox_questions",
    why: 'The answers by other people, with the scope of the board; it is read once, on the first page of the open group.',
    sent: boardSpots.map(
      spot =>
        `SELECT thread_id AS threadId, json_extract(question, '$.answer.at') AS at FROM inbox_questions WHERE ${spot} AND status = 'answered' AND COALESCE(json_extract(question, '$.answer.by'), '') <> ? ORDER BY at DESC LIMIT 100`,
    ),
  },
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
  {
    file: 'plugins/threads/src/search-reads.ts',
    begins: 'SELECT id, title, updated_at AS updatedAt FROM threads',
    why: searchFilter,
    sent: searched.map(
      filter =>
        `SELECT id, title, updated_at AS updatedAt FROM threads WHERE ${filter} AND (updated_at, id) < (?, ?) ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ),
  },
  {
    file: 'plugins/threads/src/search-reads.ts',
    begins: 'SELECT id, updated_at AS updatedAt FROM threads',
    why: searchFilter,
    sent: searched.map(filter => `SELECT id, updated_at AS updatedAt FROM threads WHERE ${filter} AND id IN (?, ?)`),
  },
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
    sent: [
      'SELECT *, (SELECT plugins FROM run_pins WHERE identity = runs.pin_identity) AS shared_pin FROM runs WHERE run_id = ?',
      'SELECT run_id, name, at, (SELECT value FROM run_shared_values WHERE id = shared_id) AS shared FROM run_records WHERE run_id = ?',
      ...['run_activities', 'run_signals', 'run_waits'].map(table => `SELECT * FROM ${table} WHERE run_id = ?`),
    ],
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
    file: 'plugins/usage/src/usage-correct.ts',
    begins: 'WITH spent AS (SELECT',
    why: 'The columns come from a list. It takes one call off the row of its hour.',
    sent: [
      'WITH spent AS (SELECT at - at % 3600000 AS hour, thread, 1 AS less_calls FROM usage_entries WHERE id = ?) UPDATE usage_hours SET calls = usage_hours.calls - spent.less_calls FROM spent WHERE usage_hours.rowid = (SELECT kept.rowid FROM usage_hours AS kept, spent WHERE kept.at = spent.hour AND kept.thread IS spent.thread AND kept.calls >= spent.less_calls LIMIT 1) RETURNING usage_hours.rowid AS row',
    ],
  },
  {
    file: 'plugins/usage/src/usage-refill.ts',
    begins: 'INSERT INTO usage_replaced_hours (',
    why: 'The columns come from a list. It keeps the hours of one day before they are replaced.',
    sent: ['INSERT INTO usage_replaced_hours (at, thread, calls) SELECT at, thread, calls FROM usage_hours WHERE at >= ? AND at < ?'],
  },
  {
    file: 'plugins/usage/src/usage-refill.ts',
    begins: 'INSERT INTO usage_hours (',
    why: 'The columns come from a list. It puts the kept hours of one day back.',
    sent: ['INSERT INTO usage_hours (at, thread, calls) SELECT at, thread, calls FROM usage_replaced_hours WHERE at >= ? AND at < ?'],
  },
  {
    file: 'plugins/usage/src/usage-hours.ts',
    begins: 'SELECT at FROM ? WHERE',
    why: 'Where the next step starts, in the calls or in their kept hours.',
    sent: usageSteps.map(({ table, where }) => `SELECT at FROM ${table} WHERE (${where}) ORDER BY at LIMIT 1 OFFSET 4000`),
  },
  {
    file: 'plugins/usage/src/usage-thread-sums.ts',
    begins: 'INSERT INTO usage_thread_sums (thread',
    why: 'The summed columns come from a list. It adds up the next few kept hours, or the last ones.',
    sent: ['(thread, at) > (?, ?)', '((thread, at) > (?, ?) AND (thread, at) <= (?, ?))'].map(
      where => `SELECT thread, SUM(calls) FROM usage_hours WHERE ${where} GROUP BY thread`,
    ),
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
  {
    file: 'plugins/usage/src/usage-store-sql.ts',
    begins: 'SELECT at - at % 86400000 AS day, provider',
    why: usageStep,
    sent: cacheParts,
  },
  {
    file: 'plugins/usage/src/usage-store-sql.ts',
    begins: 'WITH parts AS (?), totals AS',
    why: 'The date range selects the raw and hourly parts. Rank their combined totals before limiting the named threads.',
    sent: [false, true].map(perThread => {
      const parts = cacheParts.filter((_, index) => (usageSteps[index]?.where.startsWith('thread') ?? false) === perThread)
      return `WITH parts AS (${parts.join(' UNION ALL ')}),
        totals AS (SELECT day, provider, model, thread, ${cacheTotals} FROM parts GROUP BY 1, 2, 3, 4),
        ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY day, provider, model
          ORDER BY thread IS NULL, inputTokens - cachedTokens DESC, thread) AS place FROM totals)
        SELECT day, provider, model, CASE WHEN place <= ? THEN thread END AS thread, ${cacheTotals}
        FROM ranked GROUP BY 1, 2, 3, 4`
    }),
  },
  {
    file: 'plugins/usage/src/usage-refill.ts',
    begins: 'SELECT day FROM (?)',
    why: 'The days whose archived calls are gone come from UsageHours.',
    sent: [
      "SELECT day FROM (SELECT day FROM usage_archive_segments GROUP BY day HAVING COUNT(pruned_at) = COUNT(*)) AS pruned WHERE EXISTS (SELECT 1 FROM usage_hourly WHERE hour >= pruned.day AND hour < pruned.day || 'U') AND NOT EXISTS (SELECT 1 FROM usage_put_back_days AS back WHERE back.day = pruned.day) ORDER BY day DESC",
    ],
  },
  {
    file: 'plugins/usage/src/usage-refill.ts',
    begins: 'SELECT 1 FROM (?) WHERE day',
    why: 'Whether the calls of a day are gone comes from UsageHours.',
    sent: ['SELECT 1 FROM (SELECT day FROM usage_archive_segments GROUP BY day HAVING COUNT(pruned_at) = COUNT(*)) WHERE day = ?'],
  },
  {
    file: 'plugins/usage/src/usage-refill.ts',
    begins: 'SELECT account, COUNT(*) AS hours',
    why: 'The summed columns come from a list. It reads one day.',
    sent: [
      'SELECT account, COUNT(*), SUM(calls) FROM (SELECT hour, account, calls FROM usage_hourly) WHERE hour >= ? AND hour < ? GROUP BY account',
      'SELECT account, COUNT(*), SUM(calls) FROM usage_hours WHERE at >= ? AND at < ? GROUP BY account',
    ],
  },
  { file: 'plugins/usage/src/usage-refill.ts', begins: 'WITH calls AS', why: 'It adds up lines of an archive file, 100 at a time, and reads no table.' },
  {
    file: 'plugins/usage/src/usage-refill.ts',
    begins: 'SELECT at, ?, json_array',
    why: 'The summed columns come from a list. It reads one day.',
    sent: [
      'SELECT at, thread, SUM(calls) FROM (SELECT at, thread, calls FROM (SELECT hour, 0 AS at, NULL AS thread, calls FROM usage_hourly) WHERE hour >= ? AND hour < ? UNION ALL SELECT at, thread, calls FROM usage_hours WHERE at >= ? AND at < ?) GROUP BY 1, 2',
    ],
  },
]
