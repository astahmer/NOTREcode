import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Effect, Option } from 'effect'
import { ToolchainOperations } from '../src/operations.ts'

/** No process service here, so a caller who gets past the check meets that next and nothing is ever run. */
const upgradeAs = (participant: Invocation['participant']) =>
  ToolchainOperations.upgrade({ spawner: Option.none(), project: null, upgrades: false, input: { tool: 'git' } }).pipe(
    withInvocation({ participant, scope: {}, correlationId: 'toolchain-person-only' }),
    Effect.flip,
    Effect.map(refused => refused.message),
  )

describe('toolchain.update', () => {
  it.effect('is for a person: an agent and someone acting for a person are refused before anything is read', () =>
    Effect.gen(function* () {
      const owner = { id: 'local', kind: 'human' } as const
      const refusal = 'only a person at this installation may upgrade its tools'
      assert.include(yield* upgradeAs({ id: 'agent:default', kind: 'agent', onBehalfOf: owner }), refusal)
      assert.include(yield* upgradeAs({ id: 'bob', kind: 'human', onBehalfOf: owner }), refusal)
      assert.notInclude(yield* upgradeAs(owner), refusal)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
