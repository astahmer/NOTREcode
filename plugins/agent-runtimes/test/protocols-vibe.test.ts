import { assert, describe, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { vibeDefaultModel, vibeProtocol } from '../src/index.ts'

/**
 * Recorded line shapes: Vibe 3.x `--output streaming` writes one completed history entry per line
 * (`vibe/cli-rust/src/headless_output.rs`, `server/types.rs`: message, reasoning, effect, callback, checkpoint, notice).
 */
const eventsOf = (line: typeof Schema.Json.Type) => {
  const parsed = vibeProtocol.parseLine(JSON.stringify(line))
  assert.isTrue(Option.isSome(parsed), `expected ${JSON.stringify(line)} to be recognized`)
  return Option.isSome(parsed) ? parsed.value : []
}

const failureTextOf = (events: ReadonlyArray<ExternalEvent>) => events.flatMap(event => (event._tag === 'Failure' ? [event.message] : [])).join('')

describe('vibe --output streaming', () => {
  it('turns an assistant message entry into its text blocks', () => {
    const assistantText = (value: string) => ({
      type: 'message',
      id: 'msg-1',
      role: 'assistant',
      content: [{ type: 'text', text: value }],
      generationStatus: 'completed',
      turnId: 'turn-1',
    })
    assert.deepStrictEqual(eventsOf(assistantText('ok')), [{ _tag: 'Text', text: 'ok' }])
    assert.deepStrictEqual(
      eventsOf({
        type: 'message',
        id: 'msg-2',
        role: 'assistant',
        content: [
          { type: 'text', text: 'one' },
          { type: 'text', text: 'two' },
        ],
      }),
      [
        { _tag: 'Text', text: 'one' },
        { _tag: 'Text', text: 'two' },
      ],
    )
    // A message without a role is the model's own answer: Vibe's server defaults the role to assistant.
    assert.deepStrictEqual(eventsOf({ type: 'message', id: 'msg-3', content: [{ type: 'text', text: 'ok' }] }), [{ _tag: 'Text', text: 'ok' }])
  })

  it('drops the user entry that echoes the prompt, which the thread already holds', () => {
    assert.deepStrictEqual(eventsOf({ type: 'message', id: 'user-1', role: 'user', source: 'start', content: [{ type: 'text', text: 'read the readme' }] }), [])
  })

  it('turns a reasoning entry into reasoning', () => {
    assert.deepStrictEqual(eventsOf({ type: 'reasoning', id: 'rs-1', text: 'weighing the request' }), [{ _tag: 'Reasoning', text: 'weighing the request' }])
  })

  it('turns a completed effect into the call and its result, keyed by the model call id', () => {
    assert.deepStrictEqual(
      eventsOf({
        type: 'effect',
        id: 'eff-1',
        generationStatus: 'completed',
        toolCallId: 'call-1',
        detail: { kind: 'tool', toolName: 'bash', input: { command: 'ls' } },
        state: { status: 'completed', output: { stdout: 'README.md' }, outputText: 'README.md', display: { success: true, verb: 'Ran', message: 'ls' } },
      }),
      [
        { _tag: 'ToolCall', callId: 'call-1', tool: 'bash', input: { command: 'ls' } },
        { _tag: 'ToolResult', callId: 'call-1', output: { output: { stdout: 'README.md' }, error: null }, isError: false },
      ],
    )
    // A streamed call's output may only exist as text; the entry id stands in when the call id is absent.
    assert.deepStrictEqual(eventsOf({ type: 'effect', id: 'eff-2', detail: { toolName: 'bash' }, state: { status: 'completed', outputText: 'partial\n' } }), [
      { _tag: 'ToolCall', callId: 'eff-2', tool: 'bash', input: null },
      { _tag: 'ToolResult', callId: 'eff-2', output: { output: 'partial\n', error: null }, isError: false },
    ])
  })

  it('marks a failed effect as an error result carrying the server message', () => {
    assert.deepStrictEqual(
      eventsOf({
        type: 'effect',
        id: 'eff-3',
        toolCallId: 'call-2',
        detail: { toolName: 'bash', input: { command: 'false' } },
        state: { status: 'failed', error: { message: 'exit 1' } },
      }),
      [
        { _tag: 'ToolCall', callId: 'call-2', tool: 'bash', input: { command: 'false' } },
        { _tag: 'ToolResult', callId: 'call-2', output: { output: null, error: 'exit 1' }, isError: true },
      ],
    )
    // A display can report failure without a status, and an effect without a tool name still posts (its kind names it).
    assert.deepStrictEqual(eventsOf({ type: 'effect', id: 'eff-4', detail: { kind: 'subagent' }, state: { display: { success: false } } }).at(0), {
      _tag: 'ToolCall',
      callId: 'eff-4',
      tool: 'subagent',
      input: null,
    })
  })

  it('recognizes and drops the entries the thread has no place for', () => {
    assert.deepStrictEqual(eventsOf({ type: 'callback', id: 'cb-1', title: 'Approve: bash' }), [])
    assert.deepStrictEqual(eventsOf({ type: 'checkpoint', id: 'cp-1', kind: 'compaction' }), [])
    assert.deepStrictEqual(eventsOf({ type: 'notice', id: 'n-1', text: 'compacted' }), [])
  })

  it('ignores lines that are not JSON, not an entry, or Vibe 1.0.4 message dumps', () => {
    assert.isTrue(Option.isNone(vibeProtocol.parseLine('Warning: update available')))
    assert.isTrue(Option.isNone(vibeProtocol.parseLine('')))
    assert.isTrue(Option.isNone(vibeProtocol.parseLine('{"id":"x"}')))
    // 1.0.4 (the C0 recording) streams its own message class, not history entries: role/content/tool_calls, no type.
    assert.isTrue(Option.isNone(vibeProtocol.parseLine(JSON.stringify({ role: 'assistant', content: 'ok', tool_calls: null, name: null, tool_call_id: null }))))
  })

  it('puts the prompt in the arguments, streams, and writes its report to the directory it is given', () => {
    assert.deepStrictEqual(vibeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: null, exportDir: '/tmp/report' }), [
      '-p',
      'hi',
      '--output',
      'streaming',
      '--output-dir',
      '/tmp/report',
      '--model',
      vibeDefaultModel,
    ])
    // Without a report directory (a remote worker) the turn still runs its stream.
    assert.deepStrictEqual(vibeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: null, exportDir: null }), [
      '-p',
      'hi',
      '--output',
      'streaming',
      '--model',
      vibeDefaultModel,
    ])
    assert.isNull(vibeProtocol.stdin('hi'))
  })

  it('asks for the reasoning level on a new session only, `off` by that name', () => {
    const argsWith = (sessionId: string | null, effort: 'off' | 'max') =>
      vibeProtocol.args({ prompt: 'hi', sessionId, fullAccess: false, model: 'zai-glm-5-3', effort, exportDir: null })
    assert.deepStrictEqual(argsWith(null, 'max').slice(-4), ['--model', 'zai-glm-5-3', '--thinking', 'max'])
    assert.deepStrictEqual(argsWith(null, 'off').slice(-2), ['--thinking', 'off'])
    assert.notInclude(argsWith('vibe-sess-1', 'max'), '--thinking', 'a resumed session keeps its level')
  })

  it('asks for the configured model, and never for one on a resumed session', () => {
    assert.include(vibeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: 'zai-glm-5-3', exportDir: null }), 'zai-glm-5-3')
    // Vibe refuses `--model` on a resumed session ("only applies to a new session"): it keeps the model it already ran.
    assert.deepStrictEqual(vibeProtocol.args({ prompt: 'hi', sessionId: 'vibe-sess-1', fullAccess: false, model: 'zai-glm-5-3', exportDir: null }), [
      '-p',
      'hi',
      '--output',
      'streaming',
      '--resume',
      'vibe-sess-1',
    ])
  })

  it('approves every tool (--auto-approve) only when the thread approval mode is full-access', () => {
    assert.notInclude(vibeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: null, exportDir: null }), '--auto-approve')
    assert.include(vibeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: true, model: null, exportDir: null }), '--auto-approve')
  })

  it('trusts the directory it runs in (--trust) only when the turn says its own trust list cannot know it', () => {
    // A remote turn runs in a worker run directory, which no trust list on that machine names: without --trust Vibe
    // ignores the project's AGENTS.md there. A local turn keeps the user's own trust decision.
    assert.include(vibeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: null, exportDir: null, trustWorkspace: true }), '--trust')
    assert.notInclude(vibeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: null, exportDir: null }), '--trust')
    assert.notInclude(vibeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: null, exportDir: null, trustWorkspace: false }), '--trust')
  })

  it('reads the session, the usage and the cost the stream cannot carry from export.json', () => {
    assert.deepStrictEqual(
      vibeProtocol.report?.read({
        schema_version: 1,
        vibe_version: '3.1.5',
        exit_code: 0,
        outcome: 'finished',
        session_id: 'vibe-sess-1',
        usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10, total_tokens: 120 },
        cost_usd: 0.0012,
        error: null,
      }),
      [
        { _tag: 'Session', sessionId: 'vibe-sess-1' },
        { _tag: 'Usage', provider: 'vibe', model: null, inputTokens: 100, outputTokens: 20, cachedTokens: 10, costMicros: 1200 },
      ],
    )
    // A run that failed before answering still names its session and adds the failure the run reason carries.
    const failed =
      vibeProtocol.report?.read({
        schema_version: 1,
        vibe_version: '3.1.5',
        exit_code: 2,
        outcome: 'infrastructure_failure',
        session_id: 'vibe-sess-1',
        usage: null,
        cost_usd: null,
        error: { message: 'You have reached your usage limit.', code: 'usage_limit' },
      }) ?? []
    assert.deepStrictEqual(failed, [
      { _tag: 'Session', sessionId: 'vibe-sess-1' },
      { _tag: 'Failure', message: 'You have reached your usage limit.' },
    ])
    assert.match(failureTextOf(failed), /usage limit/i)
  })

  it('keeps what a partial report names and drops the rest', () => {
    // A silent outcome (terminated, aborted) has no error to post.
    assert.deepStrictEqual(vibeProtocol.report?.read({ outcome: 'terminated', exit_code: 3, session_id: 'vibe-sess-1' }), [
      { _tag: 'Session', sessionId: 'vibe-sess-1' },
    ])
    // A run that spent no tokens records no usage, and a report with no session names none.
    assert.deepStrictEqual(
      vibeProtocol.report?.read({
        outcome: 'usage_error',
        exit_code: 1,
        usage: { input_tokens: 0, output_tokens: 0 },
        error: { message: 'unknown model alias' },
      }),
      [{ _tag: 'Failure', message: 'unknown model alias' }],
    )
    assert.deepStrictEqual(vibeProtocol.report?.read({}), [])
  })

  it('tells a report that finished its turn from one a stop cut short', () => {
    // The distinction a lost receipt settles on: only a turn Vibe ran to its end is proof it answered.
    assert.isTrue(vibeProtocol.report?.finished?.({ outcome: 'finished', exit_code: 0, session_id: 'vibe-sess-1' }))
    assert.isFalse(vibeProtocol.report?.finished?.({ outcome: 'terminated', exit_code: 3 }))
    assert.isFalse(vibeProtocol.report?.finished?.({ outcome: 'infrastructure_failure', exit_code: 2 }))
    // A report from a version that names no outcome proves nothing about how its turn ended.
    assert.isFalse(vibeProtocol.report?.finished?.({ session_id: 'vibe-sess-1' }))
    assert.isFalse(vibeProtocol.report?.finished?.('not a report'))
  })

  it('names the model override in its failure hint, so a rejected alias has a way back', () => {
    // The runtime asks for a model by default: a catalog that does not know it exits 1, and the hint must say how to swap it.
    assert.include(vibeProtocol.failureHint ?? '', '{ model: "<alias>" }')
  })

  it('resolves its own CLI name and default model', () => {
    assert.strictEqual(vibeProtocol.binary, 'vibe')
    assert.strictEqual(vibeProtocol.defaultModel, 'deepseek-v4-1-flash-1017')
    assert.strictEqual(vibeProtocol.report?.flag, '--output-dir')
    assert.strictEqual(vibeProtocol.report?.file, 'export.json')
  })
})
