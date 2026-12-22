import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect } from 'effect'
import * as Terminal from 'effect/Terminal'
import { FeatureRegistry } from '../src/app/features/index.ts'
import { Lists } from '../src/app/lists.ts'
import { step } from '../src/app/loop.ts'
import { TuiModel } from '../src/app/model.ts'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome } from './harness.ts'

/**
 * The picker's model rows belong to the plugin that owns models: the terminal draws the rows a `picker-source` declares
 * and nothing of its own. With the plugin off the picker still opens (the person can pick the configured agent and the
 * defaults) and lists no model row at all, and the terminal boots with no banner about it.
 */

const modelRows = (model: ReturnType<typeof TuiModel.initial>) => Lists.picker(model, '').filter(row => row.key.startsWith('model:'))

describe('the picker’s model rows', () => {
  it('are the rows a plugin declares, and none when no plugin declares any', () => {
    const base = TuiModel.initial({ width: 100, height: 30, channel: 'local' })
    assert.deepStrictEqual(modelRows(base), [], 'a terminal with no picker source lists no model row')

    const declared = {
      ...base,
      pickers: [{ feature: 'models', rows: [{ id: 'anthropic/claude-sonnet', label: 'model anthropic/claude-sonnet', detail: 'anthropic' }] }],
    }
    assert.deepStrictEqual(
      modelRows(declared).map(row => `${row.key}:${row.label}:${row.detail}`),
      ['model:anthropic/claude-sonnet:model anthropic/claude-sonnet:anthropic'],
      'the plugin names the row, the shell draws it as given',
    )
  })

  it('asks a source again at the next open while it has no rows to show', () => {
    // A plugin whose catalogue lands later answered nothing once: the open after it reads again, because an empty list
    // is not an answer the person can pick from.
    const base = {
      ...TuiModel.initial({ width: 100, height: 30, channel: 'local' }),
      connection: 'ready' as const,
      me: 'local',
      overlay: { _tag: 'None' as const },
    }
    const empty = step({ ...base, pickers: [{ feature: 'models', rows: [] }] }, { _tag: 'PaletteRun', key: 'picker' }, [])
    assert.deepStrictEqual(
      empty.commands.flatMap(command => (command._tag === 'LoadPicker' ? [command.feature] : [])),
      ['models'],
      'an entry with no rows is asked again',
    )

    const filled = step(
      { ...base, pickers: [{ feature: 'models', rows: [{ id: 'm', label: 'model m', detail: 'p' }] }] },
      { _tag: 'PaletteRun', key: 'picker' },
      [],
    )
    assert.deepStrictEqual(
      filled.commands.filter(command => command._tag === 'LoadPicker'),
      [],
      'a source that answered rows is not read again',
    )
  })

  it.layer(NodeServices.layer)(it => {
    it.effect(
      'boots with no models plugin, and the row is still declared data the terminal never loads eagerly',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const connection = localConnection({ home, project: null, pluginLoad: 'off', capabilities: [] })
          yield* Effect.addFinalizer(() => connection.close)

          const term = yield* makeTestTerminal({ columns: 100, rows: 30 })
          const frames = yield* makeFrames
          yield* runTui({ connection, color: 'none', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)

          assert.deepStrictEqual(
            FeatureRegistry.ofKind('picker-source').map(entry => entry.feature),
            ['models'],
            'the row is in the generated table, so a palette can name it without the plugin',
          )
          const seen = yield* frames.until(frame => frame.model.connection === 'ready')
          assert.deepStrictEqual(seen.model.pickers, [], 'nothing offered a row')
          assert.strictEqual(seen.model.error, '', 'a missing source is not a banner')
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})
