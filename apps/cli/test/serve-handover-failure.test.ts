import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Logger, References, Schema } from 'effect'
import { serveHandoff } from '../src/serve-handoff.ts'

/**
 * A draining `notre serve` that cannot hand its CLI turns to their keepers lets the drain cap kill those CLIs, so the
 * failure must reach the log with its reason and the correlation id of the handover, never vanish into an empty set.
 */

const handoverContract = defineOperation({
  id: 'agent.external.handover',
  kind: 'mutation',
  description: 'fixture',
  input: Schema.Struct({ warmOnly: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ runIds: Schema.Array(Schema.String) }),
  error: OperationDenied,
})

const refusingKeepers = definePlugin({
  id: 'fixture-refusing-keepers',
  version: '1.0.0',
  operations: [handoverContract],
  setup: Effect.succeed([
    contribute(handoverContract).impl({
      name: 'refusing',
      run: () => Effect.fail(new OperationDenied({ operationId: 'agent.external.handover', reason: 'the keeper registry is locked', by: 'fixture' })),
    }),
  ]),
})

const warningsOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const warnings: Array<{ readonly message: string; readonly correlationId: unknown }> = []
    const logger = Logger.make<unknown, void>(({ logLevel, message, fiber }) => {
      if (logLevel !== 'Warn') return
      warnings.push({ message: String(message), correlationId: fiber.getRef(References.CurrentLogAnnotations)['correlationId'] })
    })
    const value = yield* effect.pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })))

    return { value, warnings }
  })

const invocation: Invocation = { participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'handoff-7340' }

describe('serve handoff: handing CLI turns to their keepers', () => {
  it.effect('a refused handover logs a warning with its reason and the correlation id, and hands over nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([refusingKeepers])
      const result = yield* warningsOf(serveHandoff.handOver(kernel).pipe(withInvocation(invocation)))
      assert.strictEqual(result.value.size, 0)
      assert.strictEqual(result.warnings.length, 1, 'the refused handover left no warning')
      const warning = result.warnings[0]
      assert.include(warning?.message ?? '', 'the keeper registry is locked')
      assert.strictEqual(warning?.correlationId, 'handoff-7340')
    }),
  )

  it.effect('a server without the agent runtimes hands over nothing and warns about nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([])
      const result = yield* warningsOf(serveHandoff.handOver(kernel))
      assert.strictEqual(result.value.size, 0)
      assert.deepStrictEqual(result.warnings, [])
    }),
  )
})
