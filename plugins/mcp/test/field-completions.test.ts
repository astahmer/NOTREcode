import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools, toolsList } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'
import { mcpPlugin } from '../src/index.ts'
import { services } from './harness.ts'

/**
 * A list tool names the input fields it completes on every other tool (`completes`): `tools.list` gives each tool that
 * asks for such a field and declares no completion of its own the list's, so no channel keeps a table of well-known ids.
 */
const pairsList = defineOperation({
  id: 'pairs.list',
  kind: 'query',
  description: 'Lists the pairs.',
  input: Schema.Struct({}),
  output: Schema.Struct({ pairs: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })) }),
})

const pairsOpen = defineOperation({
  id: 'pairs.open',
  kind: 'mutation',
  description: 'Opens a pair.',
  input: Schema.Struct({ pairId: Schema.String, note: Schema.optionalKey(Schema.String) }),
  output: Schema.String,
})

const pairsPin = defineOperation({
  id: 'pairs.pin',
  kind: 'mutation',
  description: 'Pins a pair.',
  input: Schema.Struct({ pairId: Schema.String }),
  output: Schema.String,
})

const pairsPlugin = definePlugin({
  id: 'pairs',
  version: '1.0.0',
  operations: [pairsList, pairsOpen, pairsPin],
  setup: Effect.succeed([
    contribute(pairsList).impl({ name: 'fixture', run: () => Effect.succeed({ pairs: [] }) }),
    contribute(pairsOpen).impl({ name: 'fixture', run: () => Effect.succeed('opened') }),
    contribute(pairsPin).impl({ name: 'fixture', run: () => Effect.succeed('pinned') }),
    exposeTools({
      name: 'pairs',
      entries: [
        { _tag: 'Tool', operation: pairsList.id, completes: { fields: ['pairId'], rows: 'pairs', label: 'title' } },
        { _tag: 'Tool', operation: pairsOpen.id },
        { _tag: 'Tool', operation: pairsPin.id, complete: { pairId: { list: pairsList.id, rows: 'pinnable' } } },
      ],
    }),
  ]),
})

const completionsOf = (operations: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([mcpPlugin(), pairsPlugin])
    const { tools } = yield* kernel.invoke(toolsList, { operations })

    return new Map(tools.map(tool => [tool.operation, tool.complete]))
  })

describe('a list tool completes the fields it names on every other tool', () => {
  it.live('a tool asking for the field gets the list’s completion, even listed alone', () =>
    Effect.gen(function* () {
      const completions = yield* completionsOf([pairsOpen.id])
      assert.deepStrictEqual(completions.get(pairsOpen.id), { pairId: { list: pairsList.id, rows: 'pairs', label: 'title' } })
    }).pipe(Effect.provide(services()), Effect.scoped),
  )

  it.live('a tool’s own completion wins, and the list itself and unrelated fields stay as declared', () =>
    Effect.gen(function* () {
      const completions = yield* completionsOf([pairsList.id, pairsPin.id])
      assert.deepStrictEqual(completions.get(pairsPin.id), { pairId: { list: pairsList.id, rows: 'pinnable' } })
      assert.isUndefined(completions.get(pairsList.id))
    }).pipe(Effect.provide(services()), Effect.scoped),
  )
})
