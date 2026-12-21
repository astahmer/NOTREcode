import { assert, describe, it } from '@effect/vitest'
import { Option, type Schema } from 'effect'
import { gatewayCalls } from '../src/gateway-calls.ts'
import { claudeCodeProtocol, codexProtocol } from '../src/index.ts'

const eventsOf = (protocol: typeof claudeCodeProtocol, line: typeof Schema.Json.Type) => {
  const parsed = protocol.parseLine(JSON.stringify(line))
  assert.isTrue(Option.isSome(parsed), `expected ${JSON.stringify(line)} to be recognized`)
  return Option.isSome(parsed) ? parsed.value : []
}

const slice = { output: '/w/plate.gcode.3mf', time: '29m 12s', grams: 14.31 }

describe('calls through the notrecode gateway', () => {
  it('records a Claude Code call under its operation, with the operation’s answer (claude 2.1.314, as a thread kept it)', () => {
    const turn = gatewayCalls('notrecode')
    const call = eventsOf(claudeCodeProtocol, {
      type: 'assistant',
      session_id: 's1',
      message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'mcp__notrecode__print3d_slice', input: { path: 'part.stl' } }] },
    }).map(turn)
    const result = eventsOf(claudeCodeProtocol, {
      type: 'user',
      session_id: 's1',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: JSON.stringify(slice, null, 2) }] },
    }).map(turn)
    assert.deepStrictEqual(call, [{ _tag: 'ToolCall', callId: 'toolu_1', tool: 'print3d.slice', input: { path: 'part.stl' } }])
    assert.deepStrictEqual(result, [{ _tag: 'ToolResult', callId: 'toolu_1', output: slice, isError: false }])
  })

  it('reads a Codex MCP call’s structured answer, and keeps a failure as the CLI reported it', () => {
    const turn = gatewayCalls('notrecode')
    const item = { id: 'item_1', type: 'mcp_tool_call', server: 'notrecode', tool: 'print3d.models', arguments: { path: 'a.stl' } }
    const ok = eventsOf(codexProtocol, {
      type: 'item.completed',
      item: { ...item, result: { content: [{ type: 'text', text: '{}' }], structured_content: { triangles: 12 } }, error: null, status: 'completed' },
    }).map(turn)
    assert.deepInclude(ok[0] ?? {}, { tool: 'print3d.models' })
    assert.deepInclude(ok[1] ?? {}, { output: { triangles: 12 }, isError: false })
    const failed = eventsOf(codexProtocol, {
      type: 'item.completed',
      item: { ...item, id: 'item_2', result: null, error: { message: 'boom' }, status: 'failed' },
    }).map(turn)
    assert.deepInclude(failed[1] ?? {}, { output: { result: null, error: { message: 'boom' }, status: 'failed' }, isError: true })
  })

  it('leaves the CLI’s own tools, other servers and a mangled configured-server tool as named', () => {
    const turn = gatewayCalls('notrecode')
    const named = ['Bash', 'mcp__github__create_issue', 'mcp__notrecode__mcp_github_create_issue'].map(tool =>
      turn({ _tag: 'ToolCall', callId: tool, tool, input: null }),
    )
    assert.deepStrictEqual(
      named.map(event => (event._tag === 'ToolCall' ? event.tool : '')),
      ['Bash', 'mcp__github__create_issue', 'mcp__notrecode__mcp_github_create_issue'],
    )
    const answer = { _tag: 'ToolResult', callId: 'Bash', output: { text: '{"a":1}' }, isError: false } as const
    assert.deepStrictEqual(turn(answer), answer, 'a result of a call that did not go through the gateway is not reread')
    const off = gatewayCalls(undefined)
    assert.deepInclude(off({ _tag: 'ToolCall', callId: 'c', tool: 'mcp__notrecode__print3d_slice', input: null }), { tool: 'mcp__notrecode__print3d_slice' })
  })
})
