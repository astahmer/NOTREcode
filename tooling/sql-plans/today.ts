import type { Today } from './verdict.ts'

/** By plan row, then by file: how each statement starts, as the source reader writes it. */
const byRow = {
  dbqst4n7: {
    'plugins/agent-loop/src/questions.ts': [
      "SELECT question FROM inbox_questions WHERE status = 'open' AND recipient = ? AND (relay_thread_id",
      'SELECT COUNT(*) AS total FROM inbox_questions_earlier_pass',
      "SELECT question FROM inbox_questions WHERE status = 'open' AND created_at",
      "SELECT question FROM inbox_questions WHERE status = 'open' ORDER",
      "SELECT question FROM inbox_questions WHERE status = 'open' AND (thread_id = ? OR relay_thread_id = ?) ORDER",
      'SELECT question FROM inbox_questions WHERE thread_id',
      'SELECT question FROM inbox_questions WHERE (?',
      "SELECT question FROM inbox_questions WHERE status = 'open' AND recipient = ?",
      "SELECT question FROM inbox_questions WHERE status = 'open' AND (thread_id = ? OR relay_thread_id = ?)",
      "SELECT question FROM inbox_questions WHERE status = 'open' AND recipient = ? AND (thread_id",
      'SELECT question FROM inbox_questions WHERE recipient',
    ],
  },
  dbkey6r3: {
    'plugins/ai-accounts/src/maintenance-store.ts': ['DELETE FROM ai_harness_receipts'],
    'plugins/ai-accounts/src/store.ts': [
      'INSERT INTO ai_accounts (id,',
      'UPDATE ai_accounts_sticky SET account_id',
      'UPDATE ai_provision_receipts',
      'DELETE FROM ai_accounts WHERE',
      'DELETE FROM ai_accounts_sticky',
      'SELECT COUNT(*) AS moved FROM ai_accounts_sticky',
    ],
    'plugins/backlog/src/store.ts': ['DELETE FROM backlog_links', 'DELETE FROM backlog_receipts', 'SELECT run_id, item, thread_id,'],
    'plugins/chat-bridge/src/store.ts': ['SELECT * FROM chat_links WHERE'],
    'plugins/checkpoints/src/store.ts': ['DELETE FROM checkpoint_blobs'],
    'plugins/delegation/src/plugin.ts': [
      'UPDATE delegations SET trigger_id = ? WHERE trigger_id',
      'SELECT ? FROM delegations WHERE reported_at',
      'SELECT child_thread, parent_thread,',
    ],
    'plugins/evals/src/store.ts': ['SELECT eval_id, MIN(at) AS'],
    'plugins/federation/src/store.ts': [
      'SELECT resource, thread,',
      'DELETE FROM federation_remote_threads WHERE grantee = ? AND team = ?',
      'DELETE FROM federation_remote_threads WHERE grantee = ? AND team = ? AND',
    ],
    'plugins/inbox/src/store.ts': ['UPDATE inbox_items SET archived_at = ?, updated_at = ? WHERE archived_at'],
    'plugins/integration-queue/src/store.ts': [
      "SELECT * FROM integration_entries WHERE status = 'refused'",
      'SELECT * FROM integration_entries WHERE id LIKE',
      'SELECT * FROM integration_entries WHERE (id LIKE',
      'SELECT DISTINCT target FROM',
      "SELECT * FROM integration_entries WHERE status = 'running'",
    ],
    'plugins/memory/src/store.ts': [
      'SELECT id, scope, kind, text, tags, project, thread, redactions, supersedes, superseded_by, created_at, archived_at, archive_reason, pinned, uses, last_used_at FROM memory_notes n WHERE (n.archived_at',
      'SELECT id, scope, kind, text, tags, project, thread, redactions, supersedes, superseded_by, created_at, archived_at, archive_reason, pinned, uses, last_used_at FROM memory_notes n WHERE ((n.scope IN',
    ],
    'plugins/runs/src/journal.ts': [
      // The kind alone, one or several: picked in the thread index, so all of the index is read and not the rows.
      'SELECT * FROM runs WHERE (rowid IN (SELECT rowid FROM (SELECT rowid, RANK() OVER (ORDER BY updated_at DESC) AS near FROM runs INDEXED BY runs_thread_kind WHERE (kind = ?',
      'SELECT * FROM runs WHERE (rowid IN (SELECT rowid FROM (SELECT rowid, RANK() OVER (ORDER BY updated_at DESC) AS near FROM runs INDEXED BY runs_thread_kind WHERE ("kind" IN',
      'SELECT run_id, thread_id,',
      'SELECT run_id FROM (SELECT',
    ],
    'plugins/server-clients/src/store.ts': ['UPDATE server_client_sessions SET closed_at = ? WHERE', 'DELETE FROM server_client_sessions'],
    'plugins/team/src/store.ts': ['SELECT id, thread, author,'],
    'plugins/threads/src/message-archive.ts': ['SELECT t.id FROM threads'],
    'plugins/threads/src/store.ts': [
      "SELECT id, title, project, created_by, created_at, updated_at, archived_at, forked_from, folder, temporary, CASE WHEN imported_from IS NOT NULL THEN json_object('threadId', json_extract(imported_from, '$.threadId'), 'exportedAt', json_extract(imported_from, '$.exportedAt')) END AS imported_from FROM threads WHERE archived_at IS NOT",
    ],
    'plugins/triggers/src/store.ts': ["UPDATE trigger_fires SET outcome = 'failed',"],
    'plugins/watchtower/src/store.ts': [
      'SELECT scan_id, source_id, at, head, previous_head, commits, changelog, signals, detected, summary, warnings FROM watchtower_snapshots WHERE',
    ],
    'plugins/workstream/src/history.ts': ['SELECT COUNT(*) AS "count"', 'DELETE FROM workstream_commit_changes'],
    'plugins/workstream/src/store.ts': ['SELECT DISTINCT thread_id'],
  },
  dbnew3t6: {
    'plugins/reviews/src/store.ts': ['SELECT doc FROM reviews WHERE 1', 'SELECT doc FROM envelopes WHERE 1'],
    'plugins/workstream/src/history.ts': ['SELECT seq, at, root, item'],
    'plugins/artifacts/src/catalog.ts': ['SELECT id FROM artifacts ORDER BY', 'SELECT id FROM artifacts WHERE (INSTR(LOWER('],
    'plugins/ai-accounts/src/maintenance-store.ts': ['SELECT receipt FROM ai_harness_receipts'],
    'plugins/ai-accounts/src/provision-store.ts': ['SELECT *, CASE WHEN state'],
    'plugins/chat-bridge/src/store.ts': ['SELECT * FROM chat_links ORDER'],
    'plugins/checkpoints/src/store.ts': [
      'SELECT id, thread_id, message_seq, run_id, kind, repos, project, workspace_path, jj_operation_id, jj_change_id, jj_commit_id, file_count, byte_count, truncated, label, created_at FROM checkpoints WHERE run_id',
    ],
    'plugins/disk/src/store.ts': ['SELECT at, kind, items, promised_bytes'],
    'plugins/evals/src/store.ts': ['SELECT eval_id FROM evals_results'],
    'plugins/federation/src/store.ts': ['SELECT at, resource, participant,'],
    'plugins/goals/src/store.ts': ['SELECT * FROM goals WHERE (thread_id = ? AND phase'],
    'plugins/memory/src/store.ts': [
      'SELECT id, title, source,',
      'SELECT id, scope, kind, text, tags, project, thread, redactions, supersedes, superseded_by, created_at, archived_at, archive_reason, pinned, uses, last_used_at FROM memory_notes n WHERE (((n.text',
    ],
    'plugins/plans/src/store.ts': ['SELECT * FROM plans ORDER', 'SELECT id FROM plans WHERE'],
    'plugins/pr-steward/src/store.ts': ['SELECT * FROM pr_stewards ORDER'],
    'plugins/secret-sharing/src/store.ts': ['SELECT * FROM secret_audit'],
    'plugins/self-improve/src/store.ts': [
      'DELETE FROM self_improve_patterns',
      'SELECT body FROM self_improve_proposals ORDER',
      'SELECT body FROM self_improve_proposals WHERE status',
      'SELECT id, at, outcome, reason, proposals, model FROM self_improve_retros ORDER BY at DESC, rowid DESC LIMIT ?',
      'SELECT id, at, outcome, reason, proposals, model FROM self_improve_retros ORDER BY at DESC, rowid DESC LIMIT 1',
      'SELECT id, at, outcome, reason, proposals, model FROM self_improve_retros WHERE',
    ],
    'plugins/server-clients/src/store.ts': [
      'SELECT id, transport, participant, participant_kind, installation, via, client_kind, client_name, client_version, client_platform, host, os_user, remote_address, remote, opened_at, last_seen_at, closed_at, calls FROM server_client_sessions ORDER',
    ],
    'plugins/skill-bench/src/store.ts': ['SELECT match FROM skillbench_matches WHERE (a_skill', 'SELECT match FROM skillbench_matches ORDER'],
    'plugins/threads/src/store.ts': [
      "SELECT id, title, project, created_by, created_at, updated_at, archived_at, forked_from, folder, temporary, CASE WHEN imported_from IS NOT NULL THEN json_object('threadId', json_extract(imported_from, '$.threadId'), 'exportedAt', json_extract(imported_from, '$.exportedAt')) END AS imported_from FROM threads WHERE (threads.project IS NULL AND threads.project IN (?, ?) AND threads.id IN (SELECT thread_id FROM thread_links WHERE parent_thread = ?) AND EXISTS (SELECT 1 FROM thread_links kinds WHERE kinds.thread_id = threads.id AND kinds.kind = ?) AND NOT EXISTS (SELECT 1 FROM thread_links JOIN threads AS parents ON parents.id = thread_links.parent_thread WHERE thread_links.thread_id = threads.id AND (parents.archived_at IS NULL)) AND threads.temporary = 0 AND threads.archived_at IS NULL) ORDER BY threads.updated_at DESC, threads.id DESC",
      "SELECT id, title, project, created_by, created_at, updated_at, archived_at, forked_from, folder, temporary, CASE WHEN imported_from IS NOT NULL THEN json_object('threadId', json_extract(imported_from, '$.threadId'), 'exportedAt', json_extract(imported_from, '$.exportedAt')) END AS imported_from FROM threads WHERE (threads.project IS NULL AND threads.project IN (?, ?) AND threads.id IN (SELECT thread_id FROM thread_links WHERE parent_thread = ?) AND EXISTS (SELECT 1 FROM thread_links kinds WHERE kinds.thread_id = threads.id AND kinds.kind = ?) AND NOT EXISTS (SELECT 1 FROM thread_links JOIN threads AS parents ON parents.id = thread_links.parent_thread WHERE thread_links.thread_id = threads.id AND (parents.archived_at IS NULL)) AND threads.temporary = 0 AND threads.archived_at IS NULL) ORDER BY threads.updated_at DESC, threads.id DESC LIMIT",
      "SELECT id, title, project, created_by, created_at, updated_at, archived_at, forked_from, folder, temporary, CASE WHEN imported_from IS NOT NULL THEN json_object('threadId', json_extract(imported_from, '$.threadId'), 'exportedAt', json_extract(imported_from, '$.exportedAt')) END AS imported_from FROM threads WHERE ((threads",
    ],
    'plugins/tracing/src/analytics.ts': ['SELECT operation_id AS "operationId", participant AS caller, via, slowest_us'],
    'plugins/triggers/src/store.ts': ['SELECT * FROM trigger_fires'],
    'plugins/watchtower/src/store.ts': [
      'SELECT id, at FROM watchtower_scans',
      'SELECT scan_id, source_id, at, head, previous_head, commits, changelog, signals, detected, summary, warnings FROM watchtower_snapshots AS s WHERE s.rowid = (SELECT rowid FROM watchtower_snapshots WHERE source_id = s.source_id ORDER',
      'SELECT scan_id, source_id, at, head, previous_head, commits, changelog, signals, detected, summary, warnings FROM watchtower_snapshots AS s WHERE s.rowid = (SELECT rowid FROM watchtower_snapshots WHERE source_id = s.source_id AND',
      'SELECT id, at, scan_id, featuremap',
      'SELECT id, started_at, finished_at,',
    ],
  },
  dbrst7c4: {
    'plugins/artifacts/src/catalog.ts': ['SELECT id AS artifact_id FROM artifacts'],
    'plugins/backlog/src/store.ts': ['SELECT data FROM backlog_items', 'SELECT id AS item FROM backlog_items'],
    'plugins/budgets/src/store.ts': [
      'SELECT run_id, subject, mode, reason, at FROM budget_holds WHERE budget_id = ? AND released_at',
      'SELECT run_id, subject, mode, reason, at FROM budget_holds WHERE budget_id = ? AND subject',
    ],
    'plugins/integration-queue/src/landing-ledger-mirror.ts': [
      'SELECT ordinal, seq, time, bookmark, state, detail FROM integration_fleet_events ORDER BY ordinal',
    ],
    'plugins/secret-sharing/src/store.ts': ['UPDATE secret_leases SET', 'SELECT id FROM secret_leases'],
    'plugins/secret-stores/src/secret-activity.ts': ['SELECT alias, created_at'],
    'plugins/sessions/src/store.ts': [
      "SELECT 'all' AS source, COUNT(*)",
      'SELECT key FROM sessions_imports',
      'SELECT source, COUNT(*) AS',
      'SELECT key, path, fingerprint FROM sessions_index',
    ],
    'plugins/spaces/src/store.ts': ['SELECT id FROM space_pages WHERE (LOWER(title)', 'SELECT COUNT(*) AS count'],
    'plugins/thread-notify/src/store.ts': ['SELECT subscriber_thread, target_thread FROM'],
    'plugins/workspace/src/store.ts': ['SELECT thread_id, project, name, path, base, vcs, created_at FROM jj_workspaces ORDER'],
    'plugins/workstream/src/store.ts': ['SELECT thread_id AS "threadId",'],
  },
  dbagg5w9: {
    'plugins/artifacts/src/catalog.ts': ['SELECT SUM(size) AS total'],
    'plugins/self-improve/src/store.ts': [
      'DELETE FROM self_improve_events',
      'SELECT key, kind, COUNT(*)',
      'SELECT key, kind, MAX(operation_id)',
      'SELECT COUNT(*) AS total FROM self_improve_events WHERE (kind',
    ],
    'plugins/threads/src/projects.ts': ['SELECT project AS path, max(updated_at)'],
    'plugins/threads/src/store.ts': ['SELECT (SELECT count(*) FROM'],
    'plugins/tracing/src/analytics.ts': [
      'WITH counted AS ( SELECT',
      'SELECT operation_id AS "operationId", participant AS caller, via, SUM(calls)',
      'SELECT operation_id AS "operationId", CASE',
      'SELECT operation_id AS "operationId", CAST(part.key',
      'SELECT DISTINCT operation_id',
      'SELECT subject AS skill,',
    ],
  },
  dbfts8k2: {
    'plugins/memory/src/store.ts': ['DELETE FROM memory_notes_fts WHERE note_id ='],
    'plugins/sessions/src/store.ts': ['SELECT 1 FROM sessions_fts', 'DELETE FROM sessions_fts WHERE key NOT', 'DELETE FROM sessions_fts WHERE key IN'],
  },
} satisfies Readonly<Record<string, Readonly<Record<string, ReadonlyArray<string>>>>>

/**
 * The statements that read a whole growing table since before the check (2026-12-24). The list only shrinks: a repaired
 * statement leaves it in the same change, a new one gets an index or a `whole-table-read` comment, not a line here.
 */
export const today: ReadonlyArray<Today> = Object.entries(byRow).flatMap(([row, files]) =>
  Object.entries(files).flatMap(([file, starts]) => starts.map(begins => ({ row, file, begins }))),
)
