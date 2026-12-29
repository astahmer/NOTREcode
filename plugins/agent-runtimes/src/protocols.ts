/* oxlint-disable antislop/no-export-bag -- the protocol table and the two model-id helpers are boundary exports callers import together; a namespace class would only wrap them. */
import { Context, Effect, Layer, Option, Schema } from 'effect'
import type { ExternalRateLimitWindow } from '@notrecode/agent-runtime-contracts/accounts'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { claudeCodeProtocolId, codexProtocolId, opencodeAgentId } from '@notrecode/agent-runtime-contracts/ids'
import type {
  ExternalImage,
  ExternalPermissionAsk,
  ExternalPermissionPrompt,
  ExternalProtocol,
  ExternalProtocolArgs,
  McpGatewayServer,
} from '@notrecode/agent-runtime-contracts/protocol'
import { claudeBackgroundPinDefaultMs } from '@notrecode/agent-runtime-contracts/runtime-options'
import { RoutePick } from '@notrecode/runtime-contracts/route-pick'
import { antigravityProtocol } from './protocol-antigravity.ts'
import { codexAppServerProtocol } from './protocol-codex-app-server.ts'
import { codexConfigArgs } from './codex-config.ts'
import { ensureCodexHookTrust } from './codex-hook-trust.ts'
import { claudeReadingSettings } from './only-reads-hooks.ts'
import { claudeToolListNames, claudeToolListSettings } from './tool-list.ts'
import { claudeAiSkillNames } from './skill-names.ts'
import { copilotProtocol } from './protocol-copilot.ts'
import { opencodeProtocol } from './protocol-opencode.ts'
import { piProtocol } from './protocol-pi.ts'
import { vibeProtocol } from './protocol-vibe.ts'
import { codexEvents, decodeCodexLine } from '@notrecode/agent-runtime-contracts/codex-lines'
import { jsonOf, short } from '@notrecode/agent-runtime-contracts/protocol-lines'
import { McpForm, McpFormSchema } from './mcp-form.ts'
import { cliAnswerWords } from '@notrecode/agent-runtime-contracts/protocol'
import { cliActivity, codexToolViews } from './tool-views.ts'

export { antigravityProtocol, copilotProtocol, opencodeProtocol, piProtocol, vibeProtocol }

const claudeTextBlock = Schema.Struct({ type: Schema.Literal('text'), text: Schema.String })
const claudeThinkingBlock = Schema.Struct({ type: Schema.Literal('thinking'), thinking: Schema.String })
const claudeToolUseBlock = Schema.Struct({ type: Schema.Literal('tool_use'), id: Schema.String, name: Schema.String, input: Schema.Json })
const claudeToolResultBlock = Schema.Struct({
  type: Schema.Literal('tool_result'),
  tool_use_id: Schema.String,
  content: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.Json)])),
  is_error: Schema.optionalKey(Schema.Boolean),
})
/** Encrypted thinking (the Messages API's `redacted_thinking`): known, with nothing to show. */
const claudeRedactedThinkingBlock = Schema.Struct({ type: Schema.Literal('redacted_thinking') })
const ClaudeBlock = Schema.Union([claudeTextBlock, claudeThinkingBlock, claudeRedactedThinkingBlock, claudeToolUseBlock, claudeToolResultBlock])
const decodeClaudeBlock = Schema.decodeUnknownOption(ClaudeBlock)
const decodeBlockType = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.String }))
/** A block this protocol cannot read, named by its type: a newer CLI's addition must not take its line's answer with it. */
/** A request that wrote its cache for five minutes only; one that wrote nothing, or an hour's worth, keeps the CLI's usual hour. */
const writesFiveMinutes = (written: { readonly ephemeral_5m_input_tokens?: number; readonly ephemeral_1h_input_tokens?: number } | undefined) =>
  (written?.ephemeral_5m_input_tokens ?? 0) > 0 && (written?.ephemeral_1h_input_tokens ?? 0) === 0

const unhandledBlock = (raw: Schema.Json): ExternalEvent => ({
  _tag: 'Unhandled',
  part: Option.match(decodeBlockType(raw), { onNone: () => 'a block with no type', onSome: block => block.type }),
})
/** The `Agent` call's own answer when its subagent runs in the background (claude 2.1.314 and 2.1.332, recorded). */
const decodeAsyncLaunch = Schema.decodeUnknownOption(Schema.Struct({ isAsync: Schema.Literal(true) }))
const decodeJsonRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

const ClaudeUnifiedWindow = Schema.Struct({ utilization: Schema.optionalKey(Schema.Number), resetsAt: Schema.optionalKey(Schema.Number) })

/** Utilization is a 0–1 fraction and `resetsAt` epoch seconds; `rateLimitType` names the window that binds now. */
const ClaudeRateLimitInfo = Schema.Struct({
  status: Schema.String,
  rateLimitType: Schema.optionalKey(Schema.String),
  utilization: Schema.optionalKey(Schema.Number),
  resetsAt: Schema.optionalKey(Schema.Number),
  isUsingOverage: Schema.optionalKey(Schema.Boolean),
  unifiedWindows: Schema.optionalKey(Schema.Record(Schema.String, ClaudeUnifiedWindow)),
})

/** Set on the lines a subagent (Claude Code's `Agent` tool) writes: the id of the `Agent` call that started it. */
const parentToolUseId = Schema.optionalKey(Schema.NullOr(Schema.String))

/** One model's line of the process-wide ledger a result carries (`modelUsage`), subagents included. */
const ClaudeModelUsage = Schema.Struct({
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  cacheReadInputTokens: Schema.optionalKey(Schema.Number),
  cacheCreationInputTokens: Schema.optionalKey(Schema.Number),
  costUSD: Schema.optionalKey(Schema.Number),
})

type ClaudeModelUsage = typeof ClaudeModelUsage.Type

/**
 * The full id of the model a result spent the most tokens on: a turn whose `system` init line was not read (a warm or
 * resumed session) has no other name for it than the `--model` alias it was started with.
 */
const mainModelOf = (usage: Readonly<Record<string, ClaudeModelUsage>> | undefined): string | null => {
  const tokens = (entry: ClaudeModelUsage) => entry.inputTokens + entry.outputTokens + (entry.cacheReadInputTokens ?? 0) + (entry.cacheCreationInputTokens ?? 0)
  const ranked = Object.entries(usage ?? {}).toSorted(([, left], [, right]) => tokens(right) - tokens(left))
  return ranked[0]?.[0] ?? null
}

/** A message another session sent this one, as Claude Code hands it to the model: `<cross-session-message from="…">…`. */
const crossSessionPattern = /^\s*<cross-session-message\b[^>]*>([\s\S]*?)(?:<\/cross-session-message>\s*)?$/u

/** The text of a user line that is another session's message; undefined for the person's own words or a tool result. */
const crossSessionText = (content: string | ReadonlyArray<Schema.Json>): string | undefined => {
  const texts =
    typeof content === 'string'
      ? [content]
      : content.flatMap(raw => {
          const block = decodeClaudeBlock(raw)
          return Option.isSome(block) && block.value.type === 'text' ? [block.value.text] : []
        })
  for (const text of texts) {
    const match = crossSessionPattern.exec(text)
    if (match !== null) return (match[1] ?? '').trim()
  }
  return undefined
}

