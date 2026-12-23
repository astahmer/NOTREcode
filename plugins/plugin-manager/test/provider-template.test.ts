import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path } from 'effect'
import { protocolCases } from '@notrecode/agent-runtime-contracts/testing'
import { pluginsCreate } from '../src/contracts.ts'
import { providerTemplateOperation } from '../src/templates/provider/index.ts'
import { protocol } from '../src/templates/provider/protocol.ts'
import { scratch, session } from './harness.ts'

/**
 * `plugins.create --template provider`: the "my provider isn't there yet" answer. The account pickers name the command
 * and nothing runs unless a person (or the agent they asked) passes `template: 'provider'`, so these two cases are the
 * whole proof: the adapter the template ships obeys the contract suite every adapter obeys, and the scaffold writes a
 * plugin whose own test passes in a temporary home before anything is installed.
 */

/** Spawns vitest on the scaffold (a real Node process with its own module graph): seconds, not milliseconds. */
const spawnsVitest = 60_000

describe('the provider template', () => {
  it.effect('the adapter it ships passes every case the runtime contract suite states', () =>
    Effect.sync(() => {
      assert.isAbove(protocolCases.length, 0)
      for (const protocolCase of protocolCases) {
        const { ok, observed } = protocolCase.verify(protocol)
        assert.isTrue(ok, `${protocol.id}: ${protocolCase.name}: ${JSON.stringify(observed)}`)
      }
    }),
  )

  it.live(
    "plugins.create with template: 'provider' scaffolds an adapter whose own test passes in a temporary home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const created = yield* session({
          home: dirs.home,
          profile: { project: dirs.project },
          use: Effect.flatMap(Kernel, kernel =>
            kernel.invoke(pluginsCreate, { id: 'acme-cli', description: 'An adapter for the acme CLI.', template: 'provider' }),
          ),
        })
        const directory = path.join(dirs.project, '.notrecode', 'plugins', 'acme-cli')
        assert.strictEqual(created.directory, directory)
        assert.strictEqual(created.operation, providerTemplateOperation('acme-cli'))
        assert.deepStrictEqual(created.files.map(file => path.relative(directory, file)).sort(), [
          'README.md',
          'notrecode.plugin.json',
          'package.json',
          'src/identity.ts',
          'src/operation.ts',
          'src/plugin.ts',
          'src/protocol.ts',
          'test/acme-cli.test.ts',
        ])
        // The adapter the scaffold ships is the one this package proves: one file, copied, never retyped.
        assert.strictEqual(
          yield* fs.readFileString(path.join(directory, 'src', 'protocol.ts')),
          yield* fs.readFileString(path.join(import.meta.dirname, '..', 'src', 'templates', 'provider', 'protocol.ts')),
        )
        assert.include(yield* fs.readFileString(path.join(directory, 'src', 'identity.ts')), "id: 'acme-cli'")
        assert.deepInclude(created.tests, { passed: true, exitCode: 0 }, created.tests?.output)
        assert.include(created.next, 'notre plugins install')
        // What the scaffold says it is: the operation it serves, the permission its CLI needs, and the command that shows it.
        const manifest = yield* fs.readFileString(path.join(directory, 'notrecode.plugin.json'))
        assert.include(manifest, providerTemplateOperation('acme-cli'))
        assert.include(manifest, '"process"')
        assert.include(yield* fs.readFileString(path.join(directory, 'README.md')), `notre ops run ${providerTemplateOperation('acme-cli')}`)
        // The runtime and the contract suite are linked from the NOTREcode that created the plugin, so it resolves what
        // it imports where it was written (neither is a dependency of this plugin, so both come from the workspace layout).
        assert.deepStrictEqual(created.links.map(link => link.name).sort(), [
          '@effect/vitest',
          '@notrecode/agent-runtime-contracts',
          '@notrecode/agent-runtimes',
          '@notrecode/kernel',
          'effect',
          'vitest',
        ])
        // Nothing is loaded until someone activates it: scaffolding extends nothing on its own.
        assert.isNull(created.activated)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    spawnsVitest,
  )
})
