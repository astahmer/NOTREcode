import { assert, describe, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import { LeftoverWork } from '../src/leftover-work.ts'
import { antigravityProtocol } from '../src/index.ts'

/** Lines Antigravity CLI 1.5.32 wrote for `agy -p --output-format stream-json` (tool lists shortened). */
const eventsOf = (line: typeof Schema.Json.Type) => {
  const parsed = antigravityProtocol.parseLine(JSON.stringify(line))
  assert.isTrue(Option.isSome(parsed), `expected ${JSON.stringify(line)} to be recognized`)
  return Option.isSome(parsed) ? parsed.value : []
}

const conversation = 'c0173dd9-5b30-4edc-9e04-7f1230320a4b'
const step = (fields: Record<string, typeof Schema.Json.Type>) => ({ event: 'step_update', step_update: { conversation_id: conversation, ...fields } })
const zero = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }

describe('agy arguments', () => {
  it('passes the prompt as the --print value so a leading dash stays a prompt', () => {
    assert.deepStrictEqual(antigravityProtocol.args({ prompt: '-x', sessionId: null, fullAccess: false }), ['--print=-x', '--output-format', 'stream-json'])
  })

  it('names the model, the effort, the extra directories and the conversation to resume', () => {
    const args = antigravityProtocol.args({
      prompt: 'hi',
      sessionId: conversation,
      fullAccess: false,
      model: 'gemini-4-neon-high',
      effort: 'high',
      directories: ['/a', '/b'],
    })
    assert.deepStrictEqual(args.slice(4), [
      '--model',
      'gemini-4-neon',
      '--effort',
      'high',
      '--add-dir',
      '/a',
      '--add-dir',
      '/b',
      '--conversation',
      conversation,
    ])
  })

  it('a chosen effort replaces the one the model id names, which agy would refuse as a conflict', () => {
    const turn = { prompt: 'hi', sessionId: null, fullAccess: false, model: 'claude-opus-5-5-medium' }
    assert.deepStrictEqual(antigravityProtocol.args({ ...turn, effort: 'low' }).slice(4), ['--model', 'claude-opus-5-5', '--effort', 'low'])
    assert.deepStrictEqual(antigravityProtocol.args(turn).slice(4), ['--model', 'claude-opus-5-5-medium'])
  })

  it('passes no effort to an orchestrator, which agy refuses one for', () => {
    const turn = { prompt: 'hi', sessionId: null, fullAccess: false, effort: 'high' as const }
    for (const model of ['gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon'])
      assert.deepStrictEqual(antigravityProtocol.args({ ...turn, model }).slice(4), ['--model', model])
  })

  it('skips the permission check only on a full-access thread', () => {
    assert.include(antigravityProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: true }), '--dangerously-skip-permissions')
    assert.notInclude(antigravityProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--dangerously-skip-permissions')
  })
})

