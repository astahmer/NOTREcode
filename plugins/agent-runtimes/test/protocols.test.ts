import { EventBus, EventBuses } from '@notrecode/events-bus'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { harnessVersionTargets } from '@notrecode/agent-runtime-contracts/version-targets'
import { fakeProtocol } from '@notrecode/agent-runtime-contracts/testing'
import { Host } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Layer, Option, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { claudeCodeProtocol, codexProtocol, externalAgentPlugin, McpGatewayServers, withProtocols } from '../src/index.ts'
import { mcpPassVariable } from '../src/mcp-gateway.ts'
import { ClaudeCliPolicy, cliModel } from '../src/protocols.ts'
import { firstBootInSetup, scratch, session, spawns } from './harness.ts'

firstBootInSetup()

const eventsOf = (protocol: typeof claudeCodeProtocol, line: typeof Schema.Json.Type) => {
  const parsed = protocol.parseLine(JSON.stringify(line))
  assert.isTrue(Option.isSome(parsed), `expected ${JSON.stringify(line)} to be recognized`)
  return Option.isSome(parsed) ? parsed.value : []
}

describe('claude code stream-json', () => {
  it('decodes the init session and model', () => {
    const events = eventsOf(claudeCodeProtocol, { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-sonnet-4-5' })
    assert.deepStrictEqual(events, [
      { _tag: 'Session', sessionId: 's1' },
      { _tag: 'Model', model: 'claude-sonnet-4-5' },
    ])
  })

  it('turns an assistant message into text, reasoning and tool calls', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'assistant',
      session_id: 's1',
      message: {
        content: [
          { type: 'thinking', thinking: 'considering' },
          { type: 'text', text: 'reading' },
          { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.ts' } },
        ],
      },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'Reasoning', text: 'considering' },
      { _tag: 'Text', text: 'reading' },
      { _tag: 'ToolCall', callId: 't1', tool: 'Read', input: { path: 'a.ts' } },
    ])
  })

  it("reads the CLI's own context from a main-session request's usage, never a subagent's", () => {
    const usage = { input_tokens: 2, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 1_200, output_tokens: 9 }
    const line = (parent: string | null) => ({
      type: 'assistant',
      session_id: 's1',
      parent_tool_use_id: parent,
      message: { content: [{ type: 'text', text: 'ok' }], usage },
    })
    assert.deepStrictEqual(eventsOf(claudeCodeProtocol, line(null)), [
      { _tag: 'Context', tokens: 301_202 },
      { _tag: 'Text', text: 'ok' },
    ])
    assert.deepStrictEqual(eventsOf(claudeCodeProtocol, line('toolu_1')), [{ _tag: 'Subagent', parent: 'toolu_1', activity: { _tag: 'Text', text: 'ok' } }])
    const ruled = (options: Parameters<typeof ClaudeCliPolicy.apply>[1]) => eventsOf(ClaudeCliPolicy.apply(claudeCodeProtocol, options), line(null))[0]
    assert.deepStrictEqual(ruled({}), { _tag: 'Context', tokens: 301_202, window: 200_000, compactAt: 167_000 }, 'the policy names where the CLI compacts')
    assert.deepStrictEqual(ruled({ claudeCompactWindow: 'auto' }), { _tag: 'Context', tokens: 301_202 }, "the CLI's own window is not known here")
  })

  it('names the request, what the cache served of it and how long its prefix lives', () => {
    const callOf = (id: string | undefined, written: typeof Schema.Json.Type) => {
      const [first] = eventsOf(claudeCodeProtocol, {
        type: 'assistant',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          ...(id === undefined ? {} : { id }),
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 2, cache_read_input_tokens: 900, cache_creation_input_tokens: 100, cache_creation: written, output_tokens: 9 },
        },
      })
      return first?._tag === 'Context' ? first.call : assert.fail('no context')
    }
    const hour = { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100 }
    assert.deepStrictEqual(callOf('msg_1', hour), { id: 'msg_1', cached: 900, lifetimeMs: 3_600_000 })
    assert.deepStrictEqual(callOf('msg_1', { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 }), {
      id: 'msg_1',
      cached: 900,
      lifetimeMs: 300_000,
    })
    assert.isUndefined(callOf(undefined, hour), 'a line that names no request cannot be counted once')
  })

  it('turns a user tool_result into a ToolResult and keeps the error flag', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'user',
      session_id: 's1',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'boom', is_error: true }] },
    })
    assert.deepStrictEqual(events, [{ _tag: 'ToolResult', callId: 't1', output: { text: 'boom' }, isError: true }])
  })

  it('marks a tool result the interrupt stopped as interrupted, not a plain failure', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'user',
      session_id: 's1',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: 'Correction to the text above: this call was stopped while running, not refused before it ran.',
            is_error: true,
          },
        ],
      },
    })
    assert.deepStrictEqual(events, [
      {
        _tag: 'ToolResult',
        callId: 't1',
        output: { text: 'Stopped. Claude did not keep what this command had printed.', status: 'interrupted' },
        isError: true,
      },
    ])
  })

  it('turns a rate_limit_event into the windows it names (recorded shape, claude 2.1.x)', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed_warning',
        resetsAt: 1792833000,
        rateLimitType: 'seven_day',
        utilization: 0.85,
        overageStatus: 'rejected',
        isUsingOverage: false,
        unifiedWindows: { five_hour: { utilization: 0.05, resetsAt: 1792195800 } },
      },
      uuid: 'u1',
      session_id: 's1',
    })
    assert.deepStrictEqual(events, [
      {
        _tag: 'RateLimits',
        windows: [
          { id: 'five_hour', usedPercent: 5, resetsAt: 1_792_195_800_000, status: 'allowed' },
          { id: 'seven_day', usedPercent: 85, resetsAt: 1_792_833_000_000, status: 'warning' },
        ],
      },
    ])
    // A turn the provider bills as extra usage is `allowed` like any other: only this flag tells it apart.
    const billed = eventsOf(claudeCodeProtocol, {
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        resetsAt: 1792195800,
        rateLimitType: 'five_hour',
        isUsingOverage: true,
        unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1792195800 }, seven_day: { utilization: 0.4, resetsAt: 1792833000 } },
      },
    })
    assert.deepStrictEqual(billed, [
      {
        _tag: 'RateLimits',
        windows: [
          { id: 'five_hour', usedPercent: 100, resetsAt: 1_792_195_800_000, status: 'allowed', overage: true },
          { id: 'seven_day', usedPercent: 40, resetsAt: 1_792_833_000_000, status: 'allowed' },
        ],
      },
    ])
    const rejected = eventsOf(claudeCodeProtocol, {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1792195800 },
    })
    assert.deepStrictEqual(rejected, [
      { _tag: 'RateLimits', windows: [{ id: 'five_hour', usedPercent: null, resetsAt: 1_792_195_800_000, status: 'rejected' }] },
    ])
  })

  it('reports the result usage and cost with the cache reads counted in the prompt, and the result text is not posted twice', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'answer',
      session_id: 's1',
      total_cost_usd: 0.012,
      usage: { input_tokens: 120, cache_read_input_tokens: 20, output_tokens: 30 },
    })
    // Claude Code's `input_tokens` is the uncached part: 120 in with 20 served from the cache is a 140-token prompt, so
    // `notre usage` and the context inspector divide hits by the whole prompt instead of by a remainder.
    assert.deepStrictEqual(events, [
      { _tag: 'Usage', provider: 'claude-code', model: null, inputTokens: 140, outputTokens: 30, cachedTokens: 20, costMicros: 12_000 },
    ])
    const written = eventsOf(claudeCodeProtocol, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'answer',
      session_id: 's1',
      total_cost_usd: 0,
      usage: { input_tokens: 2, cache_read_input_tokens: 11_854, cache_creation_input_tokens: 100, output_tokens: 186 },
    })
    assert.deepInclude(written[0] ?? {}, { _tag: 'Usage', inputTokens: 11_956, cachedTokens: 11_854, cacheWriteTokens: 100 })
    const ledger = eventsOf(claudeCodeProtocol, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'answer',
      session_id: 's1',
      total_cost_usd: 0.0001,
      modelUsage: { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 90, cacheCreationInputTokens: 4, costUSD: 0.0001 } },
    })
    assert.deepInclude(ledger[0] ?? {}, { _tag: 'Usage', inputTokens: 104, cachedTokens: 90, cacheWriteTokens: 4, ledger: 'process' })
  })

  // Usage page 2026-12-26: a session's whole spend, 4,321,490 output tokens and $290, was recorded again as one call of 5.6 s.
  it('counts nothing for the result a resumed session opens with: its restored totals, and nothing since its last result', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 's1',
      duration_api_ms: 0,
      num_turns: 0,
      total_cost_usd: 290.155701,
      modelUsage: { 'claude-opus-5-6': { inputTokens: 934_894, outputTokens: 4_321_490, cacheReadInputTokens: 265_124_093, costUSD: 290.155701 } },
      model_usage_since_last_result: {},
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    assert.deepStrictEqual(
      events.filter(event => event._tag === 'Usage'),
      [],
    )
  })

  // Usage page 2026-12-19: a warm turn reads no init line, so its row fell back to the `--model` alias (`opus`) or `claude-code`.
  it('names the model a result spent the most on, by its full id, so a warm turn is not filed under its alias', () => {
    const usage = (key: 'modelUsage' | 'model_usage_since_last_result') =>
      eventsOf(claudeCodeProtocol, {
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 's1',
        total_cost_usd: 0.0002,
        [key]: {
          'claude-haiku-5-5': { inputTokens: 40, outputTokens: 2, costUSD: 0.00001 },
          'claude-opus-5-5': { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 900, costUSD: 0.0001 },
        },
      })[0] ?? {}
    assert.deepInclude(usage('modelUsage'), { _tag: 'Usage', model: 'claude-opus-5-5' })
    assert.deepInclude(usage('model_usage_since_last_result'), { _tag: 'Usage', model: 'claude-opus-5-5' })
  })

  // prompt-cache study 2026-12-18: a turn's one row hid its 9 requests, so a thread's steps read as its turns.
  it('counts the requests a cold turn made (num_turns) as its model calls', () => {
    const result = (numTurns: number) =>
      eventsOf(claudeCodeProtocol, {
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 's1',
        num_turns: numTurns,
        total_cost_usd: 0.0001,
        modelUsage: { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 5, costUSD: 0.0001 } },
      })[0] ?? {}
    assert.deepInclude(result(9), { _tag: 'Usage', modelCalls: 9 })
    assert.notProperty(result(1), 'modelCalls')
  })

  // Recorded from claude 2.1.314 (2026-12-07): an `Agent` subagent runs in the background; its own lines carry
  // `parent_tool_use_id`, the call answers at once with metadata the CLI says never to quote, and the outcome comes later.
  describe('a background subagent', () => {
    const parent = 'toolu_016MpnVwbwdC95f1fzrjTniB'
    it('keeps the subagent’s narration, tool calls and their answers apart, under its Agent call, never as the agent’s answer', () => {
      const line = (content: ReadonlyArray<Schema.Json>) => ({ type: 'assistant', session_id: 's', parent_tool_use_id: parent, message: { content } })
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, line([{ type: 'text', text: 'I could not list the files.' }])), [
        { _tag: 'Subagent', parent, activity: { _tag: 'Text', text: 'I could not list the files.' } },
      ])
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, line([{ type: 'thinking', thinking: 'hmm' }])), [], 'the CLI prints its thinking redacted')
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, line([{ type: 'tool_use', id: 'toolu_b', name: 'Bash', input: { command: 'find .' } }])), [
        { _tag: 'Subagent', parent, activity: { _tag: 'ToolCall', callId: 'toolu_b', tool: 'Bash', input: { command: 'find .' } } },
      ])
      const answered = {
        type: 'user',
        session_id: 's',
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'a.ts' }] },
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, answered), [
        { _tag: 'Subagent', parent, activity: { _tag: 'ToolResult', callId: 'toolu_b', output: { text: 'a.ts' }, isError: false } },
      ])
      const started = {
        type: 'system',
        subtype: 'task_started',
        task_id: 'a1',
        tool_use_id: parent,
        task_type: 'local_agent',
        is_backgrounded: true,
        session_id: 's',
      }
      // Its `task_id` is the agent id a later `SendMessage { to }` names, so that message can say whom it went to.
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, started), [
        { _tag: 'Subagent', parent, activity: { _tag: 'Started', background: true, name: null, task: null, model: null, agentId: 'a1' } },
      ])
      // A shell task the main agent started is not a subagent.
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, { ...started, task_type: 'local_bash' }), [{ _tag: 'Session', sessionId: 's' }])
      // A subagent's own background command (recorded 2026-12-11, a fork waiting on its check): the subagent waits on it,
      // and it is no subagent of its own.
      const command = {
        type: 'system',
        subtype: 'task_started',
        task_id: 'b7mpba04t',
        run_id: '0mxjh6jdv-31a14823',
        owned_by_subagent: true,
        tool_use_id: 'toolu_01Erd3MosobubjX3W8bq59FL',
        is_backgrounded: true,
        parent_task_id: 'a9410c1bda6c62774',
        task_type: 'local_bash',
        session_id: 's',
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, command), [
        { _tag: 'Subagent', parent: 'toolu_01Erd3MosobubjX3W8bq59FL', activity: { _tag: 'Backgrounded' } },
      ])
      // The main agent's own lines say `parent_tool_use_id: null` and stay its answer.
      assert.deepStrictEqual(
        eventsOf(claudeCodeProtocol, { type: 'assistant', session_id: 's', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'done' }] } }),
        [{ _tag: 'Text', text: 'done' }],
      )
    })

    it('answers the Agent call with the subagent’s outcome instead of the launch metadata', () => {
      const launched = {
        type: 'user',
        session_id: 's',
        parent_tool_use_id: null,
        // Recorded on 2.1.314 and 2.1.332 (claude-live `real-background-agent`, `background-agent-late`).
        tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a1' },
        message: {
          content: [
            {
              tool_use_id: parent,
              type: 'tool_result',
              content: [{ type: 'text', text: 'Async agent launched successfully. (This tool result is internal metadata — never quote it.)\nagentId: a1' }],
            },
          ],
        },
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, launched), [])
      const notification = {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'a1',
        tool_use_id: parent,
        status: 'completed',
        summary: 'I could not list the files.',
        session_id: 's',
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, notification), [
        { _tag: 'ToolResult', callId: parent, output: { status: 'completed', summary: 'I could not list the files.' }, isError: false },
        // Owner 2026-12-13: a turn the report started read as part of the one before it; it now says what started it.
        { _tag: 'Trigger', source: 'task', text: 'I could not list the files.' },
      ])
      assert.deepInclude(eventsOf(claudeCodeProtocol, { ...notification, status: 'failed' })[0] ?? {}, { isError: true })
    })

    it('reads when the CLI starts and ends shortening its conversation', () => {
      const status = { type: 'system', subtype: 'status', session_id: 's' }
      const session = { _tag: 'Session' as const, sessionId: 's' }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, { ...status, status: 'compacting' }), [session, { _tag: 'Compacting', active: true }])
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, { ...status, status: null, compact_result: 'success' }), [
        session,
        { _tag: 'Compacting', active: false },
      ])
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, { ...status, status: null, compact_result: 'failed', compact_error: 'x' }), [
        session,
        { _tag: 'Compacting', active: false, failed: true },
      ])
    })

    it("reads another session's message as what started the turn, and a person's own words as nothing of the kind", () => {
      const sent = {
        type: 'user',
        session_id: 's',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'text', text: '<cross-session-message from="lead">vcs-phone: started (ws agent-web-ux-vcs-phone).</cross-session-message>' }],
        },
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, sent), [
        { _tag: 'Trigger', source: 'agent', text: 'vcs-phone: started (ws agent-web-ux-vcs-phone).' },
      ])
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, { ...sent, message: { role: 'user', content: 'just a person typing' } }), [])
    })

    it('reads the background launch from the line’s tool_use_result, not from the wording of its metadata', () => {
      const launched = {
        type: 'user',
        session_id: 's',
        parent_tool_use_id: null,
        tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a1' },
        message: { content: [{ tool_use_id: parent, type: 'tool_result', content: [{ type: 'text', text: 'Agent a1 is running in the background.' }] }] },
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, launched), [])
      // An answer that merely quotes the old wording is still the tool's answer.
      const quoted = {
        type: 'user',
        session_id: 's',
        parent_tool_use_id: null,
        message: { content: [{ tool_use_id: 'toolu_c', type: 'tool_result', content: 'Async agent launched successfully.' }] },
      }
      assert.deepStrictEqual(eventsOf(claudeCodeProtocol, quoted), [
        { _tag: 'ToolResult', callId: 'toolu_c', output: { text: 'Async agent launched successfully.' }, isError: false },
      ])
    })
  })

  // A newer CLI can add a content block this protocol does not know (CLI drift, plans/work/runtime-hardening.md R1):
  // the line's other blocks are still the answer, and the block it could not read is named, never dropped in silence.
  it('keeps the text of an assistant line that also carries redacted thinking and a block of a newer CLI', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'assistant',
      session_id: 's1',
      message: {
        content: [
          { type: 'redacted_thinking', data: 'EuYBCkQYAiJA' },
          { type: 'citations_delta_v9', id: 'x1', payload: { a: 1 } },
          { type: 'text', text: 'still the answer' },
          { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.ts' } },
        ],
      },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'Unhandled', part: 'citations_delta_v9' },
      { _tag: 'Text', text: 'still the answer' },
      { _tag: 'ToolCall', callId: 't1', tool: 'Read', input: { path: 'a.ts' } },
    ])
  })

  it('keeps the tool results of a user line that also carries a block of a newer CLI', () => {
    const events = eventsOf(claudeCodeProtocol, {
      type: 'user',
      session_id: 's1',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
          { type: 'tool_reference_v9', name: 'x' },
        ],
      },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'ToolResult', callId: 't1', output: { text: 'ok' }, isError: false },
      { _tag: 'Unhandled', part: 'tool_reference_v9' },
    ])
  })

  it('does not fail the turn on an API retry system message', () => {
    const events = eventsOf(claudeCodeProtocol, { type: 'system', subtype: 'api_retry', session_id: 's1', attempt: 1 })
    assert.deepStrictEqual(events, [{ _tag: 'Session', sessionId: 's1' }])
  })

  it('turns an error result into a Failure', () => {
    const events = eventsOf(claudeCodeProtocol, { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'no auth', session_id: 's1' })
    assert.deepStrictEqual(events, [{ _tag: 'Failure', message: 'no auth' }])
  })

  it('ignores lines that are not JSON or not an event this protocol knows', () => {
    assert.isTrue(Option.isNone(claudeCodeProtocol.parseLine('Warning: something')))
    assert.isTrue(Option.isNone(claudeCodeProtocol.parseLine('{"type":"stream_event","event":{}}')))
    assert.isTrue(Option.isNone(claudeCodeProtocol.parseLine('')))
  })

  it('hands the added projects over only in a mode where every edit still asks or is refused', () => {
    const base = { prompt: 'hi', sessionId: null, fullAccess: false, directories: ['/projects/sibling'] }
    const addDir = (args: Parameters<typeof claudeCodeProtocol.args>[0]) => claudeCodeProtocol.args(args).includes('--add-dir')
    assert.isTrue(addDir({ ...base, asks: 'all' }), 'default mode asks before an edit in an added folder')
    assert.isTrue(addDir(base), 'dontAsk refuses an edit in an added folder')
    // acceptEdits, bypassPermissions and an auto-edit thread write unasked: an added folder would widen what they write.
    assert.isFalse(addDir({ ...base, asks: 'commands' }))
    assert.isFalse(addDir({ ...base, fullAccess: true }))
    assert.isFalse(addDir({ ...base, editsAllowed: true }))
  })
})