const ClaudeLine = Schema.Union([
  Schema.Struct({ type: Schema.Literal('rate_limit_event'), rate_limit_info: ClaudeRateLimitInfo }),
  // A background subagent finished: its outcome is the answer of the `Agent` call that started it.
  Schema.Struct({
    type: Schema.Literal('system'),
    subtype: Schema.Literal('task_notification'),
    tool_use_id: Schema.String,
    status: Schema.String,
    summary: Schema.optionalKey(Schema.String),
  }),
  // A subagent (`local_agent`) started for the `Agent` call `tool_use_id`, in the background or not.
  Schema.Struct({
    type: Schema.Literal('system'),
    subtype: Schema.Literal('task_started'),
    tool_use_id: Schema.String,
    task_id: Schema.optionalKey(Schema.String),
    task_type: Schema.Literal('local_agent'),
    is_backgrounded: Schema.optionalKey(Schema.Boolean),
  }),
  // A subagent's own background command (`Bash` with `run_in_background`), started by its call `tool_use_id`: until its
  // `task_notification` answers that call, the subagent is waiting on it, even after it reported back for now.
  Schema.Struct({
    type: Schema.Literal('system'),
    subtype: Schema.Literal('task_started'),
    tool_use_id: Schema.String,
    task_type: Schema.Literal('local_bash'),
    owned_by_subagent: Schema.Literal(true),
    is_backgrounded: Schema.Literal(true),
  }),
  // What the CLI does between its messages (claude 2.1.314): `compacting` while it shortens the conversation, repeated
  // every 30 s, then `null` with how that went; `requesting` as each model request starts.
  Schema.Struct({
    type: Schema.Literal('system'),
    subtype: Schema.Literal('status'),
    session_id: Schema.String,
    status: Schema.NullOr(Schema.String),
    compact_result: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal('system'),
    subtype: Schema.String,
    session_id: Schema.String,
    model: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal('assistant'),
    session_id: Schema.String,
    uuid: Schema.optionalKey(Schema.String),
    parent_tool_use_id: parentToolUseId,
    // Each block is decoded on its own (`decodeClaudeBlock`), so one the protocol does not know leaves the others.
    message: Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      /** `<synthetic>` on the CLI's own error notice (a spend limit, an API error), which the failed `result` repeats. */
      model: Schema.optionalKey(Schema.String),
      content: Schema.Array(Schema.Json),
      /** The request this message answers: its prompt is the CLI's context at that call. */
      usage: Schema.optionalKey(
        Schema.Struct({
          input_tokens: Schema.Number,
          cache_read_input_tokens: Schema.optionalKey(Schema.Number),
          cache_creation_input_tokens: Schema.optionalKey(Schema.Number),
          cache_creation: Schema.optionalKey(
            Schema.Struct({
              ephemeral_5m_input_tokens: Schema.optionalKey(Schema.Number),
              ephemeral_1h_input_tokens: Schema.optionalKey(Schema.Number),
            }),
          ),
        }),
      ),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal('user'),
    session_id: Schema.String,
    uuid: Schema.optionalKey(Schema.String),
    parent_tool_use_id: parentToolUseId,
    tool_use_result: Schema.optionalKey(Schema.Json),
    message: Schema.Struct({ content: Schema.Union([Schema.String, Schema.Array(Schema.Json)]) }),
  }),
  Schema.Struct({
    type: Schema.Literal('result'),
    subtype: Schema.String,
    is_error: Schema.Boolean,
    /** Why the turn ended (claude 2.1.332): `completed`, or `aborted_tools` / `aborted_streaming` after an interrupt. */
    terminal_reason: Schema.optionalKey(Schema.String),
    result: Schema.optionalKey(Schema.String),
    session_id: Schema.String,
    total_cost_usd: Schema.optionalKey(Schema.Number),
    /** The process's time in model requests so far, its subagents' included and its tools' not (claude 2.1.332, recorded). */
    duration_api_ms: Schema.optionalKey(Schema.Number),
    modelUsage: Schema.optionalKey(Schema.Record(Schema.String, ClaudeModelUsage)),
    /** The same ledger since the previous result of this process (claude 2.1.332): a warm CLI answers many turns. */
    model_usage_since_last_result: Schema.optionalKey(Schema.Record(Schema.String, ClaudeModelUsage)),
    /** The model requests the turn made (claude 2.1.332): a cold process answers one turn, so this is that turn's. */
    num_turns: Schema.optionalKey(Schema.Number),
    usage: Schema.optionalKey(
      Schema.Struct({
        input_tokens: Schema.Number,
        output_tokens: Schema.Number,
        cache_read_input_tokens: Schema.optionalKey(Schema.Number),
        cache_creation_input_tokens: Schema.optionalKey(Schema.Number),
      }),
    ),
  }),
])
const decodeClaudeLine = Schema.decodeUnknownOption(ClaudeLine)
/**
 * The transport around a turn (claude 2.1.314 and 2.1.332, recorded): a message's queued/started/completed, a control
 * request's answer or withdrawal. The warm session and the permission prompt read them from the raw line; as events they
 * say nothing, and counting them as unhandled would hide a newer CLI's real drift among them.
 */
const decodeTransportLine = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literals(['command_lifecycle', 'control_request', 'control_response', 'control_cancel_request']) }),
)

const decodeClaudeTextBlock = Schema.decodeUnknownOption(claudeTextBlock)

/**
 * Claude Code frames a subagent's report on its `Agent` call for the model (2.1.314, real-nested-agent.ndjson): the tools
 * it used, a hand-back note, the report indented two spaces, then its agent id and usage at column zero. A person reads
 * the report alone; text without the frame is kept as it came.
 */
const handBackReport = (text: string): string => {
  const note = text.indexOf('[Subagent hand-back]')
  const follows = note < 0 ? -1 : text.indexOf('\n', text.indexOf('The report follows:', note))
  if (follows < 0) return text
  const lines = text.slice(follows + 1).split('\n')
  const end = lines.findIndex(line => line !== '' && !line.startsWith('  '))
  return (end < 0 ? lines : lines.slice(0, end))
    .map(line => line.slice(2))
    .join('\n')
    .trim()
}

const claudeToolOutput = (content: string | ReadonlyArray<Schema.Json> | undefined): Schema.Json => {
  if (content === undefined) return null
  if (typeof content === 'string') return { text: handBackReport(content) }
  return {
    content: content.map(block =>
      Option.match(decodeClaudeTextBlock(block), { onNone: () => block, onSome: text => ({ type: 'text', text: handBackReport(text.text) }) }),
    ),
  }
}

const percentOf = (fraction: number | undefined) =>
  fraction === undefined || !Number.isFinite(fraction) ? null : Math.min(100, Math.max(0, Math.round(fraction * 10_000) / 100))
const millisOf = (seconds: number | undefined) => (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0 ? null : Math.round(seconds * 1000))
const rateLimitStatus = (status: string): ExternalRateLimitWindow['status'] =>
  status === 'rejected' ? 'rejected' : status.startsWith('allowed_warning') ? 'warning' : 'allowed'

/** Every window the event names: the unified ones it lists, and the binding one with the event's own status. */
const claudeRateLimitWindows = (info: typeof ClaudeRateLimitInfo.Type) => {
  const binding = info.rateLimitType
  const overage = info.isUsingOverage === true ? { overage: true } : {}
  const windows: Array<ExternalRateLimitWindow> = Object.entries(info.unifiedWindows ?? {}).map(([id, window]) => ({
    id,
    usedPercent: percentOf(window.utilization),
    resetsAt: millisOf(window.resetsAt),
    status: id === binding ? rateLimitStatus(info.status) : 'allowed',
    ...(id === binding ? overage : {}),
  }))
  if (binding !== undefined && !windows.some(window => window.id === binding))
    windows.push({ id: binding, usedPercent: percentOf(info.utilization), resetsAt: millisOf(info.resetsAt), status: rateLimitStatus(info.status), ...overage })
  return windows
}

/** Claude Code's subagent tools: `Agent`, and `Task` on CLIs older than its rename. */
const claudeSubagentTools: ReadonlySet<string> = new Set(['Agent', 'Task'])

const ClaudeAgentInput = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  run_in_background: Schema.optionalKey(Schema.Boolean),
})
const decodeClaudeAgentInput = Schema.decodeUnknownOption(ClaudeAgentInput)

/**
 * The subagent an `Agent` call starts, posted with the call itself (top level or inside another subagent), so a reader
 * knows it from the runtime rather than from the tool's name. Its `task_started` follows and marks a background one.
 */
const claudeSubagentStart = (block: { readonly id: string; readonly name: string; readonly input: Schema.Json }): ReadonlyArray<ExternalEvent> => {
  if (!claudeSubagentTools.has(block.name)) return []
  const input = Option.getOrNull(decodeClaudeAgentInput(block.input))
  return [
    {
      _tag: 'Subagent',
      parent: block.id,
      activity: {
        _tag: 'Started',
        background: input?.run_in_background ?? false,
        name: input?.description ?? null,
        task: input?.prompt ?? null,
        model: input?.model ?? null,
      },
    },
  ]
}

/** The line's own id, when a session can be cut after it: an answer or a tool's result, never a call or a thought alone. */
const claudeReached = (uuid: string | undefined, events: ReadonlyArray<ExternalEvent>): ReadonlyArray<ExternalEvent> =>
  uuid !== undefined && events.some(event => event._tag === 'Text' || event._tag === 'ToolResult') ? [{ _tag: 'Reached', messageId: uuid }] : []

