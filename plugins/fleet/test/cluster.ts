import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type Plugin } from '@notrecode/kernel/plugin'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Effect, FileSystem, Layer, Path, Schedule } from 'effect'
import { Digest } from 'effect/crypto'
import type { CostModel, TestFile } from '../src/contracts.ts'
import { fleetEnroll, fleetPlugin } from '../src/index.ts'
import { runWorker } from '../src/worker.ts'
import { spawnWorkerProcess } from './worker-process.ts'
import { makeTestCoordinator } from '../src/testing.ts'

export interface FixtureTest {
  readonly name: string
  /** Real busy-wait inside the test file. */
  readonly ms: number
  /** What the planner is told the file took last time; defaults to `ms`. Lets a test plan a "big job" without paying for it. */
  readonly historicalMs?: number | undefined
  readonly fails?: boolean
}

const library = `// Busy-waits so the duration is real CPU time, then returns a value that depends only on the name (Web Crypto, no imports).
export const work = async (ms, name) => {
  const end = performance.now() + ms
  let spins = 0
  while (performance.now() < end) spins++
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(name)))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 12)
}
`

/** The test files import a library the snapshot has to carry, so a sync is more than the test files themselves. */
const testSource = (test: FixtureTest) =>
  `import { work } from '../src/lib.mjs'\nconsole.log('${test.fails ? 'not ok' : 'ok'} ${test.name} ' + (await work(${test.ms}, '${test.name}')))\nprocess.exit(${test.fails ? 1 : 0})\n`

/** Provided once per test, as an entry point would. */
export const platformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom, NodeSocket.layerWebSocketConstructor)

/** Where `workspace.root` points when a test does not pass `workspace` to a fleet operation. */
const installationRoot = '/fleet-installation'

const textEncoder = new TextEncoder()

export const expectedOutput = Effect.fn('fleet fixture expected-output')(function* (test: FixtureTest) {
  const digest = yield* Digest.Digest
  const nameHash = yield* digest.digestHex(Digest.sha256, textEncoder.encode(test.name))

  return `${test.fails ? 'not ok' : 'ok'} ${test.name} ${nameHash.slice(0, 12)}`
})

export const testPath = (test: FixtureTest) => `tests/${test.name}.test.mjs`

/** A throwaway workspace: a shared library, one node script per test, and padding so snapshots have realistic weight. */
export const makeWorkspace = Effect.fn('fleet fixture workspace')(function* (tests: ReadonlyArray<FixtureTest>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-workspace-' })
  yield* fs.makeDirectory(path.join(root, 'tests'), { recursive: true })
  yield* fs.makeDirectory(path.join(root, 'src'), { recursive: true })
  yield* fs.makeDirectory(path.join(root, 'node_modules', 'ignored'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }))
  yield* fs.writeFileString(path.join(root, 'src', 'lib.mjs'), library)
  yield* fs.writeFileString(
    path.join(root, 'src', 'data.json'),
    JSON.stringify({ rows: Array.from({ length: 2_000 }, (_, index) => ({ index, label: `row-${index}` })) }),
  )
  yield* fs.writeFileString(path.join(root, 'node_modules', 'ignored', 'index.js'), 'export {}')
  yield* Effect.forEach(tests, test => fs.writeFileString(path.join(root, testPath(test)), testSource(test)), { discard: true })

  const files: ReadonlyArray<TestFile> = tests.map(test => ({ path: testPath(test), historicalMs: test.historicalMs ?? test.ms }))
  return { root, files }
})

/** Runs a scoped effect with every platform service the kernel, the coordinator and a worker need. */
export const live = <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.scoped(body).pipe(Effect.provide(platformLayer))

/** A worker deletes a run's directory once its last shard ends: poll the runs directory until it is empty. */
export const waitForEmptyRunDirectories = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.readDirectory(directory).pipe(Effect.repeat({ schedule: Schedule.spaced('25 millis'), until: entries => entries.length === 0 }))
  }).pipe(Effect.timeout('10 seconds'))

/**
 * A coordinator, the kernel and workers. `workers` run in this process (`runWorker` over a real loopback WebSocket, real
 * `node` test processes); `processes` are separate OS processes running `worker-main.ts`, and cost a Node boot each, so
 * only tests whose claim is cross-process (kill -9) ask for them. Leases are long by default, so a loaded machine cannot
 * expire a live worker; the worker-loss test shortens them.
 */
export const startCluster = Effect.fn('fleet cluster start')(function* (input: {
  readonly workers: number
  readonly processes?: number
  readonly leaseTtlMs?: number
  readonly heartbeatMs?: number
  readonly costModel?: CostModel | undefined
  readonly workspaceRoot?: string
  /** Slots each in-process worker advertises. Default 1: most cases want a fleet that saturates at once. */
  readonly slots?: number | undefined
  /** Debug-only worker setting: keep each run's materialized snapshot directory after it ends. */
  readonly keepRunDirectories?: boolean | undefined
  /** More plugins beside the fleet, e.g. one that contributes to fleet.candidates as tailscale does. */
  readonly plugins?: ReadonlyArray<Plugin> | undefined
  /** Output frames one stream may hold unconsumed; the coordinator's default when unset. */
  readonly streamWindow?: number | undefined
  /** `TunnelData` frames one tunnel may hold unread in each direction; the coordinator's default when unset. */
  readonly tunnelWindow?: number | undefined
  /** Content bytes per `Blobs` frame; the coordinator's default when unset. */
  readonly blobBatchBytes?: number | undefined
}) {
  const coordinator = yield* makeTestCoordinator({
    leaseTtlMs: input.leaseTtlMs ?? 10_000,
    heartbeatMs: input.heartbeatMs ?? 1_000,
    ...(input.streamWindow === undefined ? {} : { streamWindow: input.streamWindow }),
    ...(input.tunnelWindow === undefined ? {} : { tunnelWindow: input.tunnelWindow }),
    ...(input.blobBatchBytes === undefined ? {} : { blobBatchBytes: input.blobBatchBytes }),
  })
  const workspaceRoot = input.workspaceRoot ?? installationRoot
  const setupServices = yield* Layer.build(Layer.merge(Workspace.layer(workspaceRoot), ShellJobs.layer))
  const kernel = yield* makeKernel([toolsCorePlugin(), fleetPlugin({ coordinator, costModel: input.costModel }), ...(input.plugins ?? [])]).pipe(
    Effect.provide(setupServices),
  )
  const enrollment = yield* kernel.invoke(fleetEnroll, {})
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const homes = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-workers-' })
  const join = (workerId: string) => ({ url: enrollment.url, token: enrollment.token, workerId, homeDirectory: path.join(homes, workerId) })
  const processCount = input.processes ?? 0
  const processes = yield* Effect.forEach(
    Array.from({ length: processCount }, (_, index) => `process-${index + 1}`),
    workerId => spawnWorkerProcess(join(workerId)),
    { concurrency: 'unbounded' },
  )
  yield* Effect.forEach(
    Array.from({ length: input.workers }, (_, index) => `worker-${index + 1}`),
    workerId =>
      Effect.forkScoped(Effect.scoped(runWorker({ ...join(workerId), slots: input.slots ?? 1, keepRunDirectories: input.keepRunDirectories ?? false }))),
    { discard: true },
  )
  yield* coordinator.awaitWorkers(input.workers + processCount)

  return { coordinator, kernel, processes, homes, enrollment, join }
})
