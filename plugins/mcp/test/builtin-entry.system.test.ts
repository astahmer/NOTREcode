import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect } from 'effect'
import { mcpBuiltin } from '../src/builtin.ts'
import { mcpServersAdd } from '../src/contracts/servers.ts'
import { fixtureServer, hasOperation, services } from './harness.ts'

/**
 * The built-in entry wraps the mcp plugin to add its catalog rows. The plugin's operations are a getter its setup fills
 * once the servers connect; a wrapper that copied them at load time kept only the static ones, so every server tool's impl
 * targeted an operation the generation did not have and the whole generation was rejected (`notre` failed to boot as soon
 * as one stdio server had saved tools).
 */

const fake = { name: 'fake', transport: { _tag: 'Stdio' as const, command: 'node', args: [fixtureServer] } }

const builtinPlugins = Effect.promise(() => mcpBuiltin.load({}))

// Each kernel spawns the fixture server (a Node process loading Effect), which takes longer than the 2 s default.
const spawnTimeout = 10_000

describe('the mcp built-in entry', () => {
  it.live(
    "keeps a server's tools as operations, when it is added and on the next start",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const kernel = yield* makeKernel(yield* builtinPlugins)
              const added = yield* kernel.invoke(mcpServersAdd, { server: fake })
              assert.strictEqual(added.state, 'connected')
              assert.isTrue(hasOperation('mcp.fake.echo')(yield* kernel.operations), 'the added server registers its tools')
            }),
          )

          const restarted = yield* makeKernel(yield* builtinPlugins)
          assert.isTrue(hasOperation('mcp.fake.echo')(yield* restarted.operations), 'the next start boots with the saved server tools')
        }),
      ).pipe(Effect.provide(services())),
    spawnTimeout,
  )
})
