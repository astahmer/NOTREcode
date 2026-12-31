import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { computeAdapterCreate, computeAdapterDestroy, computePlugin, computeProviders, computeProvision } from '@notrecode/compute'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type Plugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { localComputePlugin } from '../src/index.ts'

const kernelWith = (adapter: (homeRoot: string) => Plugin<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-compute-local-' })
    const homeRoot = path.join(root, 'machines')
    const services = yield* Layer.build(SqlitePlatform.node({ filename: path.join(root, 'db.sqlite') }))
    const kernel = yield* makeKernel([computePlugin(), adapter(homeRoot)]).pipe(Effect.provideContext(services))

    return { kernel, homeRoot, fs, path }
  })

describe('compute-local', () => {
  it.live('creates a directory per machine and destroys it idempotently', () =>
    Effect.gen(function* () {
      const { kernel, homeRoot, fs, path } = yield* kernelWith(homeRoot => localComputePlugin({ homeRoot, costMicrosPerHour: 5 }))
      const [info] = yield* kernel.invoke(computeProviders, {})
      assert.deepStrictEqual([info?.provider, info?.configured, info?.costMicrosPerHour], ['local', true, 5])
      const created = yield* kernel.invoke(computeAdapterCreate, { provider: 'local', machineId: 'l1', spec: {} })
      assert.strictEqual(created.handle, path.join(homeRoot, 'l1'))
      assert.isTrue(yield* fs.exists(created.handle))
      // Create again (a replayed step) keeps the same directory.
      assert.strictEqual((yield* kernel.invoke(computeAdapterCreate, { provider: 'local', machineId: 'l1', spec: {} })).handle, created.handle)
      yield* kernel.invoke(computeAdapterDestroy, { provider: 'local', machineId: 'l1', handle: created.handle })
      assert.isFalse(yield* fs.exists(created.handle))
      yield* kernel.invoke(computeAdapterDestroy, { provider: 'local', machineId: 'l1', handle: created.handle })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a relative nodePath leaves the provider listed but not configured, with the setting that fixes it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* kernelWith(homeRoot => localComputePlugin({ homeRoot, nodePath: 'node' }))
      const [info] = yield* kernel.invoke(computeProviders, {})
      assert.isFalse(info?.configured)
      assert.include(info?.hint ?? '', 'compute-local.nodePath')
      const error = yield* Effect.flip(kernel.invoke(computeProvision, { provider: 'local' }))
      assert.strictEqual(error._tag, 'ComputeNotConfigured')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an installation without a worker to start keeps the provider listed and says what to do', () =>
    Effect.gen(function* () {
      const { kernel } = yield* kernelWith(homeRoot => localComputePlugin({ homeRoot, workerMain: `${homeRoot}/no-worker.ts` }))
      const [info] = yield* kernel.invoke(computeProviders, {})
      assert.deepStrictEqual([info?.provider, info?.configured], ['local', false])
      const error = yield* Effect.flip(kernel.invoke(computeProvision, { provider: 'local' }))
      assert.include(error._tag === 'ComputeNotConfigured' ? error.hint : error._tag, 'notre update')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