describe('codex exec --json', () => {
  it('reads the thread id from thread.started', () => {
    assert.deepStrictEqual(eventsOf(codexProtocol, { type: 'thread.started', thread_id: 'thr-1' }), [{ _tag: 'Session', sessionId: 'thr-1' }])
  })

  it('turns a completed command into a tool call and its result', () => {
    const events = eventsOf(codexProtocol, {
      type: 'item.completed',
      item: { id: 'item-1', type: 'command_execution', command: 'ls', aggregated_output: 'a.ts', exit_code: 0, status: 'completed' },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'ToolCall', callId: 'item-1', tool: 'shell', input: { command: 'ls' } },
      { _tag: 'ToolResult', callId: 'item-1', output: { output: 'a.ts', exitCode: 0, status: 'completed' }, isError: false },
      { _tag: 'ToolClock', callId: 'item-1', running: false },
    ])
  })

  it('starts a tool’s clock when its item starts', () => {
    assert.deepStrictEqual(eventsOf(codexProtocol, { type: 'item.started', item: { id: 'item-1', type: 'command_execution', command: 'ls' } }), [
      { _tag: 'ToolClock', callId: 'item-1', running: true },
    ])
  })

  it('keeps a failed command as an error result', () => {
    const events = eventsOf(codexProtocol, {
      type: 'item.completed',
      item: { id: 'item-1', type: 'command_execution', command: 'false', exit_code: 1, status: 'failed' },
    })
    assert.deepInclude(events[1] ?? {}, { _tag: 'ToolResult', isError: true })
  })

  it('keeps an MCP call that reported `error: null` as a success, and one with an error as a failure (codex 0.174, recorded)', () => {
    const item = { id: 'item_1', type: 'mcp_tool_call', server: 'notrecode', tool: 'tools.search', arguments: { query: 'vision' } }
    const ok = eventsOf(codexProtocol, { type: 'item.completed', item: { ...item, result: { content: [] }, error: null, status: 'completed' } })
    assert.deepInclude(ok[1] ?? {}, { _tag: 'ToolResult', isError: false })
    const failed = eventsOf(codexProtocol, { type: 'item.completed', item: { ...item, result: null, error: { message: 'boom' }, status: 'failed' } })
    assert.deepInclude(failed[1] ?? {}, { _tag: 'ToolResult', isError: true })
  })

  it('passes the reasoning effort as a model_reasoning_effort override before `resume`, and nothing when none was asked', () => {
    const args = codexProtocol.args({ prompt: 'hi', sessionId: 's1', fullAccess: false, effort: 'low' })
    const at = args.indexOf('model_reasoning_effort="low"')
    assert.isAbove(at, 0)
    assert.strictEqual(args[at - 1], '-c')
    assert.isBelow(at, args.indexOf('resume'))
    assert.notInclude(codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }).join(' '), 'model_reasoning_effort')
    // Codex calls no thinking `none`.
    assert.include(codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, effort: 'off' }), 'model_reasoning_effort="none"')
  })

  it('does not post agent messages from item.started twice', () => {
    assert.isTrue(Option.isNone(codexProtocol.parseLine(JSON.stringify({ type: 'item.started', item: { id: 'x', type: 'agent_message', text: 'partial' } }))))
  })

  it('reports usage and failures', () => {
    assert.deepStrictEqual(eventsOf(codexProtocol, { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 25 } }), [
      // The session's total so far (recorded, codex-cli 0.174 `exec resume`): the turn records its growth.
      {
        _tag: 'Usage',
        provider: 'codex',
        model: null,
        inputTokens: 100,
        outputTokens: 25,
        cachedTokens: 10,
        costMicros: 0,
        ledger: 'session',
        time: { _tag: 'ToolsMarked' },
      },
      // Last, after the usage: it takes back a recoverable failure, and the readers of the usage read the first event.
      { _tag: 'Completed' },
    ])
    // Codex 0.179 names what it wrote to the prompt cache; that part is inside `input_tokens`, like the cached reads.
    assert.deepStrictEqual(
      eventsOf(codexProtocol, {
        type: 'turn.completed',
        usage: { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 60, output_tokens: 10 },
      }),
      [
        {
          _tag: 'Usage',
          provider: 'codex',
          model: null,
          inputTokens: 100,
          outputTokens: 10,
          cachedTokens: 40,
          cacheWriteTokens: 60,
          costMicros: 0,
          ledger: 'session',
          time: { _tag: 'ToolsMarked' },
        },
        { _tag: 'Completed' },
      ],
    )
    assert.deepStrictEqual(eventsOf(codexProtocol, { type: 'turn.failed', error: { message: 'quota' } }), [{ _tag: 'Failure', message: 'quota' }])
  })

  it('names the CLI version as the next step when the server refuses a model it does not list', () => {
    // The server filters each CLI's catalog by its version: codex 0.159.2 is refused gpt-6.2-sol that 0.174.0 lists.
    const [event] = eventsOf(codexProtocol, { type: 'error', message: 'model_not_in_accessible_catalog: gpt-6.2-sol' })
    assert.strictEqual(event?._tag, 'Failure')
    assert.match(event?._tag === 'Failure' ? event.message : '', /^model_not_in_accessible_catalog: gpt-6\.2-sol\. .*codex --version.*update Codex/)
  })

  it('marks an error line recoverable, since the CLI may retry it, and leaves turn.failed unmarked', () => {
    const retry = 'Reconnecting... 1/5 (stream disconnected before completion: error sending request)'
    assert.deepStrictEqual(eventsOf(codexProtocol, { type: 'error', message: retry }), [{ _tag: 'Failure', message: retry, recoverable: true }])
    const final = 'stream disconnected before completion: error sending request'
    assert.deepStrictEqual(eventsOf(codexProtocol, { type: 'error', message: final }), [{ _tag: 'Failure', message: final, recoverable: true }])
    assert.deepStrictEqual(eventsOf(codexProtocol, { type: 'turn.failed', error: { message: final } }), [{ _tag: 'Failure', message: final }])
  })

  it('recommends its protocol arguments', () => {
    // Read-only: this CLI cannot park a guarded write, so only a full-access thread gets a writable sandbox.
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-c',
      'project_doc_max_bytes=131072',
      'hi',
    ])
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'hi', sessionId: 'thr-1', fullAccess: false }).slice(-3), ['resume', 'thr-1', 'hi'])
    assert.notInclude(codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--model')
    // The model is an option of `codex exec`, so it comes before the `resume` subcommand and the prompt.
    assert.deepStrictEqual(codexProtocol.args({ prompt: 'hi', sessionId: 'thr-1', fullAccess: false, model: 'gpt-5-codex' }).slice(-5), [
      '--model',
      'gpt-5-codex',
      'resume',
      'thr-1',
      'hi',
    ])
    assert.isNull(codexProtocol.stdin('hi'))
  })
})

