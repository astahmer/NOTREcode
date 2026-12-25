import { defineOperation } from '@notrecode/kernel/operation'
import { ModelId, ModelMessage, ToolSpec } from '@notrecode/models/contracts'
import { Schema } from 'effect'
import { CacheBreakSection } from './cache-break-section.ts'
import { AgentLoopFailure, AgentMode, AgentModelMissing, AgentNotFound, ThreadErrors } from './contracts.ts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveCount = Schema.Int.check(Schema.isGreaterThan(0))

export const AgentContext = Schema.Struct({
  agent: Schema.String,
  model: Schema.String,
  system: Schema.String,
  messages: Schema.Array(ModelMessage),
  tools: Schema.Array(ToolSpec),
  estimatedTokens: Count,
  /** Highest message seq the prompt includes. */
  through: Count,
  /** Instruction files that were included, in order. */
  instructions: Schema.Array(Schema.String),
  /** The bounded memory digest appended after the instructions, or null when the memory plugin is not loaded. */
  memory: Schema.NullOr(Schema.Struct({ notes: Count, bytes: Count, truncated: Schema.Boolean })),
  mode: AgentMode,
})
export type AgentContext = typeof AgentContext.Type

export const ContextSection = Schema.Literals(['system', 'instructions', 'memory', 'mode', 'threads', 'tools', 'history', 'attachments'])
export type ContextSection = typeof ContextSection.Type

export const ContextPart = Schema.Struct({
  section: ContextSection,
  /** Estimated tokens (4 characters per token). */
  tokens: Count,
  /** Share of the context window, in percent. */
  percent: Schema.Number,
  /** Part of the frozen prefix (system + tools): byte-stable across steps, so a provider cache serves it. */
  prefix: Schema.Boolean,
})
export type ContextPart = typeof ContextPart.Type

/** What `agent.context` adds to the prompt: where the tokens go, how full the window is, what caching and compaction do. */
export const ContextReport = Schema.Struct({
  ...AgentContext.fields,
  breakdown: Schema.Array(ContextPart),
  window: Schema.Struct({
    size: PositiveCount,
    used: Count,
    percent: Schema.Number,
    /** Estimated prompt size at which compaction runs before a model call. */
    compactAt: Count,
  }),
  /** The frozen prefix: its estimated tokens and a hash of its bytes (equal hash, cache-served prefix). */
  prefix: Schema.Struct({
    tokens: Count,
    hash: Schema.String,
    /**
     * How many ancestors the thread's lineage names (`threads.tree`): 0 for a root. A child names its parent in the
     * prefix, so the bytes it shares with its coordinator's history stay its own and never move when the parent does.
     */
    ancestors: Count,
  }),
  /**
   * The thread's recorded model calls: how many prompt tokens the provider served from its cache, and how many it wrote
   * into it for the next call to read. Null without usage records.
   */
  cache: Schema.NullOr(Schema.Struct({ calls: Count, inputTokens: Count, cachedTokens: Count, cacheWriteTokens: Count, hitPercent: Schema.Number })),
  /**
   * The newest step whose request did not start with the previous step's bytes, and which part moved first; null when
   * every recorded step kept its prefix, and for a thread a CLI runtime answers, whose requests this loop does not build.
   */
  cacheBreak: Schema.NullOr(Schema.Struct({ runId: Schema.String, step: Schema.Int, seq: Schema.Int, section: CacheBreakSection })),
  /** What `context.compact` would do now: prune old large tool results, then summarize everything before the kept turns. */
  compaction: Schema.Struct({
    enabled: Schema.Boolean,
    wouldRun: Schema.Boolean,
    prune: Schema.Struct({ results: Count, tokens: Count }),
    summarize: Schema.Struct({ messages: Count, throughSeq: Schema.NullOr(Count), tokens: Count }),
  }),
})
export type ContextReport = typeof ContextReport.Type

export const agentContext = defineOperation({
  id: 'agent.context',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    'The exact prompt the next model call on a thread would send (system prompt with instructions and memory, messages after compaction, tools), with estimated tokens by section, the share of the context window, the frozen prefix the provider cache serves, the cache hit rate, the newest step that broke that prefix and its section, and what compaction would drop. Read-only.',
  input: Schema.Struct({
    threadId: Schema.String,
    agent: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(ModelId),
    summary: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'true leaves the prompt text out (system empty, no messages, no tools): the counts, window, cache and compaction stay. On a thread a CLI runtime answers, only its newest messages are read for them.',
    }),
  }),
  output: ContextReport,
  error: Schema.Union([AgentNotFound, AgentModelMissing, AgentLoopFailure, ...ThreadErrors]),
})

/** The context operations a CLI may call, in one list: what `notre ops list` shows for this module. */
export const operations = [agentContext] as const
