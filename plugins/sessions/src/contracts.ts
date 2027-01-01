import { defineOperation } from '@notrecode/kernel/operation'
import { Thread, ThreadArchived, ThreadNotFound, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Millis = Count.annotate({ description: 'Epoch milliseconds.' })

/**
 * Where sessions come from: other tools' local session files (`claude` = Claude Code, `codex`, `opencode`, `pi`, `dsh`) and
 * notrecode's own threads (`notrecode`). Other tools' directories are read only after the user enables their source.
 */
export const sessionSources = ['claude', 'codex', 'opencode', 'pi', 'dsh', 'notrecode'] as const
export const SessionSource = Schema.Literals(sessionSources)
export type SessionSource = typeof SessionSource.Type

const SourceSettings = Schema.Struct({
  /** Default for the source until the user enables or disables it (`sessions.enable`). */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** Extra directories to read for this source (for example a Claude Code profile outside the defaults). */
  roots: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const SessionsSettings = Schema.Struct({
  /** Per source (Claude Code, Codex, opencode, pi, DSH, notrecode threads): whether it is indexed, and extra directories to read. */
  sources: Schema.optionalKey(
    Schema.Struct({
      claude: Schema.optionalKey(SourceSettings),
      codex: Schema.optionalKey(SourceSettings),
      opencode: Schema.optionalKey(SourceSettings),
      pi: Schema.optionalKey(SourceSettings),
      dsh: Schema.optionalKey(SourceSettings),
      notrecode: Schema.optionalKey(SourceSettings),
    }).annotate({
      description: 'Per source (Claude Code, Codex, opencode, pi, DSH, notrecode threads): whether it is indexed, and extra folders to read.',
    }),
  ),
  /** The user home the default directories are under. Default `HOME`. */
  home: Schema.optionalKey(Schema.String).annotate({ description: 'The user home the default folders are under. Default `HOME`.' }),
  /** Sessions written per bulk batch; a waiting search runs between batches. Default 20. */
  batchSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))).annotate({
    description: 'Sessions written per bulk batch; a waiting search runs between batches. Default 20.',
  }),
  indexMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 1440 }))).annotate({
    description:
      'Bring the archive up to date every N minutes (sessions.index over the enabled sources, only changed files are read). Off by default: it reads local session files on a timer, and reading a changed 32 MB file holds the server for about 53 ms.',
  }),
  dshLive: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'List DSH sessions in the thread list (a DSH group) and open each as a thread that only reads that follows DSH as it writes. Off by default: it reads DSH’s session files.',
  }),
  dshGuiUrl: Schema.optionalKey(Schema.String).annotate({
    description: 'The DSH web GUI address “Open in DSH” links to. Default `http://127.0.0.1:3080`.',
  }),
})
export type SessionsSettings = typeof SessionsSettings.Type

export const SourceStatus = Schema.Struct({
  source: SessionSource,
  enabled: Schema.Boolean,
  /** Directories read for this source, the user's own and every AI-account profile's; empty for `notrecode`. */
  roots: Schema.Array(Schema.String),
  /** Sessions in the index. */
  sessions: Count,
  lastIndexedAt: Schema.NullOr(Millis),
  /** What to do next: enable it, index it, or nothing. */
  hint: Schema.String,
})
export type SourceStatus = typeof SourceStatus.Type

export const SessionSummary = Schema.Struct({
  /** `<source>:<id the tool gave it>`; what `sessions.show` and `sessions.import` take. */
  id: Schema.String,
  source: SessionSource,
  title: Schema.String,
  /** The directory the session ran in, when the tool records it. */
  cwd: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Millis),
  updatedAt: Millis,
  messages: Count,
  /** The raw file (the source of truth the index is rebuilt from); null for NOTREcode threads. */
  path: Schema.NullOr(Schema.String),
})
export type SessionSummary = typeof SessionSummary.Type

export const SessionRole = Schema.Literals(['user', 'assistant', 'tool'])
export type SessionRole = typeof SessionRole.Type

export const SessionMessage = Schema.Struct({
  seq: Count,
  role: SessionRole,
  /** Redacted (credential shapes, bearer tokens, `key=value` secrets) before it leaves the plugin. */
  text: Schema.String,
  at: Schema.NullOr(Millis),
})
export type SessionMessage = typeof SessionMessage.Type