describe('the model ids a runtime hands its CLI', () => {
  it('removes only the runtime’s own namespace, and takes a provider/model pair whole for OpenCode', () => {
    assert.deepStrictEqual(cliModel('claude-code', 'claude-code/claude-opus-4-1'), Option.some('claude-opus-4-1'))
    assert.deepStrictEqual(cliModel('codex', 'gpt-5-codex'), Option.some('gpt-5-codex'))
    assert.deepStrictEqual(cliModel('vibe', 'vibe/deepseek-v4-1-flash-1017'), Option.some('deepseek-v4-1-flash-1017'))
    // OpenCode's CLI is the one that wants `provider/model`: its prefix, the Go provider's, and the variant all stay.
    assert.deepStrictEqual(cliModel('opencode', 'opencode-go/kimi-k2#fast'), Option.some('opencode-go/kimi-k2#fast'))
    assert.deepStrictEqual(cliModel('opencode', 'opencode/gpt-5.1-codex'), Option.some('opencode/gpt-5.1-codex'))
  })

  it('refuses a built-in its provider cannot run instead of silently running another model', () => {
    assert.isTrue(Option.isNone(cliModel('claude-code', 'opencode-go/kimi-k2#fast')))
    assert.isTrue(Option.isNone(cliModel('codex', 'claude-code/claude-opus-4-1')))
    assert.isTrue(Option.isNone(cliModel('vibe', 'copilot/gpt-5')))
  })
})