const claudeEvents = (line: string): Option.Option<ReadonlyArray<ExternalEvent>> => {
  const parsed = jsonOf(line)
  if (Option.isNone(parsed)) return Option.none()
  if (Option.isSome(decodeTransportLine(parsed.value))) return Option.some([])
  const decoded = decodeClaudeLine(parsed.value)
  if (Option.isNone(decoded)) return Option.none()
  const value = decoded.value
  if (value.type === 'rate_limit_event') {
    const windows = claudeRateLimitWindows(value.rate_limit_info)
    return Option.some(windows.length === 0 ? [] : [{ _tag: 'RateLimits', windows }])
  }
  if (value.type === 'system' && 'task_type' in value)
    return Option.some([
      {
        _tag: 'Subagent',
        parent: value.tool_use_id,
        activity:
          value.task_type === 'local_bash'
            ? { _tag: 'Backgrounded' }
            : {
                _tag: 'Started',
                background: value.is_backgrounded ?? false,
                name: null,
                task: null,
                model: null,
                ...('task_id' in value && value.task_id !== undefined ? { agentId: value.task_id } : {}),
              },
      },
    ])
  if (value.type === 'system' && 'tool_use_id' in value)
    return Option.some([
      {
        _tag: 'ToolResult',
        callId: value.tool_use_id,
        output: { status: value.status, summary: value.summary ?? null },
        isError: value.status !== 'completed',
      },
      // A warm session's next turn starts from this report when it arrives after the turn that launched the task.
      ...(value.subtype === 'task_notification' ? [{ _tag: 'Trigger' as const, source: 'task' as const, text: value.summary ?? value.status }] : []),
    ])
  if (value.type === 'system' && 'status' in value)
    return Option.some([
      { _tag: 'Session', sessionId: value.session_id },
      {
        _tag: 'Compacting',
        active: value.status === 'compacting',
        ...(value.compact_result === 'failed' ? { failed: true as const } : {}),
      },
    ])
  if (value.type === 'system') {
    const events: Array<ExternalEvent> = [{ _tag: 'Session', sessionId: value.session_id }]
    if (value.model !== undefined) events.push({ _tag: 'Model', model: value.model })
    return Option.some(events)
  }
  // Posting the notice as an answer would make the turn look like it spoke, and a refused account would never be retried.
  if (value.type === 'assistant' && value.message.model === '<synthetic>') return Option.some([])
  if (value.type === 'assistant') {
    // A subagent's work is not the agent's answer (what it found comes back on its `Agent` call): it is kept apart, under
    // that call, as its own transcript. Its thinking is left out, as the CLI prints it redacted.
    const parent = value.parent_tool_use_id ?? null
    const usage = value.message.usage
    // Every answer names the model it ran on, and the session line only the first: a CLI that moves its session in the
    // middle of a turn (`switchModelsOnFlag` on a flagged request) says so only here. A subagent's model is its own.
    const answeredOn = parent === null && value.message.model !== undefined ? [{ _tag: 'Model' as const, model: value.message.model }] : []
    const events: Array<ExternalEvent> =
      parent === null && usage !== undefined
        ? [
            {
              _tag: 'Context',
              tokens: Math.trunc(usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)),
              ...(value.message.id === undefined
                ? {}
                : {
                    call: {
                      id: value.message.id,
                      cached: Math.trunc(usage.cache_read_input_tokens ?? 0),
                      lifetimeMs: writesFiveMinutes(usage.cache_creation) ? 5 * 60_000 : 60 * 60_000,
                    },
                  }),
            },
          ]
        : []
    for (const raw of value.message.content) {
      const decodedBlock = decodeClaudeBlock(raw)
      if (Option.isNone(decodedBlock)) {
        events.push(unhandledBlock(raw))
        continue
      }
      const block = decodedBlock.value
      if (parent !== null) {
        if (block.type === 'text' && block.text.trim() !== '') events.push({ _tag: 'Subagent', parent, activity: { _tag: 'Text', text: block.text } })
        if (block.type === 'tool_use')
          events.push(
            { _tag: 'Subagent', parent, activity: { _tag: 'ToolCall', callId: block.id, tool: block.name, input: block.input } },
            ...claudeSubagentStart(block),
          )
        continue
      }
      if (block.type === 'text') events.push({ _tag: 'Text', text: block.text })
      if (block.type === 'thinking') events.push({ _tag: 'Reasoning', text: block.thinking })
      if (block.type === 'tool_use') events.push({ _tag: 'ToolCall', callId: block.id, tool: block.name, input: block.input }, ...claudeSubagentStart(block))
    }
    return Option.some([...answeredOn, ...events, ...claudeReached(value.uuid, events)])
  }
  if (value.type === 'user') {
    const sent = crossSessionText(value.message.content)
    if (sent !== undefined) return Option.some([{ _tag: 'Trigger', source: 'agent', text: sent }])
    if (typeof value.message.content === 'string') return Option.some([])
    const parent = value.parent_tool_use_id ?? null
    // A background subagent's launch answers its `Agent` call with metadata the CLI asks never to quote; the call's real
    // answer is the `task_notification` that follows.
    const launched = value.tool_use_result !== undefined && Option.isSome(decodeAsyncLaunch(value.tool_use_result))
    const events: Array<ExternalEvent> = []
    for (const raw of value.message.content) {
      const decodedBlock = decodeClaudeBlock(raw)
      if (Option.isNone(decodedBlock)) {
        events.push(unhandledBlock(raw))
        continue
      }
      const block = decodedBlock.value
      if (block.type !== 'tool_result' || launched) continue
      const output = claudeToolOutput(block.content)
      const stopped = typeof block.content === 'string' && block.content.includes('stopped while running')
      const result: Extract<ExternalEvent, { readonly _tag: 'ToolResult' }> = {
        _tag: 'ToolResult',
        callId: block.tool_use_id,
        // The CLI's own text is an instruction to its model, and holds nothing of what the command had printed.
        output: stopped ? { text: 'Stopped. Claude did not keep what this command had printed.', status: 'interrupted' } : output,
        isError: block.is_error ?? false,
      }
      events.push(parent === null ? result : { _tag: 'Subagent', parent, activity: result })
    }
    return Option.some([...events, ...claudeReached(value.uuid, events)])
  }
  // `result`: `is_error` carries the CLI's own failure text. The result text itself duplicates the assistant messages,
  // which are already in the thread, so it is not posted again.
  const events: Array<ExternalEvent> = []
  const cost = value.total_cost_usd ?? 0
  const costMicros = Number.isFinite(cost) ? Math.max(0, Math.round(cost * 1_000_000)) : 0
  const changed = value.model_usage_since_last_result
  const sinceLast = Object.values(changed ?? {})
  const ledger = Object.values(value.modelUsage ?? {})
  // Only a process that answered this one turn: a warm CLI's count may span every turn it answered.
  const modelCalls = value.num_turns !== undefined && Number.isInteger(value.num_turns) && value.num_turns > 1 ? { modelCalls: value.num_turns } : {}
  const apiMs = value.duration_api_ms
  // The time is the process's, so only the process's own token total can tell which part of it is this result's.
  const time =
    apiMs !== undefined && Number.isFinite(apiMs) && apiMs >= 0 && ledger.length > 0
      ? { time: { _tag: 'Total' as const, ms: Math.trunc(apiMs), outputTokens: ledger.reduce((sum, entry) => sum + Math.trunc(entry.outputTokens), 0) } }
      : {}
  // A result's `usage` is its own segment only, and a turn with a background subagent prints two of them, while
  // `modelUsage` and `total_cost_usd` are the process's running totals, the subagent's work included (t3code reads the
  // same ledger): the turn records that total once.
  // A CLI that names what changed since its previous result is read by that: the running totals of a warm CLI span every
  // turn it answered, and the deltas of one turn's results add up to the same total as its process ledger. An empty one
  // means nothing was spent: a resumed session opens with such a result (claude 2.1.354), its restored totals beside it.
  if (sinceLast.length > 0) {
    const cached = sinceLast.reduce((sum, entry) => sum + Math.trunc(entry.cacheReadInputTokens ?? 0), 0)
    const cacheWrite = sinceLast.reduce((sum, entry) => sum + Math.trunc(entry.cacheCreationInputTokens ?? 0), 0)
    const spent = sinceLast.reduce((sum, entry) => sum + (entry.costUSD ?? 0), 0)
    events.push({
      _tag: 'Usage',
      provider: claudeCodeProtocolId,
      model: mainModelOf(changed),
      inputTokens: sinceLast.reduce((sum, entry) => sum + Math.trunc(entry.inputTokens), cached + cacheWrite),
      outputTokens: sinceLast.reduce((sum, entry) => sum + Math.trunc(entry.outputTokens), 0),
      cachedTokens: cached,
      ...(cacheWrite === 0 ? {} : { cacheWriteTokens: cacheWrite }),
      costMicros: Number.isFinite(spent) ? Math.max(0, Math.round(spent * 1_000_000)) : 0,
      ...time,
    })
  } else if (changed === undefined && ledger.length > 0) {
    const cached = ledger.reduce((sum, entry) => sum + Math.trunc(entry.cacheReadInputTokens ?? 0), 0)
    const cacheWrite = ledger.reduce((sum, entry) => sum + Math.trunc(entry.cacheCreationInputTokens ?? 0), 0)
    events.push({
      _tag: 'Usage',
      provider: claudeCodeProtocolId,
      model: mainModelOf(value.modelUsage),
      inputTokens: ledger.reduce((sum, entry) => sum + Math.trunc(entry.inputTokens), cached + cacheWrite),
      outputTokens: ledger.reduce((sum, entry) => sum + Math.trunc(entry.outputTokens), 0),
      cachedTokens: cached,
      ...(cacheWrite === 0 ? {} : { cacheWriteTokens: cacheWrite }),
      costMicros,
      ledger: 'process',
      ...modelCalls,
      ...time,
    })
  } else if (changed === undefined && value.usage !== undefined) {
    const cached = Math.trunc(value.usage.cache_read_input_tokens ?? 0)
    const cacheWrite = Math.trunc(value.usage.cache_creation_input_tokens ?? 0)
    // Claude Code reports `input_tokens` as the uncached part of the prompt, its cache reads and writes beside it.
    // Every usage row counts the whole prompt in `inputTokens` (the models providers do the same), so that a cache hit
    // rate is hits over the prompt and a cost per million tokens divides the right number.
    const input = Math.trunc(value.usage.input_tokens) + cached + cacheWrite
    events.push({
      _tag: 'Usage',
      provider: claudeCodeProtocolId,
      model: null,
      inputTokens: input,
      outputTokens: Math.trunc(value.usage.output_tokens),
      cachedTokens: cached,
      ...(cacheWrite === 0 ? {} : { cacheWriteTokens: cacheWrite }),
      costMicros,
      ...modelCalls,
    })
  }
  // A turn interrupted on request (a `now` steer, an interrupt control request) ends `aborted_tools` / `aborted_streaming`
  // (claude 2.1.332, recorded): what was asked for, not a failure of the turn that goes on with the next message.
  const interrupted = value.terminal_reason?.startsWith('aborted') === true
  if (value.is_error && !interrupted) events.push({ _tag: 'Failure', message: short(value.result ?? 'the Claude Code result reported an error', 2_000) })
  return Option.some(events)
}

