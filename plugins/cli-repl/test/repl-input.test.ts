import { assert, describe, it } from '@effect/vitest'
import { agentInterrupt, agentSteer, agentsList } from '@notrecode/agent-loop/contracts'
import { agentContext } from '@notrecode/agent-loop/context'
import { agentMode, agentPlanApprove } from '@notrecode/agent-loop/modes'
import { modelsList } from '@notrecode/models/contracts'
import { runsApprove, runsGet, runsReject } from '@notrecode/runs/contracts'
import { runtimeInfo } from '@notrecode/runtime/runtime-operations'
import { messagesList, threadsCreate, threadsDiff, threadsExport, threadsGet, threadsList, threadsTree } from '@notrecode/threads/contracts'
import { cliReplBuiltin } from '../src/builtin.ts'
import { replCommands } from '../src/repl-commands.ts'
import { ReplInput } from '../src/repl-loop.ts'

describe('REPL input', () => {
  it('requires the tools plugin for file mentions and shell commands by its registered id', () => {
    assert.include(cliReplBuiltin.manifest.requires.plugins, 'tools')
    assert.notInclude(cliReplBuiltin.manifest.requires.plugins, 'tools-core')
  })

  it('a line typed while a turn runs steers it: plain text at the next step, /now at once, other commands wait', () => {
    assert.deepStrictEqual(ReplInput.steerLine('  also run the tests '), { mode: 'next-step', text: 'also run the tests' })
    assert.deepStrictEqual(ReplInput.steerLine('/now stop, use pnpm'), { mode: 'now', text: 'stop, use pnpm' })
    assert.strictEqual(ReplInput.steerLine('/status'), undefined)
    assert.strictEqual(ReplInput.steerLine('!ls'), undefined)
    assert.strictEqual(ReplInput.steerLine('   '), undefined)
  })

  it('splits slash arguments like a shell with simple quotes', () => {
    assert.deepStrictEqual(ReplInput.splitWords(`ops run threads.create '{"title":"a b"}'`), ['ops', 'run', 'threads.create', '{"title":"a b"}'])
    assert.deepStrictEqual(ReplInput.splitWords('reject "too risky now"'), ['reject', 'too risky now'])
  })
})

describe('REPL slash table', () => {
  it('every slash command maps to contract operations or a documented local action', () => {
    const contracts = [
      agentContext,
      agentInterrupt,
      agentMode,
      agentPlanApprove,
      agentSteer,
      agentsList,
      messagesList,
      modelsList,
      runsApprove,
      runsGet,
      runsReject,
      runtimeInfo,
      threadsCreate,
      threadsDiff,
      threadsGet,
      threadsExport,
      threadsList,
      threadsTree,
    ]
    // The operations the new commands call through the plugin contracts they do not import at boot.
    const registered = new Set([
      ...contracts.map(operation => operation.id),
      'agentPresets.list',
      'approvals.getMode',
      'hooks.list',
      'installation.doctor',
      'instructions.list',
      'models.route.get',
      'models.route.set',
      'policies.list',
    ])
    for (const command of replCommands) {
      if (command.target.kind === 'local') assert.isAbove(command.target.action.length, 0, `/${command.name} documents its local action`)
      if (command.target.kind === 'operations') {
        assert.isAbove(command.target.operations.length, 0, `/${command.name}`)
        for (const id of command.target.operations) assert.isTrue(registered.has(id), `/${command.name} calls ${id}, which no contract declares`)
      }
    }
  })
})