describe('claude code arguments', () => {
  it('names the model the thread selected, before the session it resumes', () => {
    assert.deepStrictEqual(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: 'claude-opus-4-1' }).slice(-2), [
      '--model',
      'claude-opus-4-1',
    ])
    // A resume keeps the model switch: Claude Code takes a new model on a resumed conversation.
    assert.deepStrictEqual(claudeCodeProtocol.args({ prompt: 'hi', sessionId: 's1', fullAccess: false, model: 'claude-opus-4-1' }).slice(-4), [
      '--model',
      'claude-opus-4-1',
      '--resume',
      's1',
    ])
    assert.notInclude(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--model')
  })

  it("appends the brief of the turn's agent profile to Claude Code's system prompt, and nothing without one", () => {
    const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, instructions: 'Review the diff.' })
    assert.deepStrictEqual(args.slice(args.indexOf('--append-system-prompt'), args.indexOf('--append-system-prompt') + 2), [
      '--append-system-prompt',
      'Review the diff.',
    ])
    assert.notInclude(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--append-system-prompt')
  })

  it('passes the reasoning effort the turn asked for as `--effort`, and nothing when it asked for none', () => {
    const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: 's1', fullAccess: false, model: 'claude-opus-4-1', effort: 'high' })
    assert.deepStrictEqual(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2), ['--effort', 'high'])
    assert.deepStrictEqual(args.slice(-2), ['--resume', 's1'])
    assert.notInclude(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, effort: null }), '--effort')
  })

  // Recorded from claude 2.1.314 (2026-12-07) with `--permission-prompt-tool stdio`.
  describe('asking the person mid-turn', () => {
    const recorded = {
      type: 'control_request',
      request_id: 'b87da9d9-948d-4128-98d6-cf6a255379b3',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Write',
        display_name: 'Write',
        input: { file_path: '/work/probe.txt', content: 'hi' },
        description: 'probe.txt',
        tool_use_id: 'toolu_01D1rvcdXEE3B4zuKTqMrhtG',
      },
    }
    const prompt = claudeCodeProtocol.permissionPrompt

    it('runs in the mode that asks, through stdio, instead of the one that refuses', () => {
      const modeAndTool = (asks: 'all' | 'commands' | null) => {
        const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, asks })
        return [
          args[args.indexOf('--permission-mode') + 1],
          args.includes('--permission-prompt-tool') ? args[args.indexOf('--permission-prompt-tool') + 1] : null,
        ]
      }
      assert.deepStrictEqual(modeAndTool('all'), ['default', 'stdio'])
      assert.deepStrictEqual(modeAndTool('commands'), ['acceptEdits', 'stdio'])
      assert.deepStrictEqual(modeAndTool(null), ['dontAsk', null])
      // A full-access turn still opens the prompt channel for questions alone: bypassPermissions plus stdio.
      const questionsOnly = claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: true, asks: null, readInput: true })
      assert.strictEqual(questionsOnly[questionsOnly.indexOf('--permission-mode') + 1], 'bypassPermissions')
      assert.deepStrictEqual(questionsOnly.slice(questionsOnly.indexOf('--permission-prompt-tool'), questionsOnly.indexOf('--permission-prompt-tool') + 2), [
        '--permission-prompt-tool',
        'stdio',
      ])
    })

    it('reads AskUserQuestion as one question batch and answers it with the CLI answers map', () => {
      const asked = Option.getOrThrow(
        prompt?.request(
          JSON.stringify({
            type: 'control_request',
            request_id: 'req-ask',
            request: {
              subtype: 'can_use_tool',
              tool_name: 'AskUserQuestion',
              tool_use_id: 'toolu_ask',
              input: {
                questions: [
                  {
                    question: 'Which database?',
                    header: 'Database',
                    multiSelect: false,
                    options: [{ label: 'SQLite', description: 'the file on disk' }, { label: 'Postgres' }],
                  },
                  { question: 'Which runtimes?', header: 'Runtime', multiSelect: true, options: [{ label: 'Node' }, { label: 'Bun' }] },
                ],
              },
            },
          }),
        ) ?? Option.none(),
      )
      assert.deepStrictEqual(Option.getOrThrow(prompt?.question?.(asked) ?? Option.none()), {
        questions: [
          {
            question: 'Which database?',
            header: 'Database',
            options: [{ label: 'SQLite', description: 'the file on disk' }, { label: 'Postgres' }],
            multiSelect: false,
            allowCustom: true,
          },
          {
            question: 'Which runtimes?',
            header: 'Runtime',
            options: [{ label: 'Node' }, { label: 'Bun' }],
            multiSelect: true,
            allowCustom: true,
          },
        ],
      })
      const answer = JSON.parse(
        prompt?.answerQuestion?.(asked, [
          { selected: ['SQLite'], custom: null },
          { selected: ['Node'], custom: 'deno' },
        ]) ?? 'null',
      )
      assert.strictEqual(answer.response.response.behavior, 'allow')
      assert.deepStrictEqual(answer.response.response.updatedInput.answers, {
        'Which database?': 'SQLite',
        'Which runtimes?': 'Node, deno',
      })
      assert.deepStrictEqual(answer.response.response.updatedInput.questions, JSON.parse(JSON.stringify(asked.input)).questions)
      const withdrawn = JSON.parse(
        prompt?.answerQuestion?.(asked, [
          { selected: ['SQLite'], custom: null },
          { selected: [], custom: null, withdrawn: true },
        ]) ?? 'null',
      )
      assert.deepStrictEqual(withdrawn.response.response.updatedInput.answers, {
        'Which database?': 'SQLite',
        'Which runtimes?': 'withdrawn',
      })
      const permission = Option.getOrThrow(prompt?.request(JSON.stringify(recorded)) ?? Option.none())
      assert.isTrue(Option.isNone(prompt?.question?.(permission) ?? Option.none()), 'a permission ask is not a question')
    })

    it('reads the ask and answers it on stdin, allowing with the input it asked about or denying', () => {
      const asked = Option.getOrThrow(prompt?.request(JSON.stringify(recorded)) ?? Option.none())
      assert.deepStrictEqual(asked, {
        id: 'b87da9d9-948d-4128-98d6-cf6a255379b3',
        callId: 'toolu_01D1rvcdXEE3B4zuKTqMrhtG',
        tool: 'Write',
        input: { file_path: '/work/probe.txt', content: 'hi' },
      })
      assert.deepStrictEqual(JSON.parse(prompt?.answer(asked, { behavior: 'allow' }) ?? 'null'), {
        type: 'control_response',
        response: { subtype: 'success', request_id: asked.id, response: { behavior: 'allow', updatedInput: asked.input } },
      })
      const denial = { behavior: 'deny', message: 'The person declined this call in notrecode.' } as const
      assert.deepStrictEqual(JSON.parse(prompt?.answer(asked, denial) ?? 'null').response.response, denial)
      const notAsked = prompt?.request(JSON.stringify({ type: 'assistant', session_id: 's', message: { content: [] } }))
      assert.isTrue(notAsked !== undefined && Option.isNone(notAsked))
    })

    describe('a form an MCP server asks for', () => {
      /** Recorded, claude 2.1.354. */
      const form = (request: Schema.JsonObject = {}) =>
        Option.getOrThrow(
          prompt?.request(
            JSON.stringify({
              type: 'control_request',
              request_id: 'dfd82178-eb91-43f3-9e98-cb9a6bac5997',
              request: {
                subtype: 'elicitation',
                mcp_server_name: 'fake',
                message: 'Approve this call?',
                mode: 'form',
                requested_schema: { type: 'object', properties: { approve: { type: 'boolean' } }, required: ['approve'] },
                property_order: ['approve'],
                ...request,
              },
            }),
          ) ?? Option.none(),
        )
      const replyOf = (line: string | undefined) => JSON.parse(line ?? 'null').response
      const declined = { action: 'decline' }

      it('is one question, and the answer goes back as the field of the form', () => {
        const asked = form()
        assert.deepStrictEqual(Option.getOrThrow(prompt?.question?.(asked) ?? Option.none()), {
          questions: [{ question: 'fake asks: Approve this call?', options: [{ label: 'true' }, { label: 'false' }], allowCustom: false }],
        })
        assert.deepStrictEqual(replyOf(prompt?.answerQuestion?.(asked, [{ selected: ['true'], custom: null }])), {
          subtype: 'success',
          request_id: 'dfd82178-eb91-43f3-9e98-cb9a6bac5997',
          response: { action: 'accept', content: { approve: true } },
        })
      })

      it('is declined when the question was skipped or withdrawn', () => {
        for (const answer of [
          { selected: [], custom: null },
          { selected: ['true'], custom: null, withdrawn: true },
        ])
          assert.deepStrictEqual(replyOf(prompt?.answerQuestion?.(form(), [answer])).response, declined)
      })

      it('is no question when it has several fields or opens a link', () => {
        const several = form({ requested_schema: { type: 'object', properties: { name: { type: 'string' }, age: { type: 'integer' } } } })
        const link = form({ mode: 'url', url: 'https://example.com' })
        for (const asked of [several, link]) {
          assert.isTrue(Option.isNone(prompt?.question?.(asked) ?? Option.none()))
          assert.deepStrictEqual(replyOf(prompt?.answerQuestion?.(asked, [{ selected: ['true'], custom: null }])).response, declined)
        }
      })

      it('is declined by a permission answer, an allow included: only a person\u2019s own answer fills it', () => {
        assert.deepStrictEqual(replyOf(prompt?.answer(form(), { behavior: 'allow' })).response, declined)
        assert.deepStrictEqual(replyOf(prompt?.answer(form(), { behavior: 'deny', message: 'no' })).response, declined)
      })
    })

    it('ends the turn on the result line, but not while a background subagent still runs', () => {
      const ended = prompt?.turnEnds() ?? (() => false)
      const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's' })
      assert.isFalse(ended(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'a1', tool_use_id: 't' })))
      assert.isFalse(ended(result), 'the subagent still runs: the CLI prints another result once it is done')
      assert.isFalse(ended(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'a1', tool_use_id: 't', status: 'completed' })))
      assert.isTrue(ended(result))
    })
  })

  it('uses stream-json on both sides and resumes when given a session', () => {
    assert.deepStrictEqual(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), [
      '-p',
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--verbose',
      // A subagent's own subagents stream only with it (claude-code CHANGELOG: nested forwarding, keyed by the inner Agent call).
      '--forward-subagent-text',
      '--permission-mode',
      'dontAsk',
    ])
    assert.deepStrictEqual(claudeCodeProtocol.args({ prompt: 'hi', sessionId: 's1', fullAccess: false }).slice(-2), ['--resume', 's1'])
    assert.include(claudeCodeProtocol.stdin('hi') ?? '', '"type":"user"')
    assert.include(claudeCodeProtocol.stdin('hi') ?? '', '"text":"hi"')
  })

  // prompt-cache study 2026-12-18: 22 inline images (45 blocks) passed the API's 20-block lookback and rewrote ~105k tokens.
  it('inlines up to nine pictures and names more as files to read, so one message stays inside the cache lookback', () => {
    const images = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ path: `/w/.tmp/notrecode-images/r/${index}.png`, mediaType: 'image/png', base64: 'AA==' }))
    const contentOf = (count: number): ReadonlyArray<{ readonly type: string; readonly text?: string }> =>
      JSON.parse(claudeCodeProtocol.stdin('look', images(count)) ?? '{}').message.content
    assert.strictEqual(contentOf(9).filter(block => block.type === 'image').length, 9)
    const many = contentOf(10)
    assert.deepStrictEqual(
      many.map(block => block.type),
      ['text'],
    )
    assert.include(many[0]?.text ?? '', '/w/.tmp/notrecode-images/r/9.png')
  })

  // daily-drive 2026-12-06 B1: with no mode the headless CLI refused every write on a full-access thread.
  it("passes Claude Code's own bypass mode on a full-access thread, and the mode that runs reads and refuses the rest otherwise", () => {
    const modeOf = (fullAccess: boolean) => {
      const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess })
      return args[args.indexOf('--permission-mode') + 1]
    }
    assert.strictEqual(modeOf(true), 'bypassPermissions')
    assert.strictEqual(modeOf(false), 'dontAsk')
  })
})