/**
 * The model id a runtime's CLI takes, from the id `agent.run` was asked for: a picker names a model by its runtime
 * (`claude-code/claude-opus-4-1`), and only that runtime's own namespace is removed. OpenCode's CLI takes a
 * `provider/model` pair whole, `#variant` included, so nothing is removed there; a runtime whose CLI takes one of its
 * provider's own ids refuses another provider's model (`None`) instead of running a different one than the one asked for.
 */
export const cliModel = (agent: string, model: string): Option.Option<string> => {
  if (agent === opencodeAgentId) return Option.some(model)
  if (!RoutePick.runtimeTakes(agent, model)) return Option.none()
  const own = `${agent}/`
  return Option.some(model.startsWith(own) ? model.slice(own.length) : model)
}

/**
 * Whether a runtime's CLI really takes `model`: `cliModel` accepts it and, on OpenCode (which takes any `provider/model`
 * pair), its namespace is not another built-in CLI's id.
 */
export const cliTakesModel = (agent: string, model: string): boolean =>
  Option.isSome(cliModel(agent, model)) && (agent !== opencodeAgentId || !RoutePick.ownsModelNamespace(model.split('/', 1)[0] ?? ''))

/**
 * Claude Code's `--mcp-config` (a JSON string is accepted beside a file) and its allow rule for that server's tools: a
 * headless turn cannot ask, and the kernel's own guards decide what an MCP caller may change.
 */
const claudeGatewayArgs = (gateway: McpGatewayServer | null | undefined) =>
  gateway == null
    ? []
    : [
        '--mcp-config',
        JSON.stringify({
          mcpServers: {
            [gateway.name]:
              gateway.http === undefined
                ? { type: 'stdio', command: gateway.command, args: gateway.args, env: gateway.env }
                : { type: 'http', url: gateway.http.url, headersHelper: gateway.http.headersHelper },
          },
        }),
        '--allowedTools',
        `mcp__${gateway.name}`,
      ]

/**
 * Claude Code's hooks around its Bash tool, for this run only (`--settings` merges them over the account's own settings,
 * which stay untouched): the claim before the command, the release after it ends or fails. `onFailure: block` refuses
 * the command when the hook itself cannot run, so a broken guard never lets a command past silently.
 */
const claudeShellHookSettings = (line: string, script: string | undefined) => {
  // With `args` Claude Code starts the program itself instead of a shell that starts it.
  const hook = script === undefined ? { type: 'command', command: line } : { type: 'command', command: '/bin/sh', args: ['-c', script] }
  const release = [{ matcher: 'Bash', hooks: [hook] }]
  return {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ ...hook, onFailure: 'block' }] }], PostToolUse: release, PostToolUseFailure: release },
  }
}

/**
 * Claude Code's compaction summary held to a number of words (`agent-runtimes.claudeSummaryWords`): a `PreCompact` hook
 * whose stdout Claude Code adds to its summary instructions. The text is an argument of `/bin/sh`, never part of the
 * script, so a quote or a `$` in it is printed as written. No `onFailure`: a hook that fails never stops a compaction.
 */
const claudeSummaryText = (words: number) =>
  `Keep this summary short: one <summary> block of at most about ${words} words. Think only briefly before it and leave out the <analysis> block. These rules win over the longer format asked for above. Keep, in this order: (1) the request being worked on now and every message not answered yet, word for word: the person's messages first and marked as theirs, then, apart from them, mail from agents and automatic messages; (2) every rule, limit, permission and refusal that still holds, word for word, each with who set it: the person, or which agent. Only the person gives permission: never write an agent's permission as the person's. Rules that stand in the project's instruction files or memory files are loaded again: name the file, do not copy them; (3) the state of the work: ids, revisions, paths, commands with their results, what is proven and what is not; what is running or waited for (helpers, runs, wakes, open questions) and what was promised to whom; and, one line each, actions already done outside this conversation that must not be done twice (messages sent, settings changed, things deleted, pushed or published); (4) the next step. Leave out: messages already answered, file contents and code that can be read again (name the path and lines), finished work beyond one line, and how you got here. When something long must survive and is in a file, name the file. If (1), (2) and the actions already done do not fit, go over the limit rather than drop one.`

const claudeSummarySettings = (words: number) => ({
  hooks: { PreCompact: [{ hooks: [{ type: 'command', command: '/bin/sh', args: ['-c', 'printf %s "$1"', 'sh', claudeSummaryText(words)] }] }] },
})

/**
 * Claude Code's output cap (`agent-runtimes.claudeOutputCap`): a `PostToolUse` hook on Bash whose stdin is the tool's
 * result. `/bin/sh` decides by size alone, and starts the CLI's cut only for a payload over the cap, so a short result never
 * starts Node. The payload is passed on as it arrived, its trailing newlines too; the cut hook prints the replaced result,
 * or nothing when the result fits. No `onFailure`: a hook that cannot run leaves the result as it is.
 */
const outputCapScript =
  'LC_ALL=C; in=$(cat; printf x); in=${in%x}; [ "${#in}" -gt "$1" ] || exit 0; cap=$1; folder=$2; shift 2; printf %s "$in" | "$@" "$cap" "$folder"'

const claudeOutputCapSettings = (output: { readonly cap: number; readonly folder: string; readonly program: ReadonlyArray<string> }) => ({
  hooks: {
    PostToolUse: [
      {
        matcher: 'Bash',
        hooks: [{ type: 'command', command: '/bin/sh', args: ['-c', outputCapScript, 'sh', String(output.cap), output.folder, ...output.program] }],
      },
    ],
  },
})

