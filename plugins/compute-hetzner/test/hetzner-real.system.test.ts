import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { computeAdapterDestroy, computePlugin, computeProvision, computeRelease } from '@notrecode/compute'
import { fleetPlugin, fleetRun } from '@notrecode/fleet'
import { makeKernel } from '@notrecode/kernel/kernel'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { makeNodeHttpServer } from '@notrecode/transport'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Config, Effect, FileSystem, Layer, Path, Redacted } from 'effect'
import { HttpServerResponse } from 'effect/http'
import { build } from 'rolldown'
import { installNode } from '../src/cloud-init.ts'
import { hetznerComputePlugin } from '../src/index.ts'
import { makeTestCoordinator } from '@notrecode/fleet/testing'

/**
 * The real Hetzner Cloud API: create the cheapest server, let cloud-init install Node and fetch the bundled worker from
 * this machine, enroll, run one command, release. It spends money, so only `pnpm run verify:periodic --only
 * compute/hetzner-real` with `NOTRECODE_VERIFY_SPEND=1` sets NOTRECODE_VERIFY_HETZNER=1; a finalizer deletes every server
 * labelled with the machine id whatever happened.
 */
const settings = Config.all({
  enabled: Config.String('NOTRECODE_VERIFY_HETZNER').pipe(Config.withDefault('')),
  token: Config.Redacted('NOTRECODE_SECRET_HCLOUD_TOKEN').pipe(Config.withDefault(Redacted.make(''))),
  publicHost: Config.String('NOTRECODE_VERIFY_PUBLIC_HOST').pipe(Config.withDefault('')),
  serverType: Config.String('NOTRECODE_VERIFY_HETZNER_TYPE').pipe(Config.withDefault('cx23')),
  location: Config.String('NOTRECODE_VERIFY_HETZNER_LOCATION').pipe(Config.withDefault('fsn1')),
})

const platformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom, NodeSocket.layerWebSocketConstructor)

describe('compute-hetzner on the real API', () => {
  it.live(
    'a cx23 server boots, its worker enrolls, runs a command and the server is deleted',
    () =>
      Effect.gen(function* () {
        const env = yield* settings
        if (env.enabled !== '1') return
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-hetzner-real-' })
        const workspace = path.join(root, 'workspace')
        yield* fs.makeDirectory(workspace, { recursive: true })
        yield* fs.writeFileString(path.join(workspace, 'hello.txt'), 'hello from the workspace\n')

        // The worker bundle, served on a public port for cloud-init to download.
        const bundle = path.join(root, 'worker.mjs')
        const repo = path.resolve(import.meta.dirname, '..', '..', '..')
        yield* Effect.promise(() =>
          build({
            input: path.join(repo, 'plugins/fleet/src/worker-main.ts'),
            platform: 'node',
            output: { file: bundle, format: 'esm', minify: true },
            logLevel: 'warn',
          }),
        )
        const bundleBytes = yield* fs.readFile(bundle)
        const served = yield* makeNodeHttpServer({ port: 0, host: '0.0.0.0' })
        yield* served.serve(Effect.succeed(HttpServerResponse.uint8Array(bundleBytes, { contentType: 'text/javascript' })))
        const bundlePort = served.address._tag === 'UnixPathAddress' ? 0 : served.address.port

        const fleet = yield* makeTestCoordinator({ host: '0.0.0.0', leaseTtlMs: 30_000, heartbeatMs: 2_000 })
        const coordinator = { ...fleet, url: fleet.url.replace('0.0.0.0', env.publicHost) }
        const services = yield* Layer.build(
          Layer.mergeAll(SqlitePlatform.node({ filename: path.join(root, 'compute.sqlite') }), Workspace.layer(workspace), ShellJobs.layer, memoryUsageStore),
        )
        const kernel = yield* makeKernel([
          toolsCorePlugin(),
          fleetPlugin({ coordinator }),
          runsPlugin({ lease: 5_000, heartbeat: 1_000 }),
          usagePlugin,
          computePlugin({ enrollTimeoutMs: 420_000 }),
          hetznerComputePlugin({
            resolveSecret: () => Effect.succeed(env.token),
            serverType: env.serverType,
            location: env.location,
            installCommand: `${installNode}\ncurl -fsSL http://${env.publicHost}:${bundlePort}/worker.mjs -o worker.mjs`,
            workerCommand: ['/usr/local/bin/node', 'worker.mjs', '--url', '{url}'],
          }),
        ]).pipe(Effect.provideContext(services))
        // Whatever happens below, no server outlives the test.
        yield* Effect.addFinalizer(() => Effect.ignore(kernel.invoke(computeAdapterDestroy, { provider: 'hetzner', machineId: 'hetzner-real', handle: null })))

        const machine = yield* kernel.invoke(computeProvision, { provider: 'hetzner', machineId: 'hetzner-real', spec: { labels: ['hetzner'] } })
        assert.strictEqual(machine.state, 'ready')
        const ran = yield* kernel.invoke(fleetRun, { command: 'IFS= read -r line < hello.txt; printf "%s:%s\\n" "$line" "$(uname -m)"', labels: ['hetzner'] })
        assert.match(ran.result.stdout, /^hello from the workspace:x86_64\n$/)
        const released = yield* kernel.invoke(computeRelease, { machineId: 'hetzner-real', confirm: true })
        assert.strictEqual(released.state, 'released')
        yield* Effect.log(`hetzner-real cost ${released.costMicros} micro-dollars`)
      }).pipe(Effect.scoped, Effect.provide(platformLayer)),
    // 8 min: a server boot (~30 s), a Node download and install by cloud-init (~1–2 min), the run and the delete.
    480_000,
  )
})
