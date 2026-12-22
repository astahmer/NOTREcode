import { assert, describe, it } from '@effect/vitest'
import { agentExternalCli } from '@notrecode/agent-runtime-contracts/cli'
import { Effect } from 'effect'
import { accountsKernel } from './harness.ts'

/**
 * `cli.<kind>.binary` is the one setting for the CLI of a kind: the account reads run it, and the runtime asks for it
 * through `agent.external.cli` to check its availability and start its turns.
 */
describe('agent.external.cli', () => {
  it.effect('answers the configured CLI of the agent’s kind, and null where nothing was configured', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({
        onlyNamedCli: true,
        accounts: { cli: { copilot: { binary: '/opt/copilot/bin/copilot', args: ['--no-color'] } } },
      })
      assert.deepStrictEqual(yield* kernel.invoke(agentExternalCli, { agent: 'copilot' }), { binary: '/opt/copilot/bin/copilot', args: ['--no-color'] })
      assert.isNull(yield* kernel.invoke(agentExternalCli, { agent: 'claude-code' }))
      assert.isNull(yield* kernel.invoke(agentExternalCli, { agent: 'my-reviewer' }))
    }).pipe(Effect.scoped),
  )
})
