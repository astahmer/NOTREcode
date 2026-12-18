import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { capabilitiesAccept, capabilitiesGrant, installationInfo, ResourceIds } from '@notrecode/federation/contracts'
import { startInstallation } from '@notrecode/federation/node'
import { contributeEach } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import { secretsMachines } from '../src/contracts.ts'
import { makeSecretSharingPlugin } from '../src/index.ts'

/**
 * The share form's machine picker, from two real installations: A shares a worker with B's participant, so A is a peer
 * B knows by key. Nothing is mocked; a fixture plugin stands in only for a contributor that would list B itself.
 */

/** The plugin with an empty secret store: the picker reads no secret. */
const sharing = () => {
  const plugin = makeSecretSharingPlugin()
  const secrets = layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))))
  return definePlugin({ id: plugin.id, version: plugin.version, operations: plugin.operations ?? [], setup: plugin.setup.pipe(Effect.provide(secrets)) })
}

/** A contributor that lists the asking installation itself, which the picker must never offer. */
const listsItself = definePlugin({
  id: 'lists-itself',
  version: '1.0.0',
  setup: Effect.succeed([
    contributeEach({
      select: operation => operation.id === 'secrets.machines',
      build: () => ({
        phase: 'finalize',
        name: 'itself',
        map: (machines: ReadonlyArray<unknown>) =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const self = yield* kernel.invoke(installationInfo, {})

            return [...machines, { id: self.did, name: 'me', kind: 'peer', online: true }]
          }),
      }),
    }),
  ]),
})

describe('secrets.machines', () => {
  it.live(
    'lists the federation peers that shared with this installation by key, and never this installation',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-secret-machines-' })
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [sharing()] })
        const b = yield* startInstallation({ databasePath: path.join(directory, 'b.sqlite'), plugins: [sharing(), listsItself] })

        assert.deepStrictEqual(yield* b.kernel.invoke(secretsMachines, {}), [], 'nobody shared anything yet, and B itself is left out')

        const bob = yield* b.participant('bob')
        const invitation = yield* a.kernel.invoke(capabilitiesGrant, {
          resource: ResourceIds.of({ owner: a.did, kind: 'worker', id: 'eval' }),
          grantee: bob.id,
          operations: ['workers.remote.describe'],
          ttlMs: 600_000,
        })
        yield* b.kernel.invoke(capabilitiesAccept, invitation)

        const machines = yield* b.kernel.invoke(secretsMachines, {})
        assert.deepStrictEqual(machines, [{ id: a.did, name: new URL(a.url).host, kind: 'peer', online: null }])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two real installations, each serving its peer route on loopback.
    30_000,
  )
})