describe('Claude Code’s token diet', () => {
  const input = { prompt: 'hi', sessionId: null, fullAccess: false }
  it('a model context budget lowers the Claude window without raising a smaller one or changing other CLIs', () => {
    const protocol = ClaudeCliPolicy.apply(claudeCodeProtocol, {})
    const capped = ClaudeCliPolicy.capped(protocol, 64000)
    assert.strictEqual(capped.environment?.['CLAUDE_CODE_AUTO_COMPACT_WINDOW'], '64000')
    assert.strictEqual(ClaudeCliPolicy.capped(capped, 128000), capped)
    assert.strictEqual(ClaudeCliPolicy.capped(protocol, 32000), protocol)
    assert.strictEqual(ClaudeCliPolicy.capped(codexProtocol, 64000), codexProtocol)
  })

  const disallowedOf = (options?: Parameters<typeof ClaudeCliPolicy.apply>[1]) => {
    const args = ClaudeCliPolicy.apply(claudeCodeProtocol, options ?? {}).args(input)
    const at = args.indexOf('--disallowedTools')
    return at < 0 ? null : args[at + 1]
  }

  it('disables built-in subagents and tools that cannot work in a headless turn by default', () => {
    assert.strictEqual(disallowedOf(), 'Agent,Task,ScheduleWakeup,CronCreate,CronDelete,CronList,ReportFindings')
  })

  it('keeps each set behind its opt-out: built-in subagents on, or unused tools kept', () => {
    assert.strictEqual(disallowedOf({ claudeBuiltinSubagents: true }), 'ScheduleWakeup,CronCreate,CronDelete,CronList,ReportFindings')
    assert.strictEqual(disallowedOf({ claudePruneTools: false }), 'Agent,Task')
    assert.isNull(disallowedOf({ claudeBuiltinSubagents: true, claudePruneTools: false }))
  })

  it('turns nonessential traffic off by default and leaves it to the CLI when asked', () => {
    const diet = ClaudeCliPolicy.apply(claudeCodeProtocol, {})
    assert.deepStrictEqual(diet.environment, {
      ...claudeCodeProtocol.environment,
      ...ClaudeCliPolicy.detaching({}),
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    })
    assert.deepStrictEqual(ClaudeCliPolicy.apply(claudeCodeProtocol, { claudeNonessentialTraffic: true }).environment, {
      ...claudeCodeProtocol.environment,
      ...ClaudeCliPolicy.detaching({}),
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000',
    })
  })

  // Owner, 2026-12-23: a merge held a turn for over an hour, and the messages sent meanwhile stayed unread.
  it('moves a foreground command to the background after 30 s and lets it run as long as its session does', () => {
    const environmentOf = (options: Parameters<typeof ClaudeCliPolicy.apply>[1]) => {
      const environment = ClaudeCliPolicy.apply(claudeCodeProtocol, options).environment
      return [environment?.['CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS'], environment?.['BASH_DEFAULT_TIMEOUT_MS']]
    }
    assert.deepStrictEqual(environmentOf({}), ['30000', '14400000'])
    assert.deepStrictEqual(environmentOf({ claudeDetachAfterMs: 5_000, claudeBackgroundPinMs: 7_200_000 }), ['5000', '7200000'])
    assert.deepStrictEqual(environmentOf({ claudeDetachAfterMs: 0 }), [undefined, undefined], '0 leaves both to the CLI')
    assert.deepStrictEqual(
      environmentOf({ claudeBuiltinSubagents: true }),
      ['30000', undefined],
      'the CLI never moves a command of its own subagents, so their default timeout stays short',
    )
  })

  it('compacts against a 200k window unless the runtime names its own or the CLI default', () => {
    const windowOf = (options: Parameters<typeof ClaudeCliPolicy.apply>[1]) =>
      ClaudeCliPolicy.apply(claudeCodeProtocol, options).environment?.['CLAUDE_CODE_AUTO_COMPACT_WINDOW']
    assert.strictEqual(windowOf({}), '200000')
    assert.strictEqual(windowOf({ claudeCompactWindow: 300_000 }), '300000')
    assert.strictEqual(windowOf({ claudeCompactWindow: 'auto' }), 'auto')
  })

  it('gives one session another window over the runtime’s, in its environment and in what its context reports say', () => {
    const own = ClaudeCliPolicy.compactingAt(ClaudeCliPolicy.apply(claudeCodeProtocol, {}), 233_000)
    assert.strictEqual(own.environment?.['CLAUDE_CODE_AUTO_COMPACT_WINDOW'], '233000')
    const reported = eventsOf(own, {
      type: 'assistant',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 } },
    })
    assert.deepStrictEqual(reported[0], { _tag: 'Context', tokens: 100, window: 233_000, compactAt: 200_000 })
  })

  it('leaves another CLI protocol untouched', () => {
    assert.strictEqual(ClaudeCliPolicy.apply(codexProtocol, {}), codexProtocol)
  })
})