export const IndexReport = Schema.Struct({
  /** Session files (or threads) looked at. */
  scanned: Count,
  /** Parsed and written because they were new or changed (by modification time and size). */
  indexed: Count,
  unchanged: Count,
  /** Gone from disk (or from a disabled source) and dropped from the index. */
  removed: Count,
  /** Files in a format this plugin cannot read (compressed `.jsonl.zst` Codex rollouts). */
  unsupported: Count,
  failed: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
})
export type IndexReport = typeof IndexReport.Type

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()('SessionNotFound', { id: Schema.String, hint: Schema.String }) {}

export class SessionsStorageFailure extends Schema.TaggedError<SessionsStorageFailure>()('SessionsStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class SessionImportUnsupported extends Schema.TaggedError<SessionImportUnsupported>()('SessionImportUnsupported', {
  id: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The archive reads threads and account profiles from their plugins by id, and answers without them when a plugin is not
 * loaded. Every operation below names what it calls (`callsOthersById`), so a boot narrowed to it holds those plugins: one
 * narrowed to this plugin alone said "no sessions matched" for a thread that exists.
 */
const archiveReads: ReadonlyArray<string> = ['accounts.list', 'messages.list', 'threads.list']
const archiveImports: ReadonlyArray<string> = ['accounts.list', 'messages.list', 'threads.get', 'threads.import']

export const sessionsSources = defineOperation({
  id: 'sessions.sources',
  kind: 'query',
  callsOthersById: archiveReads,
  exposure: ['default'],
  description:
    'The session archive sources (Claude Code, Codex, opencode, pi, DSH and notrecode threads): whether each is enabled, the folders it reads, and how many sessions are indexed. Reads nothing outside the index.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    sources: Schema.Array(SourceStatus),
    enabledExternal: Count,
    /** Sessions of other tools in the index. */
    indexedExternal: Count,
    /** Sessions of other tools imported as threads (sessions.import, sessions.importRecent). */
    importedExternal: Count,
  }),
  error: SessionsStorageFailure,
})

export const sessionsEnable = defineOperation({
  id: 'sessions.enable',
  kind: 'mutation',
  callsOthersById: archiveReads,
  exposure: ['admin'],
  description:
    "Enables (or with `enabled: false` disables and removes) one archive source. Another tool's session folder is never read until its source is enabled. Runs only when the person asked.",
  input: Schema.Struct({ source: SessionSource, enabled: Schema.Boolean }),
  output: SourceStatus,
  error: SessionsStorageFailure,
})

export const sessionsIndex = defineOperation({
  id: 'sessions.index',
  kind: 'mutation',
  callsOthersById: archiveReads,
  description:
    'Brings the session search index up to date with the enabled sources: only files whose modification time or size changed are read again; `rebuild: true` drops the index and reads everything (the raw files are the source of truth). Interactive searches run ahead of it. Reads local files only. Runs only when the person asked.',
  input: Schema.Struct({ source: Schema.optionalKey(SessionSource), rebuild: Schema.optionalKey(Schema.Boolean) }),
  output: IndexReport,
  error: SessionsStorageFailure,
})

export const SearchHit = Schema.Struct({
  session: SessionSummary,
  /** One redacted line around the best match. */
  snippet: Schema.String,
  /** Indexed messages that matched. */
  matches: Count,
  /** Distinct query words found in the session. */
  words: Count,
})
export type SearchHit = typeof SearchHit.Type

