import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Ref } from 'effect'
import { codeRun, type CodeRunOutput } from '../src/contracts.ts'
import { kernelLayer, makeLedger } from './harness.ts'

/** Each program starts one real sandbox process. */
const processTimeout = 20_000

const mcpCaller = {
  participant: { id: 'mcp:client', kind: 'mcp' as const, onBehalfOf: { id: 'alice', kind: 'human' as const } },
  scope: {},
  correlationId: 'mcp-call',
}

const valueOf = (output: CodeRunOutput) => {
  assert.isTrue(output.ok, `program failed: ${JSON.stringify(output.error)}`)
  return output.value
}

describe('a program called by an MCP client without the CallerTools service', () => {
  it.effect(
    'finds and calls only exposed operations, whatever searchInside says',
    () =>
      Effect.gen(function* () {
        const ledger = yield* makeLedger
        const output = yield* Effect.flatMap(Effect.service(Kernel), kernel =>
          kernel.invoke(codeRun, {
            code: `
              const sum = (await api.math.add({ a: 1, b: 2 })).sum
              try {
                await api.ledger.bump({})
                return { sum, refused: 'ran' }
              } catch {
                return { sum, refused: 'refused' }
              }
            `,
          }),
        ).pipe(withInvocation(mcpCaller), Effect.provide(kernelLayer({ ledger, settings: { searchInside: false }, exposed: ['math.add'] })))
        assert.deepStrictEqual(valueOf(output), { sum: 3, refused: 'refused' })
        assert.strictEqual(yield* Ref.get(ledger.bumps), 0)
      }),
    processTimeout,
  )

  it.effect(
    'gets no operations at all when no exposure catalog is loaded',
    () =>
      Effect.gen(function* () {
        const ledger = yield* makeLedger
        const output = yield* Effect.flatMap(Effect.service(Kernel), kernel =>
          kernel.invoke(codeRun, {
            code: "try { await api.ledger.bump({}); return 'ran' } catch { return 'refused' }",
          }),
        ).pipe(withInvocation(mcpCaller), Effect.provide(kernelLayer({ ledger, settings: {} })))
        assert.strictEqual(valueOf(output), 'refused')
        assert.strictEqual(yield* Ref.get(ledger.bumps), 0)
      }),
    processTimeout,
  )
})
