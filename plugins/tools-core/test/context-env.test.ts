import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import { shellRun } from '../src/contracts.ts'
import { agentIn, alice, workspace } from './harness.ts'

describe('the context a turn exports into its shell', () => {
  it.live(
    "names the turn's agent, so a nested notre call acts as it; a person's command names none",
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* workspace({ tools: { turnContext: { project: 'p' } } })
        const echo = kernel.invoke(shellRun, { command: 'printf "%s|%s" "$NOTRE_AGENT_ID" "$NOTRE_THREAD_ID"' })

        const fromTurn = yield* echo.pipe(withInvocation(agentIn('t1')))
        assert.strictEqual(fromTurn._tag === 'Completed' ? fromTurn.stdout : fromTurn._tag, 'claude|t1')
        // Scoped to a thread too, so only the agent tells the two apart.
        const fromPerson = yield* echo.pipe(withInvocation({ ...alice, scope: { thread: 't1' } }))
        assert.strictEqual(fromPerson._tag === 'Completed' ? fromPerson.stdout : fromPerson._tag, '|t1')
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    20_000,
  )
})