export const sessionsSearch = defineOperation({
  id: 'sessions.search',
  kind: 'query',
  callsOthersById: archiveReads,
  exposure: ['admin'],
  description:
    'Full-text search over archived sessions of Claude Code, Codex, opencode, pi, DSH and notrecode threads: sessions matching more query words first, then by relevance (BM25), then newest. Snippets are redacted. `indexing` says a bulk index is still running. A miss on an archive behind on NOTREcode threads reads what changed in those threads (never another tool’s files) and answers the same query again, so a thread made a minute ago is found; `sessions.index` is still the command for a full pass over every enabled source. Read-only.',
  input: Schema.Struct({
    query: Schema.NonEmptyString,
    source: Schema.optionalKey(SessionSource),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  output: Schema.Struct({ hits: Schema.Array(SearchHit), indexing: Schema.Boolean }),
  error: SessionsStorageFailure,
})

export const sessionsShow = defineOperation({
  id: 'sessions.show',
  kind: 'query',
  callsOthersById: archiveReads,
  exposure: ['admin'],
  description: 'One archived session read from its raw file (or thread): its summary and a page of redacted messages.',
  input: Schema.Struct({
    id: Schema.String,
    offset: Schema.optionalKey(Count),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Struct({ session: SessionSummary, messages: Schema.Array(SessionMessage), next: Schema.NullOr(Count) }),
  error: Schema.Union([SessionNotFound, SessionsStorageFailure, ThreadNotFound, ThreadsStorageFailure]),
})

export const sessionsImport = defineOperation({
  id: 'sessions.import',
  kind: 'mutation',
  callsOthersById: archiveImports,
  exposure: ['admin'],
  description:
    'Imports an external session (Claude Code, Codex, opencode, pi) as a notrecode thread through threads.import: user and assistant text, tool calls and results as typed parts, redacted, tool output clipped at 32 000 characters, the original timestamps. Importing the same session again returns the thread it made, unless `again: true`. The raw file is not changed. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.String,
    again: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Import a second copy even when this session was already imported.' }),
  }),
  output: Thread,
  error: Schema.Union([SessionNotFound, SessionImportUnsupported, SessionsStorageFailure, ThreadNotFound, ThreadArchived, ThreadsStorageFailure]),
})

export const sessionsImportRecent = defineOperation({
  id: 'sessions.importRecent',
  kind: 'mutation',
  callsOthersById: archiveImports,
  exposure: ['admin'],
  description:
    'Imports the newest sessions of other tools that were never imported as threads, newest file first, reading only the files it needs (an indexed unchanged file is known from its row) instead of indexing the whole archive. Runs only when the person asked.',
  input: Schema.Struct({
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
    source: Schema.optionalKey(SessionSource),
  }),
  output: Schema.Struct({ imported: Schema.Array(Schema.Struct({ session: Schema.String, thread: Thread })) }),
  error: Schema.Union([SessionNotFound, SessionImportUnsupported, SessionsStorageFailure, ThreadNotFound, ThreadArchived, ThreadsStorageFailure]),
})

export const operations = [sessionsSources, sessionsEnable, sessionsIndex, sessionsSearch, sessionsShow, sessionsImport, sessionsImportRecent] as const

/** The DSH live view is off: nothing of DSH's is read until the setting turns it on. */
export class DshLiveDisabled extends Schema.TaggedError<DshLiveDisabled>()('DshLiveDisabled', { hint: Schema.String }) {}

export const DshSession = Schema.Struct({
  /** The thread id it opens under: `dsh:<DSH session id>`; what threads.get and messages.watch take. */
  thread: Schema.String,
  title: Schema.String,
  /** The folder the session works in. */
  cwd: Schema.NullOr(Schema.String),
  createdAt: Millis,
  updatedAt: Millis,
  /** A turn is open: DSH is working on it now. */
  working: Schema.Boolean,
  /** Turns and model steps so far, as DSH counts them. */
  turns: Count,
  steps: Count,
  /** The session in the DSH web GUI (`dshGuiUrl`). */
  link: Schema.String,
})
export type DshSession = typeof DshSession.Type

const DshListInput = Schema.Struct({
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))).annotate({
    description: 'How many sessions, newest first. Default 30.',
  }),
})

export const sessionsDshList = defineOperation({
  id: 'sessions.dshList',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The DSH sessions on this machine, newest first: title, folder, whether DSH is working on one now, and its thread id (`dsh:<id>`, opened read-only with threads.get and messages.watch) and DSH link. Reads DSH’s files, never writes them. Needs `sessions.dshLive`.',
  input: DshListInput,
  output: Schema.Struct({ sessions: Schema.Array(DshSession) }),
  error: Schema.Union([DshLiveDisabled, SessionsStorageFailure]),
})

export const sessionsDshGet = defineOperation({
  id: 'sessions.dshGet',
  kind: 'query',
  exposure: ['admin'],
  description: 'One DSH session by its thread id (`dsh:<id>`): title, folder, whether DSH is working on it, its DSH link. Needs `sessions.dshLive`.',
  input: Schema.Struct({ thread: Schema.String }),
  output: DshSession,
  error: Schema.Union([DshLiveDisabled, SessionNotFound, SessionsStorageFailure]),
})

export const sessionsDshWatch = defineOperation({
  id: 'sessions.dshWatch',
  kind: 'subscription',
  exposure: ['admin'],
  description:
    'The DSH session list, then the list again each time DSH writes a session (file events, coalesced; nothing is polled); with `thread`, that one session only. Needs `sessions.dshLive`.',
  input: Schema.Struct({
    ...DshListInput.fields,
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'Follow this one session (`dsh:<id>`) instead of the list.' }),
  }),
  output: Schema.Struct({ sessions: Schema.Array(DshSession) }),
  error: Schema.Union([DshLiveDisabled, SessionsStorageFailure]),
})

export const dshOperations = [sessionsDshList, sessionsDshGet, sessionsDshWatch] as const
