import { assert, describe, it } from '@effect/vitest'
import { codemodeRunId } from '@notrecode/runtime-contracts/codemode-turn'
import { planningNote, planningNoteInProgram } from '../src/reading-hold.ts'
import { McpGatewayServers } from '../src/mcp-gateway.ts'

const gateway = McpGatewayServers.for({ home: '/home/notre', host: { execPath: '/opt/notre/bin/notre', script: undefined } })

describe('the MCP gateway a code-mode turn lists', () => {
  it('leaves the gateway byte for byte the same when code mode is off', () => {
    const off = McpGatewayServers.forTurn(gateway, { threadId: 't1', agent: 'claude-code', runId: 'r1' })
    const explicit = McpGatewayServers.forTurn(gateway, { threadId: 't1', agent: 'claude-code', runId: 'r1', codeMode: false })
    assert.deepStrictEqual(off, explicit)
    assert.isUndefined(off.only)
  })

  it('asks for a list holding only codemode.run through the stdio flags and the HTTP claim', () => {
    const on = McpGatewayServers.forTurn(gateway, { threadId: 't1', agent: 'claude-code', runId: 'r1', codeMode: true })
    assert.deepStrictEqual(on.only, [codemodeRunId])
    assert.deepStrictEqual(on.args.slice(-2), ['--only', codemodeRunId])
    assert.deepStrictEqual(on.args.slice(0, gateway.args.length), gateway.args)

    const overHttp = { ...gateway, overHttp: true }
    const perTurn = McpGatewayServers.forTurn(overHttp, { threadId: 't1', agent: 'claude-code', runId: 'r1', codeMode: true })
    const reached = McpGatewayServers.reach(perTurn, {
      served: JSON.stringify({ url: 'http://127.0.0.1:7341' }),
      project: '/work',
      threadId: 't1',
      agent: 'claude-code',
    })
    assert.isDefined(reached.http)
    assert.include(reached.http?.headersHelper ?? '', encodeURIComponent('"only":["codemode.run"]'))
  })

  it('the plan note names the two calls inside a program for a code-mode turn', () => {
    assert.include(planningNoteInProgram, 'tools.questions.ask')
    assert.include(planningNoteInProgram, 'tools.todos.write')
    assert.notInclude(planningNote, 'tools.questions.ask')
  })
})