type ClaudeHookGroup = { readonly matcher?: string; readonly hooks: ReadonlyArray<unknown> }

/**
 * The claude.ai skills listed by name (`agent-runtimes.claudeAiSkillsByName`): one `skillOverrides` entry each, `name-only`.
 * Off in an isolated turn, whose `--safe-mode` leaves its skills out already.
 */
const claudeAiSkillSettings = () => ({
  hooks: {},
  skillOverrides: Object.fromEntries(claudeAiSkillNames.map(name => [name, 'name-only'] as const)),
})

interface ClaudeHookSettings {
  readonly disableAllHooks?: boolean
  readonly env?: Readonly<Record<string, string>>
  readonly skillOverrides?: Readonly<Record<string, string>>
  readonly hooks: {
    readonly PreToolUse?: ReadonlyArray<ClaudeHookGroup>
    readonly PostToolUse?: ReadonlyArray<ClaudeHookGroup>
    readonly PostToolUseFailure?: ReadonlyArray<ClaudeHookGroup>
    readonly WorktreeCreate?: ReadonlyArray<ClaudeHookGroup>
    readonly PreCompact?: ReadonlyArray<ClaudeHookGroup>
  }
}

const claudeHookEvents = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'WorktreeCreate', 'PreCompact'] as const

/** One `--settings` from the shell guard's hooks, the reading hold's and the tool list's: every hook of every part. */
const mergeClaudeSettings = (...parts: ReadonlyArray<ClaudeHookSettings | undefined>) => {
  const kept = parts.filter((part): part is ClaudeHookSettings => part !== undefined)
  if (kept.length === 0) return undefined
  const hooks: Record<string, ReadonlyArray<ClaudeHookGroup>> = {}
  for (const event of claudeHookEvents) {
    const groups = kept.flatMap(part => part.hooks[event] ?? [])
    if (groups.length > 0) hooks[event] = groups
  }
  const env = Object.assign({}, ...kept.map(part => part.env ?? {}))
  const skillOverrides = Object.assign({}, ...kept.map(part => part.skillOverrides ?? {}))

  return {
    ...(kept.some(part => part.disableAllHooks === false) ? { disableAllHooks: false } : {}),
    hooks,
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(Object.keys(skillOverrides).length === 0 ? {} : { skillOverrides }),
  }
}

/** The one `--settings` a turn passes (the CLI reads the last only): the shell guard's hooks, what holds a thread to reading, and what holds it to its preset's tool list. */
const claudeSettingsArgs = (input: ExternalProtocolArgs) => {
  const gateway = input.mcpGateway
  const guard = gateway?.shellHook === undefined ? undefined : claudeShellHookSettings(gateway.shellHook, gateway.shellHookScript)
  const hold = input.onlyReads == null ? undefined : claudeReadingSettings(input.onlyReads, gateway?.name)
  const list = input.toolList == null || input.isolation === 'no-tools' ? undefined : claudeToolListSettings(input.toolList, gateway?.name)
  // 0 is off: the summary is then left to Claude Code, as when the setting is unset.
  const summary = input.summaryWords === undefined || input.summaryWords === 0 ? undefined : claudeSummarySettings(input.summaryWords)
  const output =
    input.outputCap === undefined || input.isolation != null || gateway?.outputCapProgram === undefined
      ? undefined
      : claudeOutputCapSettings({ ...input.outputCap, program: gateway.outputCapProgram })
  const skills = input.skillNamesOnly === true && input.isolation == null ? claudeAiSkillSettings() : undefined
  const settings = mergeClaudeSettings(hold, list, guard, summary, output, skills)

  return settings === undefined ? [] : ['--settings', JSON.stringify(settings)]
}

/**
 * Claude Code's own permission mode: `bypassPermissions` on a full-access thread; when the person answers its asks
 * (`asks`), the mode that asks (`default`, or `acceptEdits` when file edits run unasked); else `dontAsk`, which runs the
 * read tools and refuses every call that would prompt. Without a mode the CLI refused every write even on a full-access
 * thread (daily-drive 2026-12-06 B1).
 */
const askingModes = { all: 'default', commands: 'acceptEdits' } as const
const claudePermissionMode = (fullAccess: boolean, asks: 'all' | 'commands' | null | undefined) =>
  fullAccess ? 'bypassPermissions' : asks == null ? 'dontAsk' : askingModes[asks]

/**
 * The folders a person added to NOTREcode, as Claude Code's own read scope: its tools start confined to the thread's working
 * directory, so a sibling project the person added was refused even for a read (`claude --help`: "Additional directories
 * to allow tool use"). One flag, because `--add-dir` takes the whole list after it (`<directories...>`). Only in a mode
 * where an edit still asks (`default`) or is refused (`dontAsk`): with `acceptEdits`, `bypassPermissions` or an auto-edit
 * thread the added folders would also be written unasked.
 */
const claudeDirectories = (input: ExternalProtocolArgs) => {
  const own = input.directories === undefined || input.fullAccess || input.asks === 'commands' || input.editsAllowed === true ? [] : input.directories
  // The full texts of cut results are read from their folder, which exists before the CLI starts; one list, so one flag.
  const folders = input.outputCap === undefined || input.isolation != null ? [] : [input.outputCap.folder]
  const all = [...own, ...folders]
  return all.length === 0 ? [] : ['--add-dir', ...all]
}

/** Isolation decides what the turn may do, whatever mode the caller asked for: no full access, nobody to ask. */
const heldByIsolation = (input: ExternalProtocolArgs): ExternalProtocolArgs =>
  input.isolation == null ? input : { ...input, fullAccess: false, editsAllowed: input.isolation === 'workspace', asks: null, readInput: false }

/** `--tools` for a turn held to its preset's tool list, and `''` for an isolated turn without tools: the CLI sees one. */
const claudeToolListArgs = (input: ExternalProtocolArgs) =>
  input.isolation === 'no-tools' ? ['--tools', ''] : input.toolList == null ? [] : ['--tools', claudeToolListNames(input.toolList.policy).join(',')]

/**
 * Claude Code isolated: `--safe-mode` leaves out CLAUDE.md, skills, plugins, hooks and MCP servers and keeps the login.
 * A judge gets no tool at all (its `--tools ''` comes from `claudeToolListArgs`). A contestant edits its own directory,
 * and its shell runs in the CLI's sandbox, which refuses a write anywhere else and refuses to start where the machine has
 * no sandbox (measured 2026-12-23).
 */
const claudeIsolatedArgs = (isolation: ExternalProtocolArgs['isolation']) => {
  if (isolation == null) return []
  if (isolation === 'no-tools') return ['--safe-mode']
  const sandbox = { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, failIfUnavailable: true }
  return ['--safe-mode', '--settings', JSON.stringify({ sandbox })]
}

const claudeArgs = (asked: ExternalProtocolArgs) => claudeArgsOf(heldByIsolation(asked))

const claudeArgsOf = (input: ExternalProtocolArgs) => [
  '-p',
  '--output-format',
  'stream-json',
  '--input-format',
  'stream-json',
  '--verbose',
  // A subagent's own subagents (depth 2 and deeper) stream only with this flag, keyed by the inner `Agent` call.
  '--forward-subagent-text',
  '--permission-mode',
  input.isolation === 'workspace' ? 'acceptEdits' : claudePermissionMode(input.fullAccess, input.asks),
  ...claudeIsolatedArgs(input.isolation),
  ...claudeToolListArgs(input),
  ...(input.asks != null || input.readInput === true ? ['--permission-prompt-tool', 'stdio'] : []),
  ...claudeDirectories(input),
  ...claudeGatewayArgs(input.mcpGateway),
  ...claudeSettingsArgs(input),
  ...(input.effort == null ? [] : ['--effort', input.effort]),
  // The brief of the role the turn carries and the documents plugins contribute, after Claude Code's own system prompt.
  ...(input.instructions == null || input.instructions === '' ? [] : ['--append-system-prompt', input.instructions]),
  ...(input.model == null ? [] : ['--model', input.model]),
  ...(input.sessionId === null ? [] : ['--resume', input.sessionId]),
  ...(input.sessionId === null || input.forkAt === undefined ? [] : ['--fork-session', '--resume-session-at', input.forkAt]),
]

/**
 * The most pictures a stream-json message carries inline. The CLI adds a text block beside each image, and the API looks
 * back at most 20 content blocks from a cache breakpoint: 22 inline images (45 blocks) missed the cached prefix and
 * rewrote ~105k tokens (prompt-cache study 2026-12-18). Past this, the message names the files for the Read tool.
 */
