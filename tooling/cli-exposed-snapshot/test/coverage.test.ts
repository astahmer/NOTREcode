import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { BuiltinOperationsMissing, missingBuiltinOperations, requireBuiltinOperations } from '../coverage.ts'
import { requireComparedSets } from '../compared.ts'

/** A built-in entry as the catalogue declares it: on, with the operation prefixes its manifest names. */
const placement = (id: string, operations: ReadonlyArray<string>, enabled = true) => ({ id, enabled, conditional: false, operations })

/** An exposed operation as the boot planned it: the plugin serving it, or none when the boot could not plan it. */
const exposed = (operation: string, plugin?: string) => ({
  operation,
  kind: 'query' as const,
  description: `${operation} for the test`,
  readOnly: true,
  destructive: false,
  inputSchema: {},
  ...(plugin === undefined ? {} : { origin: { plugin, kind: 'builtin' as const } }),
})

describe('the exposed snapshot covers every enabled built-in', () => {
  it.effect('fails naming the plugin whose declared operations the boot lost', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        requireBuiltinOperations({
          placements: [placement('web-tools', ['web.*']), placement('threads', ['threads.*'])],
          operations: [exposed('threads.list', 'threads')],
        }),
      )
      assert.isTrue(error instanceof BuiltinOperationsMissing)
      assert.deepStrictEqual(error.plugins, ['web-tools'])
      assert.include(error.message, 'web-tools')
      assert.include(error.hint, 'regen')
    }),
  )

  it('another plugin under the same group never stands in for the one that lost its rows', () => {
    const missing = missingBuiltinOperations({
      placements: [placement('web-tools', ['web.*']), placement('web-auth', ['web.*'])],
      operations: [exposed('web.login', 'web-auth'), exposed('web.open', 'web-auth')],
    })
    assert.deepStrictEqual(
      missing.map(entry => entry.id),
      ['web-tools'],
    )
  })

  it('asks nothing of a plugin that is off or declares no operation', () => {
    const missing = missingBuiltinOperations({
      placements: [placement('web-tools', ['web.*'], false), placement('threads', [])],
      operations: [],
    })
    assert.deepStrictEqual(missing, [])
  })

  it('counts an operation with no origin by the prefix it sits under', () => {
    assert.deepStrictEqual(missingBuiltinOperations({ placements: [placement('web-tools', ['web.*'])], operations: [exposed('web.fetch')] }), [])
  })

  it.effect('passes a snapshot every enabled plugin contributed to', () =>
    Effect.gen(function* () {
      yield* requireBuiltinOperations({
        placements: [placement('web-tools', ['web.*']), placement('threads', ['threads.*'])],
        operations: [exposed('web.fetch', 'web-tools'), exposed('threads.list', 'threads')],
      })
    }),
  )

  it.effect('fails naming a compared operation that lost its boot set', () =>
    Effect.gen(function* () {
      const operations = [{ ...exposed('threads.list', 'threads'), builtins: ['threads'] }, exposed('config.get', 'config')]
      yield* requireComparedSets({ operations, compared: new Set(['threads.list']) })
      const error = yield* Effect.flip(requireComparedSets({ operations, compared: new Set(['threads.list', 'config.get', 'gone.read']) }))
      assert.deepStrictEqual(error.operations, ['config.get', 'gone.read'])
    }),
  )
})
