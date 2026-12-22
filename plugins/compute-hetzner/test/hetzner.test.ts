import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import {
  ComputeFailure,
  ComputeNotConfigured,
  computeAdapterCreate,
  computeAdapterDestroy,
  computeAdapterStart,
  computeGet,
  computePlugin,
  computeProviders,
  computeProvision,
  computeRelease,
} from '@notrecode/compute'
import { fleetPlugin, fleetRun, fleetWorkers, runWorker } from '@notrecode/fleet'
import { makeKernel } from '@notrecode/kernel/kernel'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Effect, Exit, FileSystem, Layer, Path, Redacted, type Scope } from 'effect'
import { hetznerComputePlugin, type HetznerPluginOptions } from '../src/index.ts'
import { hetznerStub, type StubServer, stubToken } from './hetzner-stub.ts'
import { makeTestCoordinator } from '@notrecode/fleet/testing'

const platformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom, NodeSocket.layerWebSocketConstructor)
const live = <A, E>(body: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof platformLayer>>) => Effect.scoped(body).pipe(Effect.provide(platformLayer))

const resolveSecret = (ref: string) =>
  ref === 'secret:HCLOUD_TOKEN'
    ? Effect.succeed(Redacted.make(stubToken))
    : Effect.fail({ message: `${ref} is not set: export NOTRECODE_SECRET_${ref.slice(7)}` })

/** The single-quoted shell words of a line, unquoted (the adapter quotes every word; test values hold no quote). */
const words = (line: string) => [...line.matchAll(/'([^']*)'/g)].map(match => match[1] ?? '')

/** What cloud-init would do with the user data: read the token from the env-file line and the worker flags from ExecStart. */
const cloudInit = (userData: string) => {
  const lines = userData.split('\n')
  const token = words(lines.find(line => line.startsWith("printf 'NOTRECODE_ENROLLMENT_TOKEN=")) ?? '')[1] ?? ''
  const exec = words(lines.find(line => line.startsWith('ExecStart=')) ?? '')
  const flag = (name: string) => exec[exec.indexOf(name) + 1] ?? ''
  return {
    token,
    url: exec[3] ?? '',
    workerId: flag('--id'),
    labels: flag('--labels')
      .split(',')
      .filter(label => label !== ''),
  }
}

const setup = Effect.fn('hetzner test setup')(function* (options: Omit<HetznerPluginOptions, 'apiUrl'> & { readonly bootPolls?: number } = {}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-hetzner-' })
  const workspace = path.join(root, 'workspace')
  yield* fs.makeDirectory(workspace, { recursive: true })
  yield* fs.writeFileString(path.join(workspace, 'hello.txt'), 'hello from the workspace\n')
  const scope = yield* Effect.scope
  const context = yield* Effect.context<Layer.Success<typeof platformLayer>>()
  const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
  // The stub plays the cloud: a created server "boots" by running the worker its user data describes, in-process.
  const boot = (server: StubServer) =>
    Effect.gen(function* () {
      const init = cloudInit(server.userData)
      yield* Effect.forkIn(
        Effect.scoped(runWorker({ ...init, homeDirectory: path.join(root, 'servers', String(server.id)), tools: ['node'] })).pipe(
          Effect.provideContext(context),
          Effect.ignore,
        ),
        scope,
      )
    })
  const stub = yield* hetznerStub({ bootPolls: options.bootPolls ?? 2, onCreate: boot })
  const services = yield* Layer.build(
    Layer.mergeAll(SqlitePlatform.node({ filename: path.join(root, 'compute.sqlite') }), Workspace.layer(workspace), ShellJobs.layer, memoryUsageStore),
  )
  const kernel = yield* makeKernel([
    toolsCorePlugin(),
    fleetPlugin({ coordinator }),
    runsPlugin({ lease: 2_000, heartbeat: 500 }),
    usagePlugin,
    computePlugin({ enrollTimeoutMs: 5_000 }),
    hetznerComputePlugin({ resolveSecret, pollIntervalMs: 5, costMicrosPerHour: 1_000_000, ...options, apiUrl: stub.apiUrl }),
  ]).pipe(Effect.provideContext(services))

  return { kernel, stub, workspace }
})

