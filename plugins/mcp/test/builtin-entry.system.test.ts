import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect } from 'effect'
import { mcpBuiltin } from '../src/builtin.ts'
import { mcpServersAdd } from '../src/contracts.ts'
import { fixtureServer, hasOperation, services } from './harness.ts'

/**
 * The runtime boots mcp through its `./builtin` entry, which wraps the plugin to add the harness catalog rows. The
 * plugin's operations change at setup (one `mcp.<server>.<tool>` per tool of each configured server), so the wrapper
 * must read them when the kernel asks, not copy them once: a copy kept the static list, the tool contributions then
 * targeted unknown operations and every generation with a configured server was rejected (no boot, no `notre doctor`).
 */

const fake = { name: 'fake', transport: { _tag: 'Stdio' as const, command: 'node', args: [fixtureServer] } }

// Spawns the fixture server (a Node process loading Effect), which takes longer than the 2 s default.
const spawnTimeout = 10_000

describe('the mcp built-in entry', () => {
  it.live(
    "a configured server's tools become operations through the built-in entry",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const plugins = yield* Effect.promise(() => mcpBuiltin.load({}))
          const kernel = yield* makeKernel(plugins)
          yield* kernel.invoke(mcpServersAdd, { server: fake })
          assert.isTrue(hasOperation('mcp.fake.echo')(yield* kernel.operations), 'the server tool is an operation of the live generation')
        }),
      ).pipe(Effect.provide(services())),
    spawnTimeout,
  )
})
