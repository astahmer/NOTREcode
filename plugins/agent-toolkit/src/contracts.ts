import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * What one thread's agent can use: the tools it is offered (as the model sees them), the skills and MCP servers behind
 * them, the instruction files and memory its next turn loads. Ported from `@dshfiles/agent-toolkit` 0.1.0 (MIT,
 * `src/toolkit-model.ts`, `src/context-model.ts`): DSH read its registries in the page; here one read operation answers
 * every channel, so the CLI, an agent and the panel see the same rows.
 */

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * Where a tool comes from, as the panel files it. `native`: the harness's own coding tools (files, shell, the agent loop,
 * the runtime), which is what DSH called its own tools; `memory`: the memory plugin's; `mcp`: a connected MCP server's;
 * `plugin`: every other plugin's.
 */
export const ToolSource = Schema.Literals(['native', 'plugin', 'mcp', 'memory'])
export type ToolSource = typeof ToolSource.Type

/**
 * How the model reaches a tool. `always`: in every model call. `loaded`: a `tools_search` in this thread found it, so it
 * is offered in full from then on. `deferred`: in the catalog, reached through `tools_search` first.
 */
export const ToolOffer = Schema.Literals(['always', 'loaded', 'deferred'])
export type ToolOffer = typeof ToolOffer.Type

export const ToolkitTool = Schema.Struct({
  /** The name the model calls it by (`fs_read`). */
  name: Schema.String,
  /** The operation it runs (`fs.read`). */
  operation: Schema.String,
  source: ToolSource,
  /** The plugin whose implementation answers it; `null` when nothing implements it for this caller. */
  owner: Schema.NullOr(Schema.String),
  /** The owner as a person reads it: `Agent presets`, or the MCP server's name. */
  ownerName: Schema.NullOr(Schema.String),
  kind: Schema.Literals(['query', 'mutation']),
  /** A query, or a mutation its plugin exposes as changing nothing. */
  readOnly: Schema.Boolean,
  /** Its plugin marks it as destroying or overwriting state. */
  destructive: Schema.Boolean,
  offer: ToolOffer,
  description: Schema.String,
})
export type ToolkitTool = typeof ToolkitTool.Type

export const ToolkitSkill = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  /** `installed`: under the home's `skills/`; `project`: in the project's `.agents/skills` or `.claude/skills`. */
  origin: Schema.Literals(['installed', 'project']),
  /** The pack that installed it. */
  pack: Schema.NullOr(Schema.String),
  /** Its `SKILL.md`, so the panel opens the instructions the agent reads. */
  file: Schema.String,
})
export type ToolkitSkill = typeof ToolkitSkill.Type

export const ToolkitMcpServer = Schema.Struct({
  name: Schema.String,
  transport: Schema.Literals(['stdio', 'http', 'sse', 'websocket', 'unknown']),
  state: Schema.Literals(['connected', 'failed', 'disconnected', 'unsupported', 'untrusted']),
  error: Schema.NullOr(Schema.String),
  /** The server's tools as the model sees them. */
  tools: Schema.Array(Schema.String),
})
export type ToolkitMcpServer = typeof ToolkitMcpServer.Type

export const ToolkitMemory = Schema.Struct({
  /** The digest the next turn appends: notes, bytes and whether the bound cut some; `null` when it adds nothing. */
  digest: Schema.NullOr(Schema.Struct({ notes: Count, bytes: Count, truncated: Schema.Boolean })),
  /** Stored notes this thread can see (personal, team and its project's), counted by kind, most first. */
  byKind: Schema.Array(Schema.Struct({ kind: Schema.String, count: Count })),
})
export type ToolkitMemory = typeof ToolkitMemory.Type

/** What the next turn's prompt holds, by section: estimated tokens at four characters each, never billed numbers. */
export const ToolkitContext = Schema.Struct({
  agent: Schema.String,
  model: Schema.String,
  /** Instruction files the next turn loads, in order. */
  instructions: Schema.Array(Schema.String),
  sections: Schema.Array(Schema.Struct({ section: Schema.String, tokens: Count })),
  estimatedTokens: Count,
  window: Count,
})
export type ToolkitContext = typeof ToolkitContext.Type

/** A plugin of this installation, with how many of this agent's tools it answers; `native`: one of the harness's own. */
export const ToolkitPlugin = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.NullOr(Schema.String),
  status: Schema.Literals(['enabled', 'settings-only', 'not-installed', 'disabled', 'failed', 'pending']),
  native: Schema.Boolean,
  tools: Count,
})
export type ToolkitPlugin = typeof ToolkitPlugin.Type

export const ToolkitPart = Schema.Literals(['plugins', 'skills', 'mcp', 'memory', 'context'])
export type ToolkitPart = typeof ToolkitPart.Type

/** A part the read could not answer, and what to do about it: a missing plugin never blanks the rest. */
export const ToolkitGap = Schema.Struct({ part: ToolkitPart, message: Schema.String, hint: Schema.String })
export type ToolkitGap = typeof ToolkitGap.Type

export const ToolkitReport = Schema.Struct({
  /** The thread read; `null`: no thread was named, so these are the agent's tools outside any thread. */
  threadId: Schema.NullOr(Schema.String),
  agent: Schema.String,
  /** `none`: no catalog; `eager`: every catalog tool in every call; `deferred`: reached through `tools_search`. */
  mode: Schema.Literals(['none', 'eager', 'deferred']),
  /** Sorted by name. */
  tools: Schema.Array(ToolkitTool),
  /** `null`: unknown, and `gaps` says why. */
  plugins: Schema.NullOr(Schema.Array(ToolkitPlugin)),
  skills: Schema.NullOr(Schema.Array(ToolkitSkill)),
  mcp: Schema.NullOr(Schema.Array(ToolkitMcpServer)),
  memory: Schema.NullOr(ToolkitMemory),
  context: Schema.NullOr(ToolkitContext),
  gaps: Schema.Array(ToolkitGap),
})
export type ToolkitReport = typeof ToolkitReport.Type

export class ToolkitUnavailable extends Schema.TaggedError<ToolkitUnavailable>()('ToolkitUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const toolkitDescribe = defineOperation({
  id: 'toolkit.describe',
  kind: 'query',
  exposure: ['ui'],
  description:
    "Everything an agent can use in a thread: each tool as the model sees it (its name, the operation it runs, whether it is native, a plugin's, an MCP server's or memory's, the owning plugin, read-only or may write, always offered or found through tools_search), the skills, the MCP servers, the memory and the instruction files its next turn loads. Without threadId: the agent's tools outside any thread. Read-only.",
  input: Schema.Struct({
    threadId: Schema.optionalKey(
      Schema.NonEmptyString.annotate({ description: 'The thread whose agent to describe; omitted: the agent’s tools outside any thread.' }),
    ),
    agent: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'An agent other than the thread’s own, by id.' })),
  }),
  output: ToolkitReport,
  error: ToolkitUnavailable,
})
