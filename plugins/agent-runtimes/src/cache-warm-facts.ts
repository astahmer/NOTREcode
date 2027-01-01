import { ExternalSpent } from '@notrecode/agent-runtime-contracts/turn'
import { ParticipantSchema } from '@notrecode/kernel/delegation'
import { PresetToolPolicy } from '@notrecode/runtime-contracts/tool-policy'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { TurnIsolation } from '@notrecode/runtime-contracts/turn-isolation'
import { Option, Schema } from 'effect'

/**
 * What a turn of a warm-capable CLI decided, written down so a keep-warm ping can rebuild the same launch after a restart.
 * These are results, not inputs: the arguments and environment names the turn really used, with no secret and no
 * environment value. The ping re-reads the plugin's own launch additions and the account's lease when it runs.
 */

/** A lock a thread's mode puts on its turns (`Hold` in packages/runtime-contracts/src/only-reads.ts). */
const CacheWarmHold = Schema.Struct({
  state: Schema.Literals(['free', 'held', 'unknown']),
  by: Schema.String,
  why: Schema.Literals(['setting', 'plan']),
  cut: Schema.optionalKey(Schema.Literal(true)),
})

/** The tool list a preset holds the turn to (`ExternalToolList`, packages/agent-runtime-contracts/src/protocol.ts). */
const CacheWarmToolList = Schema.Struct({
  preset: Schema.String,
  policy: PresetToolPolicy,
})

export const CacheWarmFacts = Schema.Struct({
  /** Who the turn ran as: agent, thread, the run that wrote the facts and the person it ran for. */
  agent: Schema.String,
  threadId: Schema.String,
  runId: Schema.String,
  /** The person the turn ran for, as the turn's own actor carries it (`onBehalfOf`): a restored call acts as the same one. */
  user: ParticipantSchema,
  /** The account the session lives in, as leased; null when the CLI runs on its own login. */
  account: Schema.NullOr(Schema.String),
  /** The project the turn ran in, when the thread has one: the usage rows of a restored call are attributed to it, as the turn's own. */
  project: Schema.optionalKey(Schema.String),
  /** The CLI session the turn ran in, which the ping resumes. */
  sessionId: Schema.String,
  /** The directory the CLI ran in: the root of the project. */
  cwd: Schema.String,
  approvalMode: Schema.NullOr(Schema.Literals(['ask', 'auto-edit', 'auto-review', 'full-access', 'full-auto'])),
  editsAllowed: Schema.Boolean,
  isolation: Schema.NullOr(TurnIsolation),
  /** Whether the lease owns the CLI's home (`ExternalAccountLease.ownsHome`). */
  ownsHome: Schema.Boolean,
  /** The projects added beside the root (`--add-dir`). */
  directories: Schema.Array(Schema.String),
  /** The thread's lock, when it held the turn to reads (`--tools` through the lock's own list). */
  onlyReads: Schema.NullOr(CacheWarmHold),
  toolList: Schema.NullOr(CacheWarmToolList),
  /** Whether the turn ran in code mode, so its gateway names the one listed tool: the ping rebuilds that list, or its prompt misses the cache. Absent: the normal list. */
  codeMode: Schema.optionalKey(Schema.Boolean),
  presetSignature: Schema.NullOr(Schema.String),
  agentPreset: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(ReasoningEffort),
  /** Whether the turn had the permission and question callbacks; their presence changes the arguments. */
  askPermission: Schema.Boolean,
  askQuestion: Schema.Boolean,
  askCall: Schema.Boolean,
  askMissed: Schema.Boolean,
  /** Whether the turn's gateway names a run (a cold session) or the thread only (a warm session). */
  gatewayRunId: Schema.Boolean,
  /** The result of `windowOf(session)` and the turn's `contextCap`, which `protocolOf` rebuilds the protocol from. */
  compactWindow: Schema.optionalKey(Schema.Union([Schema.Int, Schema.Literal('auto')])),
  contextCap: Schema.optionalKey(Schema.Int),
  /** The output cap of the turn and the folder of its full texts: the ping launches with the same `--add-dir` and hook, or its prompt misses the cache. Absent when off. */
  outputCap: Schema.optionalKey(Schema.Struct({ cap: Schema.Int, folder: Schema.String })),
  /** Whether the session lists the claude.ai skills by name: the ping names them too, or its prompt misses the cache. Absent when off. */
  skillNamesOnly: Schema.optionalKey(Schema.Boolean),
  /** Whether the turn carried an instructions text, and its hash (the text itself is never stored). */
  instructionsRun: Schema.Boolean,
  appendedHash: Schema.NullOr(Schema.String),
  /** The session's totals and the last reported spend, which the ping's share of the cache is computed from. */
  session: ExternalSpent,
  /** The session's size after the turn: its last request's prompt and the answer to it; 0 when it was not measured. */
  promptTokens: Schema.Int,
  compactAt: Schema.optionalKey(Schema.Int),
  /** A wake turn's facts carry on those of the turn that started its CLI session: the run of that turn, whose input the appended text is read from. */
  launchedBy: Schema.optionalKey(Schema.String),
  /** When the cache was last written or read, in epoch milliseconds. */
  cachedAt: Schema.Int,
})
export type CacheWarmFacts = typeof CacheWarmFacts.Type

/** The facts a run recorded under `external-cache-warm`, or none when the entry is not one. */
export const readCacheWarm = (data: typeof Schema.Json.Type): Option.Option<CacheWarmFacts> => Schema.decodeUnknownOption(CacheWarmFacts)(data)
