import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Path } from 'effect'
import { integrationsCancel, integrationsDismiss, integrationsEnqueue, integrationsList, integrationsMove, integrationsRetry } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'

/** `tools.exposed` with no entries of its own: the base a plugin's `exposeTools` adds to. */
const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

/**
 * The plugin on a temp SQLite file with the layout (it contributes a UI-free set of tools) and the runs engine (its run
 * kind contributes to `runs.body`). `paused` keeps the queue's boot pump from starting anything.
 */
const withQueue = <A, E>(body: (context: { readonly kernel: KernelShape }) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-integration-queue-' })
    const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), runsPlugin(), integrationQueuePlugin({ paused: true })]).pipe(
      Effect.provide(SqlitePlatform.node({ filename: path.join(directory, 'integrations.db') })),
    )
    return yield* body({ kernel })
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('integration queue exposures', () => {
  it.live(
    'every integration operation is exposed as a tool, so agents, MCP clients, the CLI and the palette all see it',
    () =>
      withQueue(({ kernel }) =>
        Effect.gen(function* () {
          const exposed = yield* kernel.invoke(toolsExposed, {})
          const ids = exposed.flatMap(entry => (entry._tag === 'Tool' ? [entry.operation] : [])).filter(id => id.startsWith('integrations.'))
          assert.deepStrictEqual(
            [...ids].sort(),
            [integrationsCancel.id, integrationsEnqueue.id, integrationsList.id, integrationsRetry.id, integrationsMove.id, integrationsDismiss.id].sort(),
          )
        }),
      ),
    15_000,
  )
})
