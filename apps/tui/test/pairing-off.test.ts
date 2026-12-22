import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { tuiMcpBuiltin } from '@notrecode/tui-mcp/builtin'
import { Effect } from 'effect'
import * as Terminal from 'effect/Terminal'
import { FeatureRegistry } from '../src/app/features/index.ts'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome } from './harness.ts'

/**
 * The terminal channel is a plugin, so the TUI has to boot without it: the lease the status line draws is what the
 * declaring plugin offers, never a row the shell hard-codes. With `tui-mcp` off the chip is gone, the shell records the
 * feature as unavailable the moment the operation is not there, and nothing raises a banner over it.
 */
describe('the terminal with no lease plugin', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'boots, draws no pairing chip and raises no banner when the channel is off',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const connection = localConnection({
            home,
            project: null,
            pluginLoad: 'off',
            capabilities: [],
            // The channel as an installation that turned it off: still declared, switched off, loading nothing.
            builtins: [{ ...tuiMcpBuiltin, enabledByDefault: false, resolve: () => Effect.succeed([]) }],
          })
          yield* Effect.addFinalizer(() => connection.close)

          const term = yield* makeTestTerminal({ columns: 100, rows: 30 })
          const frames = yield* makeFrames
          yield* runTui({ connection, color: 'none', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)

          // The row is declaration data, so the shell knows the kind without the plugin loaded; the id stays opaque.
          assert.deepStrictEqual(
            FeatureRegistry.ofKind('lease').map(entry => entry.feature),
            ['pairing'],
          )

          // The channel is off: the operation the lease opens is not there, and the shell hides the feature instead.
          const seen = yield* frames.until(frame => frame.model.unavailable.includes('pairing'))
          assert.strictEqual(seen.model.connection, 'ready', 'the terminal still reaches its kernel')
          assert.strictEqual(seen.model.pairing, null, 'no lease was opened')
          assert.strictEqual(seen.model.error, '', 'a missing channel is not a banner')
          assert.notInclude(seen.text, ' pair ', 'the status line draws no pairing chip')
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})
