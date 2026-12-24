import { Schema } from 'effect'
import { ExternalRateLimitWindow } from './accounts.ts'
import { Count } from './count.ts'

const UsageFields = {
  provider: Schema.String,
  model: Schema.NullOr(Schema.String),
  inputTokens: Count,
  outputTokens: Count,
  cachedTokens: Count,
  /** The part of `inputTokens` the CLI wrote into its prompt cache on this call (`cache_creation_input_tokens` or its ledger). */
  cacheWriteTokens: Schema.optionalKey(Count),
  /** The model requests these figures total, when the CLI reports them per turn (Claude Code's `num_turns`). */
  modelCalls: Schema.optionalKey(Count),
  costMicros: Count,
}

/**
 * What a CLI's own subagent did (Claude Code's `Agent` call, Codex's `spawnAgent`, OpenCode's `subagent`): it started
 * (in the background or not), wrote, called a tool, got a tool's answer, or ended. Its work is not the agent's answer, so
 * it is kept apart under the call that started it. The runtime adapter says which call started a subagent (`Started`);
 * `Ended` is for a runtime whose start call answers before its subagent does. `Backgrounded` marks one of a subagent's
 * own commands that runs on in the background, which is not a subagent.
 */
const SubagentActivity = Schema.Union([
  Schema.TaggedStruct('Started', {
    background: Schema.Boolean,
    /** False when the CLI waits for background work but never streams a separate wake result. */
    outlivesTurn: Schema.optionalKey(Schema.Boolean),
    /** Its short label (Claude's `description`); null leaves the reader to the start call's input. */
    name: Schema.NullOr(Schema.String),
    /** What it was asked; null leaves the reader to the start call's input. */
    task: Schema.NullOr(Schema.String),
    /** The model it runs on, when the runtime knows it. */
    model: Schema.NullOr(Schema.String),
    /** The CLI's own id for it (Claude's `task_id`), which a later message to it names (`SendMessage { to }`). */
    agentId: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('Ended', { state: Schema.Literals(['finished', 'failed', 'cancelled']), text: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct('Backgrounded', {}),
  Schema.TaggedStruct('Text', { text: Schema.String }),
  Schema.TaggedStruct('ToolCall', { callId: Schema.String, tool: Schema.String, input: Schema.Json }),
  Schema.TaggedStruct('ToolResult', { callId: Schema.String, output: Schema.Json, isError: Schema.Boolean }),
])

/**
 * One thing a CLI's JSON event stream said, normalized across CLIs. A line can carry several: an assistant line has
 * text and tool calls, a tool-result line has results, a result line has usage.
 */
export const ExternalEvent = Schema.Union([
  Schema.TaggedStruct('Subagent', { parent: Schema.String, activity: SubagentActivity }),
  Schema.TaggedStruct('Session', { sessionId: Schema.String }),
  Schema.TaggedStruct('Model', { model: Schema.String }),
  /** The CLI's own name for the message this line completed: where a copy of its session can start (`forkAt`). */
  Schema.TaggedStruct('Reached', { messageId: Schema.String }),
  Schema.TaggedStruct('Text', { text: Schema.String }),
  Schema.TaggedStruct('Reasoning', { text: Schema.String }),
  Schema.TaggedStruct('ToolCall', { callId: Schema.String, tool: Schema.String, input: Schema.Json }),
  Schema.TaggedStruct('ToolResult', { callId: Schema.String, output: Schema.Json, isError: Schema.Boolean }),
  Schema.TaggedStruct('Usage', {
    ...UsageFields,
    /**
     * A running total rather than one segment's spend: the turn records only what it grew by. `process`: the CLI
     * process's total, from zero each process (Claude Code's `modelUsage` and `total_cost_usd`); `session`: the CLI
     * session's total across the turns that resumed it (`codex exec`'s `turn.completed`), whose previous value the thread
     * keeps (`sessionSpentKind`).
     */
    ledger: Schema.optionalKey(Schema.Literals(['process', 'session'])),
    /**
     * How to know the time the model worked for these tokens, tools left out. `Total`: the CLI process's running total of
     * its model requests' time, with the output tokens it had written by then (Claude Code's `duration_api_ms`, subagents
     * included in both). `ToolsMarked`: the CLI reports no time and marks each tool's start and end (`ToolClock`). Absent
     * for a CLI that does neither.
     */
    time: Schema.optionalKey(Schema.Union([Schema.TaggedStruct('Total', { ms: Count, outputTokens: Count }), Schema.TaggedStruct('ToolsMarked', {})])),
  }),
  /** A tool of the CLI's main session started or ended: only the time it took is read, its row is the call's own event. */
  Schema.TaggedStruct('ToolClock', { callId: Schema.String, running: Schema.Boolean }),
  /**
   * The prompt the CLI's latest main-session request sent (cache reads, writes and uncached input), and the point where
   * the CLI compacts it on its own, when the runtime knows it: the thread's context meter reads the CLI's context, not
   * an estimate of notrecode's mirror of it. `call` names the request, how much of its prompt the cache served and how long
   * the cache keeps what it wrote, from a CLI that reports them: several lines can belong to one request.
   */
  Schema.TaggedStruct('Context', {
    tokens: Count,
    window: Schema.optionalKey(Count),
    compactAt: Schema.optionalKey(Count),
    call: Schema.optionalKey(Schema.Struct({ id: Schema.String, cached: Count, lifetimeMs: Count })),
  }),
  /**
   * The CLI shortens its conversation on its own (`active`), then goes on: until it is over nothing else runs, and a long
   * thread waits minutes for it. Claude Code repeats the start every 30 s while it lasts.
   */
  Schema.TaggedStruct('Compacting', { active: Schema.Boolean, failed: Schema.optionalKey(Schema.Literal(true)) }),
  /** The agent answered, and its CLI waits for a command it left running before it ends the turn. Any later event ends the wait. */
  Schema.TaggedStruct('Leftover', {}),
  /**
   * `cause`: the specific error a CLI printed mid-run (Command Code's `run_error`), which a later, generic Failure on its
   * result line extends instead of replacing.
   */
  Schema.TaggedStruct('Failure', { message: Schema.String, cause: Schema.optionalKey(Schema.Literal(true)) }),
  /**
   * What started a turn the person did not: a background task that reported (`task`, its summary) or a message another
   * agent or session sent this one (`agent`, its text). A turn a person's message started carries none.
   */
  Schema.TaggedStruct('Trigger', { source: Schema.Literals(['task', 'agent']), text: Schema.String }),
  Schema.TaggedStruct('RateLimits', { windows: Schema.Array(ExternalRateLimitWindow) }),
  /**
   * A part of a line this protocol cannot read (a content block a newer CLI added): the line's other parts still count,
   * and the process reader counts this one in `unhandledLines` instead of handing it on.
   */
  Schema.TaggedStruct('Unhandled', { part: Schema.String }),
])
export type ExternalEvent = typeof ExternalEvent.Type