const claudeInlineImageLimit = 9

/**
 * The stream-json user message: the prompt, then each picture as an image block (base64), as the Messages API takes it,
 * or the pictures' paths when there are more than `claudeInlineImageLimit`.
 * `uuid` names it, so a warm CLI's result says which message it answered (`user_message_uuids`).
 */
const claudeStdin = (prompt: string, images: ReadonlyArray<ExternalImage> = [], uuid?: string) => {
  const inline = images.length <= claudeInlineImageLimit
  const named = inline
    ? prompt
    : [`${prompt}\n\nThe ${images.length} attached images are files here; read each with the Read tool:`, ...images.map(image => `- ${image.path}`)].join('\n')
  const message = {
    role: 'user',
    content: [
      { type: 'text', text: named },
      ...(inline ? images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.base64 } })) : []),
    ],
  }
  const line = uuid === undefined ? { type: 'user', message } : { type: 'user', message, uuid, session_id: '', parent_tool_use_id: null }
  return `${JSON.stringify(line)}\n`
}

/** A permission ask Claude Code writes with `--permission-prompt-tool stdio` (recorded, claude 2.1.314). */
const ClaudePermissionAsk = Schema.Struct({
  type: Schema.Literal('control_request'),
  request_id: Schema.String,
  request: Schema.Struct({
    subtype: Schema.Literal('can_use_tool'),
    tool_name: Schema.String,
    input: Schema.Json,
    tool_use_id: Schema.optionalKey(Schema.String),
  }),
})
const decodeClaudePermissionAsk = Schema.decodeUnknownOption(ClaudePermissionAsk)

/** A form or a link an MCP server asks a person about, as Claude Code passes it on (recorded, claude 2.1.354). */
const ClaudeElicitation = Schema.Struct({
  mcp_server_name: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(Schema.String),
  requested_schema: Schema.optionalKey(McpFormSchema),
})
const decodeClaudeElicitation = Schema.decodeUnknownOption(ClaudeElicitation)
const decodeClaudeElicitationAsk = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal('control_request'),
    request_id: Schema.String,
    request: Schema.StructWithRest(Schema.Struct({ subtype: Schema.Literal('elicitation') }), [Schema.Record(Schema.String, Schema.Json)]),
  }),
)
/** The form an elicitation carries; one that opens a link has none, and neither has one this protocol cannot read. */
const claudeFormOf = (input: Schema.Json) =>
  Option.map(
    Option.filter(decodeClaudeElicitation(input), request => request.mode !== 'url'),
    request => ({ server: request.mcp_server_name ?? 'an MCP server', message: request.message, schema: request.requested_schema }),
  )
/** Without `content` on a decline: Codex wants it null, Claude Code 2.1.354 passes a decline with null on as `cancel`. */
const claudeElicitationAnswer = (asked: ExternalPermissionAsk, { action, content }: ReturnType<typeof McpForm.answer>) =>
  `${JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', request_id: asked.id, response: content === null ? { action } : { action, content } },
  })}\n`

const ClaudeQuestionOption = Schema.Struct({
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
  preview: Schema.optionalKey(Schema.String),
})
const ClaudeQuestion = Schema.Struct({
  question: Schema.String,
  header: Schema.optionalKey(Schema.String),
  options: Schema.optionalKey(Schema.Array(ClaudeQuestionOption)),
  multiSelect: Schema.optionalKey(Schema.Boolean),
})
const ClaudeQuestionAsk = Schema.Struct({ questions: Schema.Array(ClaudeQuestion) })
const ClaudeQuestionRecord = Schema.Struct({ type: Schema.Literal('record'), value: ClaudeQuestionAsk })
const decodeClaudeQuestionAsk = Schema.decodeUnknownOption(ClaudeQuestionAsk)
const decodeClaudeQuestionRecord = Schema.decodeUnknownOption(ClaudeQuestionRecord)
const claudeQuestionsOf = (input: Schema.Json) => {
  const direct = decodeClaudeQuestionAsk(input)
  if (Option.isSome(direct)) return Option.some(direct.value.questions)
  return Option.map(decodeClaudeQuestionRecord(input), record => record.value.questions)
}

/** The lines that move a turn's end: a result, and the background subagents still running when it came. */
const ClaudeTurnLine = Schema.Struct({ type: Schema.String, subtype: Schema.optionalKey(Schema.String) })
const decodeClaudeTurnLine = Schema.decodeUnknownOption(ClaudeTurnLine)

/**
 * Asks over stdin (the Agent SDK's `canUseTool` and `onElicitation`): each `can_use_tool` request is answered with `allow` and the input it
 * asked about, or `deny` and the reason it carries. The turn ends at a result with no background subagent left: one still
 * running makes the CLI print another result once it is done.
 */
const claudePermissionPrompt: ExternalPermissionPrompt = {
  request: line => {
    const json = jsonOf(line)
    const permission = Option.map(Option.flatMap(json, decodeClaudePermissionAsk), (asked): ExternalPermissionAsk => ({
      id: asked.request_id,
      callId: asked.request.tool_use_id ?? asked.request_id,
      tool: asked.request.tool_name,
      input: asked.request.input,
    }))

    return Option.orElse(permission, () =>
      Option.map(Option.flatMap(json, decodeClaudeElicitationAsk), asked => ({
        id: asked.request_id,
        callId: asked.request_id,
        tool: 'elicitation',
        input: asked.request,
        form: true as const,
      })),
    )
  },
  // A form is never allowed: only the person's own words fill it (`answerQuestion`), so every other answer declines it.
  answer: (asked, answer) =>
    asked.form === true
      ? claudeElicitationAnswer(asked, McpForm.declined)
      : `${JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: asked.id,
            response: answer.behavior === 'allow' ? { behavior: 'allow', updatedInput: asked.input } : { behavior: 'deny', message: answer.message },
          },
        })}\n`,
  waitingCall: asked => (asked.form === true ? Option.getOrUndefined(Option.map(claudeFormOf(asked.input), McpForm.waitingCall)) : undefined),
  // Claude Code's AskUserQuestion rides the same permission channel: its questions become one notrecode form, and the
  // allow reply carries the answers map the CLI hands back to the model (keyed by question text, comma-joined).
  question: asked =>
    asked.form === true
      ? Option.map(Option.flatMap(claudeFormOf(asked.input), McpForm.question), question => ({ questions: [question] }))
      : asked.tool !== 'AskUserQuestion'
        ? Option.none()
        : Option.map(claudeQuestionsOf(asked.input), questions => ({
            questions: questions.flatMap(question =>
              question.question.trim() === ''
                ? []
                : [
                    {
                      question: question.question,
                      ...(question.header === undefined || question.header === '' ? {} : { header: question.header }),
                      options: (question.options ?? []).flatMap(option =>
                        option.label === ''
                          ? []
                          : [
                              {
                                label: option.label,
                                ...(option.description === undefined || option.description === '' ? {} : { description: option.description }),
                                ...(option.preview === undefined ? {} : { preview: option.preview }),
                              },
                            ],
                      ),
                      multiSelect: question.multiSelect === true,
                      allowCustom: true,
                    },
                  ],
            ),
          })),
  answerQuestion: (asked, answers) => {
    if (asked.form === true)
      return claudeElicitationAnswer(
        asked,
        Option.match(claudeFormOf(asked.input), { onNone: () => McpForm.declined, onSome: form => McpForm.answer(form, answers[0]) }),
      )
    const questions = Option.getOrElse(claudeQuestionsOf(asked.input), () => [])
    const answersByQuestion: Record<string, string> = {}
    // Blank questions are dropped when asked, so their answers are dropped with them in the same order.
    let answerIndex = 0
    for (const question of questions) {
      if (question.question.trim() === '') continue
      const answer = answers[answerIndex]
      answerIndex += 1
      answersByQuestion[question.question] = answer === undefined ? '' : [...cliAnswerWords(answer)].join(', ')
    }
    const decodedInput = decodeJsonRecord(asked.input)
    const base: { [key: string]: Schema.Json } = Option.isSome(decodedInput) ? { ...decodedInput.value } : {}
    const rawQuestions = base['questions'] ?? questions
    return `${JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: asked.id,
        response: {
          behavior: 'allow',
          updatedInput: { ...base, questions: rawQuestions, answers: answersByQuestion },
          ...(asked.callId === asked.id ? {} : { toolUseID: asked.callId }),
        },
      },
    })}\n`
  },
  turnEnds: () => {
    let running = 0
    return line => {
      const decoded = Option.flatMap(jsonOf(line), decodeClaudeTurnLine)
      if (Option.isNone(decoded)) return false
      if (decoded.value.type === 'system' && decoded.value.subtype === 'task_started') running += 1
      if (decoded.value.type === 'system' && decoded.value.subtype === 'task_notification') running = Math.max(0, running - 1)
      return decoded.value.type === 'result' && running === 0
    }
  },
}

