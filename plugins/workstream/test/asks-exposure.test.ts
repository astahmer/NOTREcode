import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path } from 'effect'
import { operations } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'

/**
 * The asks are one declaration each (WH30, golden rule 3): every `workstream.asks.*` operation is a tool for agents and
 * other plugins, an MCP tool, a `notre` command generated from its Schema, and a web palette action. This pins the five
 * ids and the exposure, so a later edit that adds an operation without its channel fails here.
 */

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const asks = [
  'workstream.asks.capture',
  'workstream.asks.export',
  'workstream.asks.stale',
  'workstream.asks.get',
  'workstream.asks.close',
  'workstream.asks.decide',
  'workstream.asks.built',
  'workstream.asks.list',
  'workstream.asks.merge',
  'workstream.asks.subject',
] as const

/** Declared internal by the plugin: a page follows it, and an agent reads `workstream.asks.list`. */
const pageOnly = ['workstream.asks.watch']

describe('the ask operations on every channel', () => {
  it.effect('are registry operations and exposed tools, so MCP and the palette carry each one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const database = path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db')
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, workstreamPlugin()])
        const exposed = yield* kernel.invoke(toolsExposed, {})
        for (const id of asks) {
          assert.isTrue(Option.isSome(yield* Effect.option(kernel.operation(id))), `${id} is a registry operation`)
          const entry = exposed.find(candidate => candidate._tag === 'Tool' && candidate.operation === id)
          assert.isDefined(entry, `${id} is exposed as a tool`)
          assert.strictEqual(entry?._tag, 'Tool')
          assert.include(JSON.stringify(entry), id)
        }
        assert.deepStrictEqual(
          operations
            .filter(operation => operation.id.startsWith('workstream.asks.'))
            .map(operation => operation.id)
            .sort(),
          [...asks, ...pageOnly].sort(),
        )
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
