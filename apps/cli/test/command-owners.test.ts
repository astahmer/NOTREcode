import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { commandTable } from '../src/command-table.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * The verbs whose handlers a plugin owns: the plugin manager's own commands, and the secrets report the secret stores
 * answer. Each row names its owner, which is what makes `notre` load no module for `--help`, completion or the typo guard,
 * and what makes the command ship with the plugin rather than with the CLI.
 */
const managed: ReadonlyArray<{ readonly path: string; readonly plugin: string }> = [
  { path: 'packs preview', plugin: 'plugin-manager' },
  { path: 'packs install', plugin: 'plugin-manager' },
  { path: 'packs update', plugin: 'plugin-manager' },
  { path: 'packs export', plugin: 'plugin-manager' },
  { path: 'plugins list', plugin: 'plugin-manager' },
  { path: 'plugins info', plugin: 'plugin-manager' },
  { path: 'plugins install', plugin: 'plugin-manager' },
  { path: 'plugins add', plugin: 'plugin-manager' },
  { path: 'plugins update', plugin: 'plugin-manager' },
  { path: 'plugins remove', plugin: 'plugin-manager' },
  { path: 'plugins enable', plugin: 'plugin-manager' },
  { path: 'plugins disable', plugin: 'plugin-manager' },
  { path: 'plugins configure', plugin: 'plugin-manager' },
  { path: 'plugins onboarding', plugin: 'plugin-manager' },
  { path: 'plugins permissions', plugin: 'plugin-manager' },
  { path: 'secrets', plugin: 'secret-stores' },
]

const entriesAt = (path: string) => commandTable.filter(entry => entry.path === path)

describe('command owners', () => {
  it('names the plugin that owns each management command', () => {
    for (const { path, plugin } of managed) {
      const found = entriesAt(path)
      assert.strictEqual(found.length, 1, `notre ${path} must have exactly one entry in the command table, not ${found.length}`)
      assert.strictEqual(found[0]?.plugin, plugin, `notre ${path} belongs to ${plugin}, not the CLI core`)
    }
  })

  it('keeps the plugin history commands in the CLI core, because they only call the plugin host', () => {
    for (const path of ['plugins revert', 'plugins forget']) {
      const found = entriesAt(path)
      assert.strictEqual(found.length, 1, `notre ${path} must have exactly one entry in the command table, not ${found.length}`)
      assert.isUndefined(found[0]?.plugin, `notre ${path} is the CLI's own call to the plugin host`)
    }
  })

  live(
    'offers --server on a management command and never on the local-only secrets report',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const exported = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['packs', 'export', '--help'] })
        assert.isTrue(exported.success, exported.output)
        assert.include(exported.stdout, '--server')
        const secrets = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets', '--help'] })
        assert.isTrue(secrets.success, secrets.output)
        assert.notInclude(secrets.stdout, '--server')
      }),
    30_000,
  )
})