describe('compute-hetzner against a local Hetzner API stub', () => {
  it.live(
    'provision creates a server whose cloud-init starts the worker, fleet.run runs on it, release deletes it and records the cost',
    () =>
      live(
        Effect.gen(function* () {
          const { kernel, stub, workspace } = yield* setup()
          const providers = yield* kernel.invoke(computeProviders, {})
          assert.deepInclude(
            providers.find(provider => provider.provider === 'hetzner'),
            { configured: true, costMicrosPerHour: 1_000_000 },
          )

          const machine = yield* kernel.invoke(computeProvision, { provider: 'hetzner', machineId: 'h1', spec: { labels: ['cloud'], region: 'nbg1' } })
          assert.strictEqual(machine.state, 'ready')
          const [server] = [...stub.servers.values()]
          assert.deepInclude(server, { serverType: 'cx23', location: 'nbg1', image: 'ubuntu-24.04' })
          assert.deepStrictEqual(server?.labels, { 'notrecode-machine': 'h1', notrecode: 'compute' })
          assert.isAtLeast(stub.requests.filter(request => request.method === 'GET' && /\/servers\/\d+$/.test(request.path)).length, 3, 'polled until running')

          // The run ships the workspace it names to the worker: without one there is no `hello.txt` to read.
          const ran = yield* kernel.invoke(fleetRun, {
            command: 'IFS= read -r line < hello.txt; printf "%s\\n" "$line"',
            labels: ['cloud'],
            workspace,
          })
          assert.strictEqual(ran.result.stdout, 'hello from the workspace\n')

          const released = yield* kernel.invoke(computeRelease, { machineId: 'h1', confirm: true })
          assert.strictEqual(released.state, 'released')
          assert.strictEqual(stub.servers.size, 0, 'the server is deleted')
          assert.isFalse((yield* kernel.invoke(fleetWorkers, {})).some(worker => worker.id === 'h1'))
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'model' })
          assert.deepStrictEqual(
            usage.groups.map(group => [group.key, group.calls, group.costMicros]),
            [['hetzner', 1, released.costMicros]],
          )

          // The token travels only as the bearer header and inside the user data's env-file line.
          const tokens = stub.requests.map(request => request.authorization)
          assert.isTrue(tokens.every(header => header === `Bearer ${stubToken}`))
          assert.isFalse(stub.requests.some(request => request.body.includes(stubToken) || request.query.includes(stubToken)))
          const userData = server?.userData ?? ''
          const enrollment = cloudInit(userData).token
          assert.isAbove(enrollment.length, 10)
          // The prefix is spelled once: the env var name has been renamed once already (MAOCODE_ → NOTRECODE_),
          // and a fixed slice length silently under-read the line then (the rename landed and the slice stayed 40).
          const envLine = `printf 'NOTRECODE_ENROLLMENT_TOKEN=%s\\n' '`
          assert.deepStrictEqual(
            userData
              .split('\n')
              .filter(line => line.includes(enrollment))
              .map(line => line.slice(0, envLine.length)),
            [envLine],
          )
          assert.include(userData, 'rm -f worker.env')
        }),
      ),
    // 10 s: a durable provisioning run on sqlite, a WebSocket coordinator and an in-process worker; ~0.2–0.8 s idle, seconds when other suites load the CPU.
    10_000,
  )

  it.live('destroy is idempotent: it deletes every labelled server, then succeeds with none left and with a null handle', () =>
    live(
      Effect.gen(function* () {
        const { kernel, stub } = yield* setup()
        const created = yield* kernel.invoke(computeAdapterCreate, { provider: 'hetzner', machineId: 'h2', spec: {} })
        assert.strictEqual(stub.servers.size, 0, 'create bills nothing: no server yet')
        const start = {
          provider: 'hetzner',
          machineId: 'h2',
          handle: created.handle,
          spec: {},
          coordinatorUrl: 'ws://127.0.0.1:9',
          token: Redacted.make('one-time'),
        }
        yield* kernel.invoke(computeAdapterStart, start)
        // A resumed provisioning starts again: the first server (its token spent) is replaced, not duplicated.
        yield* kernel.invoke(computeAdapterStart, start)
        assert.strictEqual(stub.servers.size, 1)
        yield* kernel.invoke(computeAdapterDestroy, { provider: 'hetzner', machineId: 'h2', handle: created.handle })
        assert.strictEqual(stub.servers.size, 0)
        yield* kernel.invoke(computeAdapterDestroy, { provider: 'hetzner', machineId: 'h2', handle: created.handle })
        yield* kernel.invoke(computeAdapterDestroy, { provider: 'hetzner', machineId: 'h2', handle: null })
        assert.strictEqual(stub.requests.filter(request => request.method === 'DELETE').length, 2)
      }),
    ),
  )

  it.live(
    'Hetzner errors fail with a recovery hint, and a failed provision deletes what it created',
    () =>
      live(
        Effect.gen(function* () {
          const { kernel, stub } = yield* setup()
          stub.control.failCreate = { status: 422, code: 'invalid_input' }
          const invalid = yield* Effect.flip(
            kernel.invoke(computeAdapterStart, {
              provider: 'hetzner',
              machineId: 'h3',
              handle: 'h3',
              spec: { image: 'no-such-image' },
              coordinatorUrl: 'ws://127.0.0.1:9',
              token: Redacted.make('one-time'),
            }),
          )
          assert.instanceOf(invalid, ComputeFailure)
          assert.include(invalid.message, 'invalid_input')
          assert.include('hint' in invalid ? invalid.hint : '', 'serverType, location and image')

          stub.control.failCreate = { status: 403, code: 'resource_limit_exceeded' }
          const failed = yield* Effect.flip(kernel.invoke(computeProvision, { provider: 'hetzner', machineId: 'h4' }))
          assert.strictEqual(failed._tag, 'ComputeFailure')
          const machine = yield* kernel.invoke(computeGet, { machineId: 'h4' })
          assert.strictEqual(machine.state, 'failed')
          assert.include(machine.reason ?? '', 'resource_limit_exceeded')
          assert.strictEqual(stub.servers.size, 0)
        }),
      ),
    // 10 s: a durable provisioning run on sqlite, a WebSocket coordinator and an in-process worker; ~0.2–0.8 s idle, seconds when other suites load the CPU.
    10_000,
  )

  it.live(
    'a server that never reaches running fails provisioning with a hint and is deleted by the compensation',
    () =>
      live(
        Effect.gen(function* () {
          const { kernel, stub } = yield* setup({ bootPolls: 1_000_000, bootTimeoutMs: 50 })
          const exit = yield* Effect.exit(kernel.invoke(computeProvision, { provider: 'hetzner', machineId: 'h5' }))
          assert.isTrue(Exit.isFailure(exit))
          assert.include(String(exit), 'did not reach running')
          assert.strictEqual(stub.servers.size, 0, 'compensation deleted the server')
        }),
      ),
    // 10 s: a durable provisioning run on sqlite, a WebSocket coordinator and an in-process worker; ~0.2–0.8 s idle, seconds when other suites load the CPU.
    10_000,
  )

  it.live('a token that does not resolve or that Hetzner refuses is ComputeNotConfigured naming the secret', () =>
    live(
      Effect.gen(function* () {
        const unresolved = yield* setup({ token: 'secret:OTHER' })
        const missing = yield* Effect.flip(unresolved.kernel.invoke(computeAdapterCreate, { provider: 'hetzner', machineId: 'h6', spec: {} }))
        assert.instanceOf(missing, ComputeNotConfigured)
        assert.include(missing.message, 'NOTRECODE_SECRET_OTHER')

        const refused = yield* setup({ resolveSecret: () => Effect.succeed(Redacted.make('wrong')) })
        const denied = yield* Effect.flip(refused.kernel.invoke(computeAdapterCreate, { provider: 'hetzner', machineId: 'h7', spec: {} }))
        assert.instanceOf(denied, ComputeNotConfigured)
        assert.include(denied.hint, 'secret:HCLOUD_TOKEN')
        assert.notInclude(JSON.stringify(refused.stub.requests.map(request => request.body)), 'wrong')

        const noResolver = yield* setup({ resolveSecret: undefined })
        const listed = (yield* noResolver.kernel.invoke(computeProviders, {})).find(provider => provider.provider === 'hetzner')
        assert.isFalse(listed?.configured)
        assert.include(listed?.hint ?? '', 'notre serve')
      }),
    ),
  )
})
