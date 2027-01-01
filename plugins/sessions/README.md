# @notrecode/sessions

A searchable archive of agent sessions: Claude Code, Codex, opencode, pi and DSH session files on this machine (read only,
the user's own profile and every AI-account profile) plus notrecode's own threads, in one SQLite FTS5 index. The raw
files stay the source of truth: the index is derived, incremental by modification time and size, and rebuildable at any
time. Adapted from joelclaw's run archive ([plans/15-inspiration.md](../../plans/15-inspiration.md), JC1–JC4): blob store
authoritative, index rebuildable, interactive queries ahead of bulk work. Local only; nothing leaves the machine.

A notrecode thread is in the archive the moment it is created: its title is searchable at once, and its conversation
arrives with the next `sessions.index` (the row it leaves behind says no pass computed it, so that pass reads the thread
in rather than skipping it). An empty `notre sessions search` names that command.

## Operations (`@notrecode/sessions/contracts`)

| Operation               | Kind     | What                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions.sources`      | query    | Each source (`claude`, `codex`, `opencode`, `pi`, `dsh`, `notrecode`): enabled or not, the directories it reads, indexed sessions, last index time and a `hint` with the next step; `enabledExternal` counts enabled other tools, `indexedExternal` their indexed sessions, `importedExternal` the sessions imported as threads.                                                             |
| `sessions.enable`       | mutation | `{ source, enabled }`. Enabling lets the next index read that tool's files; disabling drops its sessions from the index (reversible: enable and index again).                                                                                                                                                                                                                                |
| `sessions.index`        | mutation | `{ source?, rebuild? }` → `{ scanned, indexed, unchanged, removed, unsupported, failed[] }`. Only changed files are read; gone files are dropped; `rebuild` clears and reads everything.                                                                                                                                                                                                     |
| `sessions.search`       | query    | `{ query, source?, limit? }` → hits `{ session, snippet, matches, words }` and `indexing`. More distinct query words first, then BM25, then newest. Snippets are redacted.                                                                                                                                                                                                                   |
| `sessions.show`         | query    | `{ id, offset?, limit? }`: the session read again from its raw file (or thread), a page of redacted messages and `next`.                                                                                                                                                                                                                                                                     |
| `sessions.importRecent` | mutation | `{ limit? (3), source? }`: imports the newest sessions of other tools never imported (recorded in `sessions_imports`, kept across re-indexes), newest file first. Indexes only those files: a file already indexed and unchanged is known from its row, and an already imported session is skipped without a second import. The `sessions/import-recent` setup step (`unattended: 'leave'`). |
| `sessions.import`       | mutation | `{ id, again? }`: an external session as a thread via `threads.import`: user text as the caller, assistant text as `agent:<tool>`, tool calls and results as typed parts with their call ids, redacted, tool output clipped at 32 000 characters. Importing again returns that thread unless `again`. Explicit only.                                                                         |

Ids are `<source>:<the tool's own id>` (`claude:81e6…`, `codex:01a1…`, `opencode:ses_…`, `pi:…`, `dsh:<sessionId>`, `notrecode:<threadId>`).
Errors: `SessionNotFound`, `SessionImportUnsupported` (a notrecode thread is already a thread; a DSH session is an outline), `SessionsStorageFailure`;
each carries a `hint`.

CLI: `notre sessions sources | enable <source> [--off] | index [--source s] [--rebuild] | search <words> | show <id> | import <id>`
([apps/cli/artifacts/sessions-\*.txt](../../apps/cli/artifacts)). The CLI loads it as the `sessions` capability, with an
optional onboarding step (`session-sources`) that enables a source.

## Formats read

| Source      | Where (defaults, plus `<profileDir>` of each local AI account)                                                    | What becomes a message                                                                                                                                                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claude`    | `~/.claude/projects/<project>/<session>.jsonl`, `<CLAUDE_CONFIG_DIR>/projects`                                    | `user`/`assistant` text (string or `text` parts), `tool_result` parts as tool output; title from `custom-title`, `summary` or the first prompt. A subagent's `<session>/subagents/agent-*.jsonl` side chain is skipped: it repeats the parent's `sessionId`. |
| `codex`     | `~/.codex/sessions/**/rollout-*.jsonl`, `~/.codex/archived_sessions`, `<CODEX_HOME>/…`                            | `response_item` messages (`input_text`/`output_text`), `function_call_output`; the replayed `<environment_context>` is skipped                                                                                                                               |
| `opencode`  | `$XDG_DATA_HOME/opencode/storage` (`session/<project>/<id>.json`, `message/<id>/*.json`, `part/<message>/*.json`) | `text` parts by message role, a `tool` part's `state.output`                                                                                                                                                                                                 |
| `pi`        | `~/.pi/agent/sessions/<cwd>/<time>_<id>.jsonl`                                                                    | `message` lines: `user`, `assistant`, `toolResult`                                                                                                                                                                                                           |
| `dsh`       | `<DSH_HOME>/storages/session_projcache/sessions/session-<id>.json` (DSH's session projection cache)               | `turnOutline` turns: each prompt as user, each answer as assistant; title, folder and times from its rows. Search only: not importable; read it whole and live with `dshLive` (below)                                                                        |
| `notrecode` | `threads.list` + `messages.list` (never the threads tables)                                                       | human text as user, other text as assistant, tool results as tool output                                                                                                                                                                                     |

`sources.<id>.roots` adds directories; `home` replaces `HOME` (and then the environment's `XDG_DATA_HOME` is ignored).

## Design decisions

1. **Off until enabled.** Another tool's directory is read only once the user enables its source (`sessions.enable`, the
   onboarding step, or `sources.<id>.enabled` in config as the default). notrecode threads are on by default: they are
   already the installation's own data. Disabling forgets the source's rows.
2. **Raw files are the truth.** The index keeps a clipped copy of each message's text (8 000 characters) for search and
   nothing else; `sessions.show` and `sessions.import` re-read the file. `--rebuild` regenerates everything.
3. **Incremental by fingerprint.** A file is read again only when its modification time or size changed (for opencode,
   also its message directory's time and file count). Files that disappeared are dropped. Every session key must stay
   unique per file, or the colliding files are re-read on every pass: Claude Code's subagent side chains share their
   parent's `sessionId`, so they are skipped (`sources.ts`, `isSubagentSidechain`). An index long enough to look hung
   logs its progress per batch on stderr; a small one stays silent.
4. **Newest first, minimal reads.** `sessions.importRecent` sorts the candidates of the enabled sources by file
   modification time (stat only), reads the newest unindexed files and stops at `limit`; already imported sessions are
   skipped from the index and from `sessions_imports`, never by indexing the whole archive first.
5. **Interactive before bulk.** Two lanes (`lanes.ts`, a `SubscriptionRef` per lane): indexing writes batches of
   `batchSize` (20) sessions, and each batch starts only while no search is in flight; a search never waits for an index
   pass and reports `indexing: true` while one runs.
6. **Search fills in NOTREcode's own threads on a miss.** A query answers from the index; when it matches nothing and a
   notrecode thread changed after the archive's last pass over them, that pass runs (those threads only: no other tool's
   files, no rebuild) and the query answers again. A thread made a minute ago is found without knowing `sessions.index`,
   and the second miss costs nothing. Another tool's sources still need the pass the empty state names.
7. **Redaction before output.** Titles, snippets and shown messages go through `@notrecode/runtime-contracts/redaction` (credential
   shapes, bearer tokens, `key=value` secrets, tokenized URLs). The local index itself stores the raw text.
8. **Ranking.** FTS5 `bm25()` over every message (LIKE fallback when the build lacks FTS5), plus the session's title
   as searchable text: a thread created a minute ago is found by the words of its title, before it has a message to index.
   Sessions are ordered by the distinct query words they contain, then summed relevance, then recency (`rank.ts`, pure and
   unit-tested).
9. **Import reuses the thread format.** `sessions.import` builds a `notrecode.threads.export` v1 document and calls
   `threads.import { asNew: true }`, so provenance (`importedFrom`) and new ids follow the threads plugin's rules. Tool
   traffic stays typed (`ToolCall`/`ToolResult` with their call ids) instead of being flattened into notes, so a thread
   shows what the agent ran and what came back. Every part is redacted before it is stored and every tool output is
   clipped at 32 000 characters. `sessions_imports` remembers which session became which thread: importing again returns
   that thread, and only `again: true` makes a second copy (which becomes the recorded one). The exported document names
   its thread `imported:<session id>`, which `threads.import` keeps visible as `importedFrom.threadId`.

## Migrations

| Id                   | What it does                                                                                 |
| -------------------- | -------------------------------------------------------------------------------------------- |
| `001-sessions-index` | `sessions_index` (one row per session), `sessions_chunks` (message text), `sessions_sources` |

The FTS5 table `sessions_fts` is created at setup when the SQLite build has FTS5.

## Configuration

| Setting                | What                                                                                                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sources.<id>.enabled` | Whether that source is indexed until `sessions.enable` says otherwise. `notrecode` alone starts enabled.                                                                                |
| `sources.<id>.roots`   | Extra directories to read for that source (a Claude Code or Codex profile outside the defaults).                                                                                        |
| `home`                 | The user home the default directories are under; default `HOME` (and then `XDG_DATA_HOME` counts). An explicit home ignores `XDG_DATA_HOME`.                                            |
| `batchSize`            | Sessions written per bulk batch, 1–1000; default 20. A waiting search runs between batches.                                                                                             |
| `dshLive`              | List DSH sessions in the thread list and open them read-only, following DSH live. **Off by default**: it reads DSH's files.                                                             |
| `dshGuiUrl`            | The DSH web GUI address “Open in DSH” links to. Default `http://127.0.0.1:3080`.                                                                                                        |
| `indexMinutes`         | Bring the archive up to date every N minutes (5–1440), `sessions.index` over the enabled sources, only changed files read. **Off by default**: it reads local session files on a timer. |

## Scheduled index

What it costs before you turn it on: reading a changed 32 MB session file holds the server for about 53 ms (3 ms for
1 MB, 13 ms for 8 MB; measured 2026-12-25 on a Mac, Node 24.22.3, made-up Codex sessions).

With `indexMinutes` set, the plugin forks one fiber at setup that invokes `sessions.index` through the kernel as the
`automation:sessions-index` automation (`correlationId` `sessions-index`): the first run at boot, then every N minutes.
Because it is an ordinary operation call, guards, budgets, observers and traces see it like a call you made yourself,
and a failed run only logs a warning — the next interval retries. A run reads only the files that changed, and
`indexAll` stays in the bulk lane, so an interactive `sessions.search` still goes first and answers from what is indexed
so far (`indexing: true`). A source that is not enabled is never read, as for a manual index. `sessions.sources` is
unchanged: its `lastIndexedAt` is when the schedule last brought that source up to date.

## Design: a DSH session, live and read only

DSH sessions list as their own group under the thread list (Slack's shared channels beside your own, with the list's
own section head and two-line row). A session's steps map to agent messages stamped as runs, so the timeline's folds
draw DSH's "Worked for 21s"; the meter counts DSH's own turns and steps. The composer's place holds one quiet line,
"Read-only DSH session · Open in DSH" (GitHub's locked conversation, Docs' View only). Live updates are file events on
the log's folder, coalesced over 150 ms, reading only the appended bytes, with no lock on a log another process writes.

## Tests

`pnpm exec vitest run plugins/sessions`

## Open

1. Codex `.jsonl.zst` rollouts are counted as unsupported; decompressing them needs a zstd reader.
2. opencode's newer SQLite storage (`opencode.db`) is not read, only its JSON storage.
3. No vector search; BM25 only.
4. Accounts on remote hosts are skipped; only local profile directories are read.
5. A session file over 64 MiB is reported in `failed` instead of being read whole.
6. Appending only what a session gained since its import is not done: `again: true` makes a full copy and a re-import
   without it returns the thread the first import made.

## DSH sessions, live and read only

`sessions.dshLive` (off by default) shows DSH's sessions inside notrecode while DSH keeps running them. A second plugin in
this package, `sessions-dsh`, contributes everything; with the setting off it contributes nothing but the three
operations, which answer `DshLiveDisabled` with the command that turns it on.

| Piece          | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Thread list    | `sidebar.sections` item `sessions.dsh` (`ui/dsh-sessions.ts`): a DSH group under the list, DSH's threads (`session-*`; subagent sessions stay under their parent, as DSH lists them) newest first, each with its working glyph, title, age and folder. It follows `sessions.dshWatch`.                                                                                                                                                                                                                                                                                                                     |
| Opening one    | The thread id is `dsh:<session id>`. `threads.get`, `messages.list` and `messages.watch` are wrapped (`around`, band `transport`) and answer such ids from DSH's files; every other id goes on untouched.                                                                                                                                                                                                                                                                                                                                                                                                  |
| Timeline       | Each DSH step becomes an agent message stamped `agent.step { runId: dsh-turn-<n>, step }`, so the timeline folds a DSH turn as its own ("Worked for …"); reasoning is `agent.reasoning`, calls and results are typed parts with their call ids, a compaction is `agent.compaction`. A person's prompt is the reader's own message (as an import does); a relayed agent message is `agent:dsh-relay`. Injected context (time, instructions, skill catalog, job notices) is left out. Every part is redacted and tool output clipped at 32 000 characters (`redact-part.ts`, shared with `sessions.import`). |
| Read only      | `thread.composer` item `sessions.dsh-read-only` replaces the composer card on `dsh:` threads (`when: [{ param: threadId, prefix: dsh: }]`): "Read-only DSH session · Open in DSH", linking to `<sessions.dshGuiUrl>/?thread=<id>` (default `http://127.0.0.1:3080`). `thread.composer.meter` item `sessions.dsh-meter` shows DSH's own turns and steps in place of NOTREcode's meter. While DSH works on the thread the line starts with "DSH is working" (`sessions.dshWatch` with `thread`); the context card `sessions-dsh.dsh-session` names the harness and the folder.                               |
| CLI and agents | `notre sessions dsh-list`, `notre sessions dsh-get dsh:<id>` (@admin, like `sessions.show`); `sessions.dshWatch` is the list subscription.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Storage read (format version 4, studied read-only on 2026-12-07):

1. `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`: DSH's projection cache, one per session (`identity.createdAt`,
   `identity.cwd`, `rows.title.val`, `rows.workingDirectory.val`, `rows.turnBoundary.val.openTurnStartSeq` — a number
   while a turn is open — and `rows.sessionStats.val.turns/steps`). Rewritten on every DSH event, so the list reads it
   at most once per 600 ms window after the first read.
2. `<DSH_HOME>/sessions/<folder slug>/<id>/session.v4.jsonl.zstd`: the session's event log, one JSON event per line
   (`user/message` with `source.kind`, `assistant/message`, `tool/result`, `compaction/summary` among ~35 types), appended
   as one zstd frame per write (a 25.7 MB log holds 23 936 frames). The folder slug is the working directory with every
   `/` a `-`, wrapped as `-…--`; a session found nowhere else is looked up across the folders.

Reading is tail-first: `dsh/frames.ts` walks frame and block headers without decompressing (7 ms for 25.7 MB), and
`dsh/log.ts` decodes (`fzstd`, pure JS, MIT) only the newest frames until the page asked for is full (225 ms for the newest
116 messages of that log on an Apple M4; decoding the whole log takes 5.3 s, which no open does). Earlier pages decode
further back on demand; the two most recently opened logs stay decoded in memory. A watch reads only the bytes DSH appended;
a frame still being written waits for the next file event, and a log that shrank is read again from the start. Session
ids are checked against `[A-Za-z0-9-]` before any path is built. Tests: `test/dsh-live.test.ts` (fixture homes from
`test/dsh-fixtures.ts`: one real zstd-compressed log and raw-block frames appended while a watch follows).

## Settings import

`sessions.settings.preview` and `sessions.settings.apply` (`@notrecode/sessions/settings-contracts`, `settings-*.ts`) read
another harness's own settings and import what notrecode has an operation for. They live under `sessions.` so the existing
`sessions` capability loads them; they are a second plugin (`sessions-settings`) with no dependency on the other plugins,
and every call goes through `kernel.invokeEncoded`, so a plugin that is not loaded degrades to an `unavailable` item
instead of failing the preview.

| Source     | Files (under `home`, and the project when one is named)                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claude`   | `~/.claude.json` (`mcpServers`, `projects[<project>].mcpServers`), `~/.claude/settings.json`, `<project>/.mcp.json`, `<project>/.claude/settings.json` |
| `codex`    | `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`): `model`, `model_provider`, `model_reasoning_effort`, `profiles`, `profile`, `mcp_servers`, `approval_policy`, `sandbox_mode`, `sandbox_workspace_write`, `project_doc_max_bytes` |
| `opencode` | `<configHome>/opencode/opencode.json` then `opencode.jsonc`, `<project>/opencode.json` (JSONC)                                                         |
| `pi`       | `~/.pi/agent/settings.json` (`defaultProvider`, `defaultModel`)                                                                                        |

`CODEX_HOME` and `XDG_CONFIG_HOME` are honoured only when the plugin has no explicit `home`, as for the session files.
Later files win per MCP server name; a file that does not decode is reported `invalid` with the decoder's message, never
its content.

| Item kind       | Becomes                                                                                                                                                                                                                                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp-server`    | `mcp.servers.add` `{ server, replace? }`. Every environment or header value is a `secret:<NAME>_<KEY>` reference and is listed in `secrets`; a codex `bearer_token_env_var` adds `Authorization: secret:<NAME>_AUTHORIZATION` and the item says to store `Bearer <token>`. A URL with a query string is `unsupported`.                                        |
| `deny-rule`     | `policies.save` `{ name, tool, match, reason }`. `Bash(p:*)`/`Bash(p)` → `shell.run`; `Read(glob)` → `fs.read`; `Edit`/`Write(glob)` → `fs.write` and `fs.edit`; `WebFetch(domain:d)` → `web.fetch`; `mcp__srv__tool` → `mcp.<srv>.<tool>`; opencode `edit`/`bash`/`webfetch` deny entries. Everything else, and every `allow`/`ask` entry, is `unsupported`. |
| `approval-mode` | `config.set approvals.mode`: claude `default`/`acceptEdits`/`bypassPermissions`, codex `approval_policy` (with `sandbox_mode: danger-full-access` for `full-access`), opencode's edit/bash matrix. Looser than the current mode → `loosens`.                                                                                                                  |
| `default-model` | `config.set agent-loop.modelRoute`: a bare claude id gains `anthropic/`, a bare codex id `openai/` (or its `model_provider` when that is `openai`); `model_reasoning_effort` fills `effort` (`none` → `off`). A model `models.list` does not offer is `unsupported`, and a custom `model_provider` is reported unsupported. |
| `sandbox-mode` | codex `sandbox_mode` → `config.set tools.sandbox`: `workspace-write` becomes `{ mode: 'enforce' }` plus `network_access`/`writable_roots` from `sandbox_workspace_write`; `danger-full-access` becomes `{ mode: 'off' }`; `read-only` is skipped with a reason (NOTREcode's sandbox always allows writing the workspace).                                                                              |
| `project-doc`  | codex `project_doc_max_bytes` → `config.set agent-runtimes.codexProjectDocBytes` when at least 1024. `project_doc_fallback_filenames` and `project_root_markers` are skipped with a reason (plugin options, not settings).                                                                                                                                        |
| `profile`      | Each codex `[profiles.<name>]` → `profiles.import` (home): `approval_policy`, `sandbox_mode`, `model`/`model_provider`/`model_reasoning_effort` become a NOTREcode profile's `config.approvals.mode`, `tools.sandbox` and `agent-loop.modelRoute`; the rest of a codex profile is skipped key by key with a reason.                                                   |
| `active-profile` | codex `profile` → `config.set profile.default` when that profile was mapped.                                                                                                                                                                       |

Statuses: `new` (nothing like it yet), `same`, `differs` (an existing server, rule, profile or setting with a different
shape), `loosens` (a looser approval mode or sandbox), `unsupported` (no notrecode equivalent) and `unavailable` (the
plugin that would carry it is not loaded). Names are `<source>: <native rule> → <operation>` for a rule that maps to
several operations, clipped to 120. The preview's `skipped` list names every Codex key (dotted path, nested fields
included) with no NOTREcode mapping and why; nothing is invented or silently dropped.

`sessions.settings.apply` recomputes the preview first — a client's items are never trusted — then runs one operation per
selected item and reports `{ ok, error: "<_tag>: <hint>" }` per failure, so one refused write never aborts the batch.
By default only `new` items apply; `differs` and `loosens` items apply only when named in `items`, and `confirm: true` is
required. Each item's `secrets` list is what to set first (`notre secrets set <ALIAS>`), and the preview prints it.

CLI: `notre sessions settings preview --source claude` and `notre sessions settings apply --source claude --yes`
(generated from the exposures, with the preview shown before `--yes`). Tests: `plugins/sessions/test/settings.test.ts`
(fake home and project, `test/settings-fixtures.ts`, invented values such as `secret-value-123` that must never appear in
a preview, a log or a stored item).
