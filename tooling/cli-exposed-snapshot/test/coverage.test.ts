import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { BuiltinOperationsMissing, missingBuiltinOperations, requireBuiltinOperations } from '../coverage.ts'
import { requireComparedSets } from '../compared.ts'

/** A built-in entry as the catalogue declares it: on, with the operation prefixes its manifest names. */
const placement = (id: string, operations: ReadonlyArray<string>, enabled = true) => ({
  id,
  enabled,
  conditional: false,
  people: false,
  operations,
  requires: [],
})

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
          registered: [],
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
      operations: [exposed('web.signIn', 'web-auth'), exposed('web.open', 'web-auth')],
      registered: [],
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
      registered: [],
    })
    assert.deepStrictEqual(missing, [])
  })

  it('asks no command of a plugin that serves the owner’s page alone, and still misses one that lost its commands', () => {
    const missing = (registered: ReadonlyArray<{ readonly id: string; readonly exposure?: ReadonlyArray<string> }>) =>
      missingBuiltinOperations({ placements: [placement('next-prompt', ['nextPrompt.read'])], operations: [], registered }).map(entry => entry.id)
    assert.deepStrictEqual(missing([{ id: 'nextPrompt.read', exposure: ['ui'] }]), [])
    assert.deepStrictEqual(missing([{ id: 'nextPrompt.read', exposure: ['ui', 'default'] }]), ['next-prompt'])
    assert.deepStrictEqual(missing([{ id: 'nextPrompt.read' }]), ['next-prompt'], 'one that names no audience proves nothing')
    assert.deepStrictEqual(missing([]), ['next-prompt'], 'nor does one the boot never registered')
  })

  it('asks no command of a plugin whose operations the boot classified as no tool, and still misses one whose commands vanished', () => {
    const missing = (registered: ReadonlyArray<{ readonly id: string; readonly exposure?: ReadonlyArray<string>; readonly noTool?: boolean }>) =>
      missingBuiltinOperations({ placements: [placement('codemode', ['codemode.*'])], operations: [], registered }).map(entry => entry.id)
    assert.deepStrictEqual(
      missing([
        { id: 'codemode.run', noTool: true },
        { id: 'codemode.api', noTool: true },
      ]),
      [],
      'an Internal seam or a View is no command of its own',
    )
    assert.deepStrictEqual(
      missing([
        { id: 'codemode.run', noTool: true },
        { id: 'codemode.api', exposure: ['default'] },
      ]),
      ['codemode'],
      'one the boot serves to a client is a command the table must hold',
    )
    assert.deepStrictEqual(missing([{ id: 'codemode.run' }, { id: 'codemode.api' }]), ['codemode'], 'nor does an operation the boot classified nothing for')
  })

  it('counts an operation with no origin by the prefix it sits under', () => {
    assert.deepStrictEqual(
      missingBuiltinOperations({ placements: [placement('web-tools', ['web.*'])], operations: [exposed('web.fetch')], registered: [] }),
      [],
    )
  })

  it.effect('passes a snapshot every enabled plugin contributed to', () =>
    Effect.gen(function* () {
      yield* requireBuiltinOperations({
        placements: [placement('web-tools', ['web.*']), placement('threads', ['threads.*'])],
        operations: [exposed('web.fetch', 'web-tools'), exposed('threads.list', 'threads')],
        registered: [],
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
