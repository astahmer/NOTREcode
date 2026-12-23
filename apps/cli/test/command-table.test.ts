import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { pluginsForget, pluginsHistory, pluginsRevert } from '@notrecode/plugin-host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { CommandSpec } from 'effect/cli'
import { Effect, Option } from 'effect'
import { cliTree } from '../src/cli.ts'
import { commandGroups, commandTable, visibleCommands } from '../src/command-table.ts'
import { replacedOperations } from '../src/replaced-operations.ts'
import { contractsPlugin } from '../src/contracts.ts'

/**
 * The command table against the contracts and the parsed tree. Every landing gate runs this file (`tree-guards.ts`), so
 * it starts no command: what a command prints and exits with is `contract.test.ts`, which runs when a change reaches it.
 */

/** The registry the CLI lists, plus the plugin-host contracts (`plugins.*`), which `notre ops` deliberately does not import. */
const registeredIds = Effect.scoped(
  Effect.gen(function* () {
    const pluginHost = definePlugin({
      id: 'plugin-host-contracts',
      version: '0',
      operations: [pluginsHistory, pluginsRevert, pluginsForget],
      setup: Effect.succeed([]),
    })
    const kernel = yield* makeKernel([yield* contractsPlugin, pluginHost])

    return new Set((yield* kernel.operations).map(operation => operation.id))
  }),
)

/** Every command path in the parsed tree (`threads list`, …), groups included, root excluded. */
const treePaths = (): ReadonlyArray<{ readonly path: string; readonly leaf: boolean }> => {
  const tree = cliTree.handWritten()
  const walk = (path: ReadonlyArray<string>): ReadonlyArray<{ readonly path: string; readonly leaf: boolean }> => {
    const spec = Option.getOrUndefined(CommandSpec.resolve(tree, ['notre', ...path]))
    if (spec === undefined) return []
    const here = path.length === 0 ? [] : [{ path: path.join(' '), leaf: spec.subcommands.length === 0 }]
    return [...here, ...spec.subcommands.flatMap(sub => walk([...path, sub.name]))]
  }
  return walk([])
}

describe('command table', () => {
  it.effect('every command in the table maps to registered operations or a documented local action', () =>
    Effect.gen(function* () {
      const registered = yield* registeredIds
      for (const entry of commandTable) {
        if (entry.target.kind === 'local') assert.isAbove(entry.target.action.length, 0, `${entry.path} documents its local action`)
        if (entry.target.kind === 'operations') {
          assert.isAbove(entry.target.operations.length, 0, entry.path)
          for (const id of entry.target.operations) assert.isTrue(registered.has(id), `${entry.path || 'notre'} calls ${id}, which no contract registers`)
        }
      }
    }),
  )

  it('the hint’s replaced-operation map is the table’s own rows', () => {
    const fromTable = new Map<string, string>()
    for (const entry of commandTable) {
      for (const operation of entry.replaces ?? []) if (!fromTable.has(operation)) fromTable.set(operation, entry.path)
    }
    assert.deepStrictEqual(
      Object.fromEntries(replacedOperations),
      Object.fromEntries(fromTable),
      'an invalid input’s hint names the command the table says replaced the operation',
    )
  })

  it('the parsed command tree and the table agree in both directions', () => {
    const inTree = treePaths()
    const tablePaths = new Set(commandTable.map(entry => entry.path))
    for (const node of inTree)
      assert.isTrue(tablePaths.has(node.path) || (!node.leaf && commandGroups[node.path] !== undefined), `${node.path} is parsed but not in the command table`)
    const treeSet = new Set(inTree.map(node => node.path))
    for (const entry of commandTable)
      if (entry.path !== '' && entry.hidden !== true) assert.isTrue(treeSet.has(entry.path), `${entry.path} is in the table but not parsed`)
  })

  it("every visible command's description ends with its --json shape, from the table", () => {
    const tree = cliTree.handWritten()
    for (const entry of visibleCommands) {
      // The description is what `--help` prints above the usage; `contract.test.ts` asks the real `--help` of each kind.
      const path = entry.path === '' ? [] : entry.path.split(' ')
      const spec = Option.getOrUndefined(CommandSpec.resolve(tree, ['notre', ...path]))
      assert.isTrue(spec?.description?.endsWith(`--json: ${entry.json}`), `notre ${entry.path} --help shows its JSON shape`)
    }
  })
})