describe('agy --output-format stream-json', () => {
  it('reads the conversation from init, and the model when --model chose one', () => {
    assert.deepStrictEqual(
      eventsOf({ event: 'init', conversation_id: conversation, init: { cwd: '/tmp', tools: ['run_command'], permission_mode: 'always-proceed' } }),
      [{ _tag: 'Session', sessionId: conversation }],
    )
    assert.deepStrictEqual(
      eventsOf({ event: 'init', conversation_id: conversation, init: { model: 'claude-sonnet-5-5-low', cwd: '/tmp', permission_mode: 'always-proceed' } }),
      [
        { _tag: 'Session', sessionId: conversation },
        { _tag: 'Model', model: 'claude-sonnet-5-5-low' },
      ],
    )
  })

  it('turns a tool step into a call when it starts and a result when it ends', () => {
    const tool = { name: 'run_command', parameters: { CommandLine: 'echo hi' } }
    assert.deepStrictEqual(eventsOf(step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: tool })), [
      { _tag: 'ToolCall', callId: `${conversation}#2`, tool: 'run_command', input: { CommandLine: 'echo hi' } },
    ])
    assert.deepStrictEqual(
      eventsOf(
        step({
          step_index: 2,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          duration_seconds: 0.44,
          tool_info: { ...tool, output: 'Command exited with code 0.\n\nCommand output:\nhi\r\n' },
        }),
      ),
      [
        {
          _tag: 'ToolResult',
          callId: `${conversation}#2`,
          output: { output: 'Command exited with code 0.\n\nCommand output:\nhi\r\n', error: null },
          isError: false,
        },
      ],
    )
  })

  it('keeps a denied tool as an error result', () => {
    const denied = 'permission check failed for write_file "/tmp/x.txt": user denied permission for write_file(/private/tmp/x.txt)'
    assert.deepStrictEqual(
      eventsOf(
        step({
          step_index: 3,
          state: 'ERROR',
          step_type: 'tool',
          tool_name: 'write_file',
          tool_info: { name: 'write_file', parameters: { Path: '/tmp/x.txt' }, error: { type: 'TOOL_ERROR', message: denied } },
        }),
      ),
      [{ _tag: 'ToolResult', callId: `${conversation}#3`, output: { output: null, error: denied }, isError: true }],
    )
  })

  it('posts nothing for the streamed text pieces, the input echo and the model steps', () => {
    assert.deepStrictEqual(eventsOf(step({ step_index: 0, state: 'DONE', step_type: 'user_input' })), [])
    assert.deepStrictEqual(eventsOf(step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Before the t' })), [])
    assert.deepStrictEqual(eventsOf(step({ step_index: 6, state: 'DONE', step_type: 'system_message', duration_seconds: 0.0003 })), [])
  })

  it('answers with the whole response and counts cache reads as input and thinking as output', () => {
    assert.deepStrictEqual(
      eventsOf({
        event: 'result',
        result: {
          conversation_id: conversation,
          status: 'SUCCESS',
          response: 'Before the tool.\nAfter the tool.\n',
          duration_seconds: 3.9,
          num_turns: 1,
          usage: { input_tokens: 28811, output_tokens: 130, thinking_tokens: 12, cache_read_tokens: 28030, total_tokens: 28941 },
        },
      }),
      [
        { _tag: 'Text', text: 'Before the tool.\nAfter the tool.\n' },
        { _tag: 'Usage', provider: 'antigravity', model: null, inputTokens: 56841, outputTokens: 142, cachedTokens: 28030, costMicros: 0 },
      ],
    )
  })

  it('fails with the CLI error, so quota and a lost conversation stay recognizable', () => {
    assert.deepStrictEqual(
      eventsOf({
        event: 'result',
        result: {
          conversation_id: conversation,
          status: 'ERROR',
          response: '',
          error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 26h21m26s.',
          duration_seconds: 0,
          num_turns: 1,
          usage: zero,
          finished_reason: 'error',
        },
      }),
      [{ _tag: 'Failure', message: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 26h21m26s.' }],
    )
    assert.deepStrictEqual(
      eventsOf({
        event: 'result',
        result: {
          conversation_id: '0000',
          status: 'ERROR',
          response: '',
          error: 'conversation "0000" not found',
          num_turns: 0,
          usage: zero,
          finished_reason: 'error',
        },
      }),
      [{ _tag: 'Failure', message: 'conversation "0000" not found' }],
    )
  })

  it('fails a turn that ended with no answer because headless agy denied a tool', () => {
    assert.deepStrictEqual(
      eventsOf({
        event: 'result',
        result: {
          conversation_id: conversation,
          status: 'SUCCESS',
          response: '',
          num_turns: 1,
          usage: { input_tokens: 19426, output_tokens: 204, thinking_tokens: 131, cache_read_tokens: 0, total_tokens: 19630 },
          denied_actions: [{ action: 'write_file', display_name: 'Edit' }],
        },
      }).filter(event => event._tag === 'Failure'),
      [{ _tag: 'Failure', message: 'permission denied: headless agy cannot ask before write_file' }],
    )
  })

  it('reads the keeper’s own lines about a command left running: the wait, then why the turn was stopped', () => {
    assert.deepStrictEqual(antigravityProtocol.parseLine(LeftoverWork.waiting), Option.some([{ _tag: 'Leftover' }]))
    const [stopped] = Option.getOrElse(antigravityProtocol.parseLine(LeftoverWork.stopped(1_800_000)), () => [])
    assert.strictEqual(stopped?._tag, 'Failure')
    assert.include(stopped?._tag === 'Failure' ? stopped.message : '', 'held its answer back for 30m')
  })

  it('marks the result line as the turn answer and ignores what is not JSON', () => {
    assert.isTrue(antigravityProtocol.resultLine?.(JSON.stringify({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS' } })))
    assert.isFalse(antigravityProtocol.resultLine?.(JSON.stringify(step({ step_index: 0, state: 'DONE', step_type: 'user_input' }))))
    assert.isTrue(Option.isNone(antigravityProtocol.parseLine('error: conversation not found')))
  })
})