describe('the MCP gateway a CLI turn is handed', () => {
  const gateway = McpGatewayServers.for({ home: '/tmp/a home/.notrecode', host: { execPath: '/opt/notre/bin/notre', script: undefined } })

  it('is notrecode on stdio against this installation, serving a native agent’s catalog without the administration', () => {
    assert.deepStrictEqual(gateway, {
      name: 'notrecode',
      command: '/opt/notre/bin/notre',
      args: gateway.args,
      env: { NOTRECODE_HOME: '/tmp/a home/.notrecode' },
    })
    assert.deepStrictEqual(gateway.args.slice(0, 8), ['mcp', 'serve', '--expose', 'mcp.*', '--exclude', 'mcp.servers.*', '--exclude', 'mcp.approvals.*'])
  })

  // prompt-cache study 2026-12-18: listing all 783 tools put ~11k tokens of deferred names in every cached prefix.
  it('lists a small core of the most used tools, the rest one tools.search away', () => {
    const core = gateway.args.flatMap((arg, index) => (gateway.args[index - 1] === '--core' ? [arg] : []))
    assert.isAtLeast(core.length, 20)
    assert.isAtMost(core.length, 48)
    assert.includeMembers(core, ['agents.send', 'messages.list', 'threads.get', 'runs.get'])
    assert.notInclude(core, 'serve.restart')
  })

  it('runs the very CLI that serves the turn, never whichever `notre` is first on PATH', () => {
    // A source or bundle run is `node <entry>`: the PATH `notre` was another build in the 2026-12-07 quality session (no vision.look).
    const fromScript = McpGatewayServers.for({ home: '/h', host: { execPath: '/nix/node', script: '/repo/apps/cli/dist/main.mjs' } })
    assert.strictEqual(fromScript.command, '/nix/node')
    assert.deepStrictEqual(fromScript.args.slice(0, 3), ['/repo/apps/cli/dist/main.mjs', 'mcp', 'serve'])
  })

  it('goes in Claude Code’s --mcp-config, with its tools allowed, before the model and the session', () => {
    const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: 's1', fullAccess: false, model: 'claude-opus-4-1', mcpGateway: gateway })
    const at = args.indexOf('--mcp-config')
    assert.deepStrictEqual(JSON.parse(args[at + 1] ?? 'null'), {
      mcpServers: { notrecode: { type: 'stdio', command: gateway.command, args: gateway.args, env: gateway.env } },
    })
    assert.deepStrictEqual(args.slice(at + 2, at + 4), ['--allowedTools', 'mcp__notrecode'])
    assert.deepStrictEqual(args.slice(-4), ['--model', 'claude-opus-4-1', '--resume', 's1'])
  })

  it('goes in Codex’s -c mcp_servers overrides as TOML, before the model and the prompt', () => {
    const args = codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: 'gpt-5-codex', mcpGateway: gateway })
    assert.deepStrictEqual(args.slice(5, -3), [
      '-c',
      'mcp_servers.notrecode.command="/opt/notre/bin/notre"',
      '-c',
      `mcp_servers.notrecode.args=${JSON.stringify(gateway.args)}`,
      '-c',
      'mcp_servers.notrecode.env={ NOTRECODE_HOME = "/tmp/a home/.notrecode" }',
      '-c',
      'project_doc_max_bytes=131072',
    ])
    assert.deepStrictEqual(args.slice(-3), ['--model', 'gpt-5-codex', 'hi'])
  })

  it('adds nothing when the gateway is off or the turn runs on a worker', () => {
    assert.notInclude(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, mcpGateway: null }), '--mcp-config')
    assert.deepStrictEqual(
      codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }).filter(arg => arg.startsWith('mcp_servers.')),
      [],
      'no gateway override without a gateway',
    )
  })

  describe('over HTTP (`mcpGatewayTransport: http`)', () => {
    const overHttp = McpGatewayServers.for({ home: '/h', host: { execPath: '/opt/notre/bin/notre', script: undefined }, overHttp: true })
    const served = '{"schema":1,"pid":7,"url":"http://0.0.0.0:7340","safe":false}'
    const reached = McpGatewayServers.reach(overHttp, { served, project: '/repo', threadId: 't1', agent: 'claude-code' })

    it('is chosen at setup', () => {
      assert.strictEqual(overHttp.overHttp, true)
      assert.notProperty(gateway, 'overHttp')
    })

    it('reaches the recorded serve on loopback', () => {
      assert.strictEqual(reached.http?.url, 'http://127.0.0.1:7340/mcp')
    })

    it('stays on stdio when no serve recorded an address it can read', () => {
      assert.notProperty(McpGatewayServers.reach(overHttp, { served: undefined, project: '/repo', threadId: 't1', agent: 'claude-code' }), 'http')
      assert.notProperty(McpGatewayServers.reach(overHttp, { served: 'not json', project: '/repo', threadId: 't1', agent: 'claude-code' }), 'http')
      assert.notProperty(McpGatewayServers.reach(gateway, { served, project: '/repo', threadId: 't1', agent: 'claude-code' }), 'http')
    })

    it.effect('sends the password its keeper gave it, or else the running server’s, with the claim the stdio forwarder sends', () =>
      Effect.gen(function* () {
        const home = (yield* scratch).home
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${home}/secrets`, { recursive: true })
        yield* fs.makeDirectory(`${home}/servers`, { recursive: true })
        yield* fs.writeFileString(`${home}/secrets/SERVER_OWNER`, 'owner-token_1')
        // As `notre serve` writes it: no trailing newline, so a bare `read` reaches end of file and fails.
        const record = (pid: number) =>
          fs.writeFileString(`${home}/servers/served.json`, JSON.stringify({ schema: 3, pid, url: 'http://127.0.0.1:7340', password: 'server-password_1' }))
        yield* record((yield* Host).pid)
        const atHome = McpGatewayServers.reach(McpGatewayServers.for({ home, host: { execPath: '/opt/notre/bin/notre', script: undefined }, overHttp: true }), {
          served,
          project: '/repo',
          threadId: 't1',
          agent: 'claude-code',
        })
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const helper = (env: Record<string, string>) =>
          spawner.string(ChildProcess.make('/bin/sh', ['-c', atHome.http?.headersHelper ?? 'exit 1'], { env: { PATH: '/usr/bin:/bin', ...env } }))
        const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))
        assert.strictEqual(decode(yield* helper({ [mcpPassVariable]: 'keeper-pass' })).authorization, 'Bearer keeper-pass')
        const headers = decode(yield* helper({}))
        assert.strictEqual(headers.authorization, 'Bearer server-password_1')
        const core = gateway.args.flatMap((arg, index) => (gateway.args[index - 1] === '--core' ? [arg] : []))
        assert.deepStrictEqual(JSON.parse(decodeURIComponent(headers['x-notrecode-forwarded-caller'] ?? '')), {
          scope: { project: '/repo', thread: 't1' },
          agent: 'agent:claude-code',
          include: ['mcp.*'],
          exclude: ['mcp.servers.*', 'mcp.approvals.*'],
          core,
        })
        // Above every pid macOS and Linux give out: the record of a server that died.
        yield* record(2 ** 30)
        assert.strictEqual(yield* helper({}), '', 'nothing is sent to the port a dead server left')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    )

    it('goes in Claude Code’s --mcp-config as an http server, no process spawned', () => {
      const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, mcpGateway: reached })
      assert.deepStrictEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1] ?? 'null'), {
        mcpServers: { notrecode: { type: 'http', url: 'http://127.0.0.1:7340/mcp', headersHelper: reached.http?.headersHelper } },
      })
    })

    it('leaves Codex on stdio', () => {
      assert.deepStrictEqual(
        codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, mcpGateway: reached }),
        codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, mcpGateway: overHttp }),
      )
    })
  })
})

describe('the shell hook a CLI turn is handed', () => {
  const installation = {
    home: '/tmp/a home/.notrecode',
    host: { execPath: '/nix/node', script: '/repo/apps/cli/dist/main.mjs' },
    shellHook: true,
  }
  const gateway = McpGatewayServers.for(installation)
  const hookCommand = gateway.shellHook ?? ''

  it('posts to this installation’s serve, falls back to its CLI, and is the same command for every thread, so Codex trusts it once', () => {
    assert.strictEqual(McpGatewayServers.for(installation).shellHook, hookCommand)
    assert.isTrue(hookCommand.startsWith("/bin/sh -c 'h='\\''/tmp/a home/.notrecode'\\''\n"))
    assert.include(hookCommand, '/agent-runtimes/shell-hook')
    assert.include(hookCommand, 'NOTRECODE_HOME="$h" /nix/node /repo/apps/cli/dist/main.mjs agent-runtimes shell-hook)')
  })

  it('carries where a launch trusts it: every Codex home unless the setting narrows it to the homes notrecode made', () => {
    assert.isUndefined(gateway.shellHookTrust)
    assert.strictEqual(McpGatewayServers.for({ ...installation, shellHookTrust: 'notrecodeHomes' }).shellHookTrust, 'notrecodeHomes')
    assert.strictEqual(McpGatewayServers.for({ ...installation, shellHookTrust: 'notrecodeHomes' }).shellHook, hookCommand)
  })

  it('goes in a per-launch Claude Code --settings: Bash checked before it runs, its slot given back after', () => {
    const args = claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, mcpGateway: gateway })
    const settings = JSON.parse(args[args.indexOf('--settings') + 1] ?? 'null')
    // An argument list: Claude Code starts `/bin/sh` itself, without a shell around it.
    const hook = { type: 'command', command: '/bin/sh', args: ['-c', gateway.shellHookScript] }
    assert.deepStrictEqual(settings.hooks.PreToolUse, [{ matcher: 'Bash', hooks: [{ ...hook, onFailure: 'block' }] }])
    assert.deepStrictEqual(settings.hooks.PostToolUse, [{ matcher: 'Bash', hooks: [hook] }])
    assert.deepStrictEqual(settings.hooks.PostToolUseFailure, settings.hooks.PostToolUse)
  })

  it('goes in Codex’s -c hooks overrides as TOML', () => {
    const args = codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, mcpGateway: gateway })
    const handler = `[{ matcher = "Bash", hooks = [{ type = "command", command = ${JSON.stringify(hookCommand)} }] }]`
    assert.include(args, `hooks.PreToolUse=${handler}`)
    assert.include(args, `hooks.PostToolUse=${handler}`)
  })

  it('is left out when the shell hook is turned off', () => {
    const off = McpGatewayServers.for({ home: '/h', host: { execPath: '/opt/notre/bin/notre', script: undefined } })
    assert.notInclude(claudeCodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, mcpGateway: off }), '--settings')
    assert.isFalse(codexProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, mcpGateway: off }).some(arg => arg.startsWith('hooks.')))
  })
})

describe('the summary a Claude Code compaction is held to', () => {
  const installation = { home: '/tmp/a home/.notrecode', host: { execPath: '/nix/node', script: '/repo/apps/cli/dist/main.mjs' }, shellHook: true }
  const gateway = McpGatewayServers.for(installation)
  const turn = { prompt: 'hi', sessionId: null, fullAccess: false, mcpGateway: gateway, onlyReads: { shell: null } } as const
  const settingsOf = (args: ReadonlyArray<string>) => JSON.parse(args[args.indexOf('--settings') + 1] ?? 'null')

  it('one --settings holds the PreCompact hook beside the shell guard’s and the reading hold’s, and the text names the words', () => {
    const args = claudeCodeProtocol.args({ ...turn, summaryWords: 800 })
    assert.strictEqual(args.filter(arg => arg === '--settings').length, 1, 'the CLI reads only the last --settings')
    const settings = settingsOf(args)
    const plain = claudeCodeProtocol.args(turn)
    const withoutSummary = settingsOf(plain)
    assert.deepStrictEqual(settings.hooks.PreToolUse, withoutSummary.hooks.PreToolUse, 'the shell guard is unchanged')
    assert.deepStrictEqual(settings.hooks.PostToolUse, withoutSummary.hooks.PostToolUse)
    assert.deepStrictEqual(settings.hooks.PreCompact.length, 1)
    assert.isUndefined(settings.hooks.PreCompact[0].matcher, 'no matcher: manual and automatic compactions')
    const hook = settings.hooks.PreCompact[0].hooks[0]
    assert.strictEqual(hook.command, '/bin/sh')
    assert.deepStrictEqual(hook.args.slice(0, 3), ['-c', 'printf %s "$1"', 'sh'])
    assert.include(hook.args[3], 'about 800 words')
    assert.include(hook.args[3], 'Only the person gives permission')
    assert.isUndefined(hook.onFailure, 'a failing hook never stops a compaction')
  })

  it('unset and 0 leave the arguments as they are today, with and without other hooks', () => {
    const bare = { prompt: 'hi', sessionId: null, fullAccess: false }
    for (const input of [bare, turn]) {
      const today = claudeCodeProtocol.args(input)
      assert.deepStrictEqual(claudeCodeProtocol.args({ ...input, summaryWords: 0 }), today)
    }
  })

  it.effect('the hook prints its text exactly, through a real /bin/sh, whatever the text holds', () =>
    Effect.gen(function* () {
      const settings = settingsOf(claudeCodeProtocol.args({ ...turn, summaryWords: 800 }))
      const hook = settings.hooks.PreCompact[0].hooks[0]
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const run = (text: string) =>
        spawner.string(ChildProcess.make(hook.command, [hook.args[0], hook.args[1], hook.args[2], text], { env: { PATH: '/usr/bin:/bin' } }))
      assert.strictEqual(yield* run(hook.args[3]), hook.args[3])
      const tricky = 'a "quoted" $HOME \\ back\\slash `tick` \'single\''
      assert.strictEqual(yield* run(tricky), tricky)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

/** Provides a plugin's services from the test entry point, as an entry point does at boot. */
const withServices = <R, Provided>(plugin: Plugin<R>, services: Layer.Layer<Provided>): Plugin<Exclude<R, Provided>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** Registers the operation the runtimes append to; `@notrecode/ai-accounts` does this in a real installation. */
const versionTargetsPlugin = definePlugin({
  id: 'test-version-targets',
  version: '1',
  operations: [harnessVersionTargets],
  setup: Effect.succeed([contribute(harnessVersionTargets).impl({ name: 'targets', run: () => Effect.succeed([]) })]),
})

const isUnknownProtocol = (
  value: unknown,
): value is { readonly _tag: 'UnknownProtocol'; readonly protocol: string; readonly known: ReadonlyArray<string>; readonly hint: string } =>
  typeof value === 'object' && value !== null && '_tag' in value && value._tag === 'UnknownProtocol'

describe('the protocols a boot resolves', () => {
  it.effect(
    'a provider adds a protocol through the layer, and an unknown id still fails by name',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const runtime = externalAgentPlugin({ id: 'fake-cli', description: 'A CLI this repository does not ship.', protocol: 'fake-cli' })
        const targets = yield* session(
          {
            ...dirs,
            mode: 'claude',
            plugins: [withServices(runtime, Layer.merge(NodeServices.layer, withProtocols([fakeProtocol]))), versionTargetsPlugin],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            return yield* kernel.invoke(harnessVersionTargets, {})
          }),
        )
        assert.deepStrictEqual(
          targets.find(target => target.agent === 'fake-cli'),
          {
            agent: 'fake-cli',
            protocol: 'fake-cli',
            binary: 'fake-cli',
            args: [],
          },
        )
        // Only the one protocol came through the layer: the built-ins the provider never mentioned still resolve.
        assert.isTrue(targets.some(target => target.agent === 'claude-code'))

        const unknown = externalAgentPlugin({ id: 'nope-cli', description: 'Names a protocol no boot resolves.', protocol: 'nope' })
        const failure = yield* Effect.flip(Effect.scoped(unknown.setup).pipe(Effect.provideServiceEffect(EventBus, EventBuses.inProcess())))
        assert.isTrue(isUnknownProtocol(failure), `expected an UnknownProtocol, got ${String(failure)}`)
        if (!isUnknownProtocol(failure)) return
        assert.strictEqual(failure.protocol, 'nope')
        // The alternatives it names are the built-ins, so a provider that adds none keeps today's ids and its hint.
        assert.deepStrictEqual(failure.known, ['claude-code', 'codex', 'codex-app-server', 'opencode', 'copilot', 'vibe', 'pi', 'antigravity'])
        assert.include(failure.hint, 'claude-code')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // It boots a whole kernel and its SQLite database: 4.6 s on build-box at load 24 (2026-12-09), past the 5 s unit
    // default under any more load, so it takes the harness's boot budget, not a hang's.
    spawns(0),
  )
})