/** `claude -p --output-format stream-json --input-format stream-json --verbose [--model <id>] [--resume <s>]`, prompt on stdin. */
export const claudeCodeProtocol: ExternalProtocol = {
  id: claudeCodeProtocolId,
  binary: 'claude',
  // The versions of the recorded sessions in test/fixtures/claude-live (claude-live-captures.test.ts keeps them equal).
  testedVersions: ['2.1.314', '2.1.332', '2.1.346', '2.1.354'],
  defaultModel: 'claude-code',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  args: claudeArgs,
  forksSession: true,
  holdsToReading: 'shell-program',
  holdsToToolList: true,
  appendsInstructions: true,
  stdin: claudeStdin,
  images: true,
  parseLine: claudeEvents,
  permissionPrompt: claudePermissionPrompt,
  // A result is the line that reports a turn's answer, whether or not a background subagent of the same CLI still runs.
  resultLine: line => Option.exists(Option.flatMap(jsonOf(line), decodeClaudeTurnLine), decoded => decoded.type === 'result'),
  // Claude Code's tool names and inputs (claude 2.1.314).
  toolViews: [
    { tool: 'Read', label: 'Read', summary: ['{input.file_path}'], activity: cliActivity.read },
    { tool: 'Write', label: 'Write', summary: ['{input.file_path}'], activity: cliActivity.wrote },
    { tool: 'Edit', label: 'Edit', summary: ['{input.file_path}'], activity: cliActivity.edited },
    { tool: 'MultiEdit', label: 'Edit', summary: ['{input.file_path}'], activity: cliActivity.edited },
    { tool: 'NotebookEdit', label: 'Edit', summary: ['{input.notebook_path}'], activity: cliActivity.edited },
    { tool: 'Bash', label: 'Run', summary: ['{input.command}'], activity: cliActivity.ran },
    { tool: 'Glob', label: 'Glob', summary: ['{input.pattern} in {input.path}', '{input.pattern}'], activity: cliActivity.searched },
    { tool: 'Grep', label: 'Grep', summary: ['{input.pattern} in {input.path}', '{input.pattern}'], activity: cliActivity.searched },
    { tool: 'WebFetch', label: 'Fetch', summary: ['{input.url}'] },
    { tool: 'WebSearch', label: 'Search the web', summary: ['{input.query}'], activity: cliActivity.searched },
    // dshfiles' subagent rows: a launch reads as its task, the delegation plugin's meta says its model and how it ended.
    { tool: 'Agent', label: 'Subagent', icon: 'bot', summary: ['{input.description}'], title: 'summary', outcome: 'meta', activity: cliActivity.coordinated },
    { tool: 'Task', label: 'Subagent', icon: 'bot', summary: ['{input.description}'], title: 'summary', outcome: 'meta', activity: cliActivity.coordinated },
    { tool: 'SendMessage', label: 'Send message', icon: 'users', outcome: 'meta', activity: cliActivity.coordinated },
    { tool: 'TodoWrite', label: 'Plan' },
  ],
  // A headless claude whose stdin closed stops its background agents and commands 10 min after its last result and exits
  // 0 (claude 2.1.332: "Background tasks still running 10m after the last turn … stopping them", recorded in
  // test/fixtures/claude-live/background-agent-stdin-closed-long.ndjson; the owner's subagents died this way). The turn
  // waits for them instead, as `turnEnds` does, up to 4 h (t3code's background pin): an agent.interrupt still stops it.
  environment: { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(claudeBackgroundPinDefaultMs) },
  // `--setting-sources project,local` still reads `~/.claude/CLAUDE.md` (claude 2.1.314, measured): this switch drops every
  // CLAUDE.md, the project's included, and keeps the OAuth login that `--bare` would refuse.
  withoutGlobalInstructions: () => ({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' }),
  isolated: () => ({}),
}

/** Claude Code's own subagent tools (`Agent`, and `Task` on older CLIs): each runs inside Claude Code with a 5-minute prompt cache. */
const claudeSubagentToolNames = ['Agent', 'Task'] as const

/** Claude Code's tools that cannot work in a headless notrecode turn, where the CLI ends with the turn. */
const claudeUnusedTools = ['ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList', 'ReportFindings'] as const

/**
 * How long a foreground command of Claude Code holds its turn before the CLI moves it to the background. The turn goes on
 * with the task's id and the output so far, and the command's end wakes the thread. A person's message moves
 * the command sooner (`ClaudeSessions.makeWay`); each move costs one more model call, so commands of a few seconds stay in the foreground.
 */
const claudeDefaultDetachAfterMs = 30_000

/** The shortest wait `CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS` takes. */
const claudeShortestDetachMs = 2_000

interface ClaudeCliPolicyOptions {
  readonly claudeDetachAfterMs?: number
  readonly claudeBuiltinSubagents?: boolean
  readonly claudePruneTools?: boolean
  readonly claudeNonessentialTraffic?: boolean
  readonly claudeCompactWindow?: number | 'auto'
  readonly claudeBackgroundPinMs?: number
}

/**
 * The window Claude Code compacts against when the runtime names none. The CLI's own (`auto`) is 400k on Opus and
 * compacts at ~367k, so every call of a long thread re-reads 200–370k cached tokens; at 200k it compacts at ~167k, and
 * the claude-code threads of 2026-12-14..17 would have sent 54% fewer prompt tokens (838M → 387M).
 */
const claudeDefaultCompactWindow = 200_000

/** What Claude Code keeps free below its compaction window (`/context`'s "Autocompact buffer", 2.1.346): it compacts past the rest. */
const claudeAutoCompactBuffer = 33_000

/** What the Claude CLI reads to move a long command out of the turn; empty when it is not to. */
interface ClaudeDetachEnvironment {
  readonly CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS?: string
  readonly BASH_DEFAULT_TIMEOUT_MS?: string
}

/**
 * Claude Code's token diet, applied to the runtime's resolved protocol: built-in Agent/Task subagents off by default (their
 * 5-minute cache rewrites a 300–500k-token prompt after an idle gap; delegation goes through notrecode's agent.delegate),
 * the CLI tools that cannot work in a headless turn removed (~1,900 prompt tokens per request), and the CLI's own
 * nonessential network traffic off, and its auto-compaction window held at 200k. Each has an opt-out on the runtime
 * options; any other protocol is returned as is.
 */
export class ClaudeCliPolicy {
  static apply(protocol: ExternalProtocol, options: ClaudeCliPolicyOptions): ExternalProtocol {
    if (protocol.id !== claudeCodeProtocolId) return protocol
    const disallowed = [
      ...(options.claudeBuiltinSubagents === true ? [] : claudeSubagentToolNames),
      ...(options.claudePruneTools === false ? [] : claudeUnusedTools),
    ]
    const compactWindow = options.claudeCompactWindow ?? claudeDefaultCompactWindow
    const slim: ExternalProtocol = {
      ...protocol,
      args: input => [...protocol.args(input), ...(disallowed.length === 0 ? [] : ['--disallowedTools', disallowed.join(',')])],
      environment: {
        ...protocol.environment,
        ...(options.claudeNonessentialTraffic === true ? {} : { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }),
        ...ClaudeCliPolicy.detaching(options),
      },
    }
    return ClaudeCliPolicy.compactingAt(slim, compactWindow)
  }

  /**
   * The environment that moves a long foreground command to the background. An unattended claude stops a background
   * command after 30 min, and only a longer default timeout raises that, so an hour-long merge would be killed once moved:
   * the default follows the session's own limit. The CLI moves only the main conversation's commands, so with its own
   * subagents on that default would let one of theirs hold for hours, and it stays the CLI's.
   */
  static detaching(options: ClaudeCliPolicyOptions): ClaudeDetachEnvironment {
    const after = options.claudeDetachAfterMs ?? claudeDefaultDetachAfterMs
    if (after === 0) return {}
    return {
      CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS: String(Math.max(after, claudeShortestDetachMs)),
      ...(options.claudeBuiltinSubagents === true ? {} : { BASH_DEFAULT_TIMEOUT_MS: String(options.claudeBackgroundPinMs ?? claudeBackgroundPinDefaultMs) }),
    }
  }

  /** Apply a smaller supported budget without raising an existing CLI or session limit. */
  static capped(protocol: ExternalProtocol, cap: number | undefined): ExternalProtocol {
    if (protocol.id !== claudeCodeProtocolId || cap === undefined || cap <= claudeAutoCompactBuffer) return protocol
    const existing = Number(protocol.environment?.['CLAUDE_CODE_AUTO_COMPACT_WINDOW'])
    return Number.isFinite(existing) && existing <= cap ? protocol : ClaudeCliPolicy.compactingAt(protocol, cap)
  }

  /** `protocol` with its CLI compacting against `window`, and its context reports saying so. */
  static compactingAt(protocol: ExternalProtocol, window: number | 'auto'): ExternalProtocol {
    const bounds = window === 'auto' ? {} : { window, compactAt: window - claudeAutoCompactBuffer }
    return {
      ...protocol,
      parseLine: line => Option.map(protocol.parseLine(line), events => events.map(event => (event._tag === 'Context' ? { ...event, ...bounds } : event))),
      environment: { ...protocol.environment, CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window) },
    }
  }
}

/**
 * The sandbox flags a `codex exec` turn runs under. Codex asks to escalate a write its sandbox refuses, and a headless
 * turn cannot answer that ask (`approval request failed`, owner r119): so only the mode that asks for nothing gets a
 * writable sandbox, and it gets the flag that drops approvals and the sandbox together (`-s danger-full-access` alone
 * keeps the escalation). `auto-edit` writes inside the workspace, plus the store its workspace keeps outside it.
 * `read-only` stays every mode that would ask: this CLI cannot park a guarded write for a person.
 */
const codexSandboxArgs = (input: ExternalProtocolArgs): ReadonlyArray<string> => {
  // `exec` asks nobody, but a config of the person's may name a policy that escalates a refused write.
  if (input.onlyReads != null) return ['--sandbox', 'read-only', '-c', 'approval_policy="never"']
  if (input.fullAccess) return ['--dangerously-bypass-approvals-and-sandbox']
  if (input.editsAllowed === true) return ['--sandbox', 'workspace-write', ...(input.writableDirs ?? []).flatMap(dir => ['--add-dir', dir])]
  return ['--sandbox', 'read-only']
}

/** Every Codex tool a judge must not have: with these off and web search disabled, the request carries no tool (measured 2026-12-23). */
const codexToolFeatures = ['apps', 'code_mode', 'goals', 'image_generation', 'multi_agent', 'shell_tool', 'tool_suggest', 'unified_exec', 'view_image'] as const

/**
 * Codex isolated: no `config.toml`, rules, skills, plugins, memories or project AGENTS.md, and no session file left. It
 * has no switch for the AGENTS.md of its own profile (`keptUnderIsolation`).
 */
const codexIsolatedArgs = (isolation: ExternalProtocolArgs['isolation']) => {
  if (isolation == null) return []
  const off = ['hooks', 'memories', 'plugins', ...(isolation === 'no-tools' ? codexToolFeatures : [])]
  const settings = [
    'approval_policy="never"',
    'skills.include_instructions=false',
    'project_doc_max_bytes=0',
    ...off.map(feature => `features.${feature}=false`),
    ...(isolation === 'no-tools' ? ['web_search="disabled"', 'tools.update_plan.enabled=false', 'tools.experimental_request_user_input.enabled=false'] : []),
  ]
  return ['--ignore-user-config', '--ignore-rules', '--ephemeral', ...settings.flatMap(setting => ['-c', setting])]
}

const codexArgs = (asked: ExternalProtocolArgs) => codexArgsOf(heldByIsolation(asked))

const codexArgsOf = (input: ExternalProtocolArgs) => [
  'exec',
  '--json',
  '--skip-git-repo-check',
  ...codexSandboxArgs(input),
  ...codexIsolatedArgs(input.isolation),
  ...codexConfigArgs({
    gateway: input.mcpGateway,
    effort: input.effort,
    instructions: input.instructions,
    onlyReads: input.onlyReads != null,
    fullAccess: input.fullAccess,
    projectDocBytes: input.projectDocBytes,
    isolated: input.isolation != null,
  }),
  // `codex exec` takes its model before the `resume` subcommand and the prompt, which are the turn's positionals.
  ...(input.model == null ? [] : ['--model', input.model]),
  ...(input.sessionId === null ? [] : ['resume', input.sessionId]),
  // `-i` takes several values and would swallow the prompt: one `--image=<file>` each, after `resume`, which has its own.
  ...(input.images ?? []).map(image => `--image=${image.path}`),
  ...(input.prompt.startsWith('-') ? ['--'] : []),
  input.prompt,
]

/**
 * `codex exec --json --skip-git-repo-check [--sandbox read-only | --sandbox workspace-write --add-dir <store> |
 * --dangerously-bypass-approvals-and-sandbox] [--model <id>] [resume <s>] [--image=<file>…] [--] <prompt>`.
 */
export const codexProtocol: ExternalProtocol = {
  id: codexProtocolId,
  // `codex exec` copies whole sessions only: the turn that opens the copy runs on the app-server (`runsOnAppServer`).
  forksSession: true,
  holdsToReading: 'own-sandbox',
  binary: 'codex',
  defaultModel: 'codex',
  args: codexArgs,
  appendsInstructions: true,
  // Even after --, Codex treats a lone dash as a request to read the prompt from stdin.
  stdin: prompt => (prompt === '-' ? prompt : null),
  images: true,
  parseLine: codexEvents,
  // A turn's answer is its `turn.completed` line: a CLI that exits cleanly before it lost the turn.
  resultLine: line => Option.exists(Option.flatMap(jsonOf(line), decodeCodexLine), decoded => decoded.type === 'turn.completed'),
  toolViews: codexToolViews,
  // An ask-mode turn of this runtime runs on the app-server, which asks its questions on the thread.
  asksQuestions: true,
  prepareLaunch: ensureCodexHookTrust,
  isolated: () => ({}),
}

/** The protocol adapters this package ships; a distribution registers its own beside them. */
export const builtinProtocols: ReadonlyArray<ExternalProtocol> = [
  claudeCodeProtocol,
  codexProtocol,
  codexAppServerProtocol,
  opencodeProtocol,
  copilotProtocol,
  vibeProtocol,
  piProtocol,
  antigravityProtocol,
]

/**
 * The Codex app-server's per-thread runner, beside the descriptor `builtinProtocols` carries: a turn of this protocol
 * runs on one process per thread (`codexAppServerThread`), while `runExternalProcess` drives one process per turn and
 * waits for its exit, which an app-server never gives. A profile selects the protocol by naming `codex-app-server`.
 */
export { codexAppServerProtocol }
export { codexAppServerThread, interruptGraceMs, killAfterMs, type CodexAppServerOptions, type CodexAppServerSession } from './protocol-codex-app-server.ts'
export type { PermissionRequest } from './process.ts'

/**
 * The protocols a boot resolves, which `externalAgentPlugin` reads here instead of holding a list of its own. A
 * `Context.Reference` whose default is the built-in adapters, so a runtime loaded from a plugin file needs no new service
 * and a provider adds its own with a layer over this one (the same shape as `Host` in `@notrecode/host`): forgetting the
 * layer still resolves the built-ins, never an empty registry.
 */
export const Protocols = Context.Reference<ReadonlyArray<ExternalProtocol>>('@notrecode/agent-runtimes/Protocols', {
  defaultValue: () => builtinProtocols,
})

/** The built-in adapters as a layer, named where a boot assembles its runtimes; a distribution provides its own instead. */
export const protocolsLayer: Layer.Layer<never> = Layer.succeed(Protocols, builtinProtocols)

/**
 * Adds `extra` to the boot's protocols: `Layer.mergeAll(platform, withProtocols([mine]))`. Without a layer over it, the
 * base is the default above, so a provider that supplies only its own protocol keeps the built-ins as well.
 */
export const withProtocols = (extra: ReadonlyArray<ExternalProtocol>): Layer.Layer<never> =>
  Layer.effect(
    Protocols,
    Effect.gen(function* () {
      const protocols = yield* Protocols

      return [...protocols, ...extra]
    }),
  )
