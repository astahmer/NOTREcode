import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Deferred, Effect, Fiber, FileSystem, Path, PubSub, Stream } from 'effect'
import type { CoordinatorEvent } from '../src/coordinator.ts'
import { defaultCostModel, fleetDrain, fleetEnroll, fleetRun, fleetWorkers, testsPlan, testsRun } from '../src/index.ts'
import type { CoordinatorMessage } from '../src/protocol.ts'
import { runWorker } from '../src/worker.ts'
import { expectedOutput, type FixtureTest, live, makeWorkspace, startCluster, testPath, waitForEmptyRunDirectories } from './cluster.ts'
import { hostedTestFleetPlugin } from '../src/testing.ts'

// Wall-clock claims (remote faster than local, tiny-job latency, time to recover from a kill) live in verification/bench/wall-clock.ts.
const tests = (count: number, ms: number, historicalMs?: number): ReadonlyArray<FixtureTest> =>
  Array.from({ length: count }, (_, index) => ({ name: `t${String(index + 1).padStart(2, '0')}`, ms, historicalMs, fails: index === 2 }))

const outcomes = (results: ReadonlyArray<{ readonly path: string; readonly exitCode: number; readonly output: string }>) =>
  results.map(result => `${result.path} ${result.exitCode} ${result.output}`)

const expectedOutcomes = (fixture: ReadonlyArray<FixtureTest>) =>
  Effect.forEach(
    [...fixture].sort((left, right) => left.name.localeCompare(right.name)),
    test => Effect.map(expectedOutput(test), output => `${testPath(test)} ${test.fails ? 1 : 0} ${output}`),
  )

const firstEvent = <T extends CoordinatorEvent['_tag']>(
  subscription: PubSub.Subscription<CoordinatorEvent>,
  tag: T,
  where: (event: Extract<CoordinatorEvent, { _tag: T }>) => boolean,
) =>
  Stream.fromSubscription(subscription).pipe(
    Stream.filter((event): event is Extract<CoordinatorEvent, { _tag: T }> => event._tag === tag),
    Stream.filter(where),
    Stream.runHead,
  )

/**
 * Every test here boots a cluster and runs real node test processes; the seven tests run concurrently. Spawning costs
 * 250–500 ms per process on macOS (see tools-core's shell tests) and much more on a loaded machine, so the deadline is
 * generous: it only bounds a hung run.
 */
const deadline = 30_000

describe.concurrent('fleet', () => {
  it.live(
    'workers join with an enrollment token and advertise capabilities; a bad token is denied',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 2 })
          const workers = yield* cluster.kernel.invoke(fleetWorkers, {})
          assert.deepStrictEqual(workers.map(worker => worker.id).sort(), ['worker-1', 'worker-2'])
          assert.isTrue(workers.every(worker => worker.cpus > 0 && worker.slots === 1 && worker.tools.includes('node') && worker.cachedBlobs === 0))
          assert.isTrue(workers.every(worker => worker.platform.length > 0))
          const host = yield* Host
          assert.isTrue(workers.every(worker => worker.arch === host.arch))

          const events = yield* PubSub.subscribe(cluster.coordinator.events)
          const refused = yield* Effect.flip(Effect.scoped(runWorker({ ...cluster.join('intruder'), token: 'forged', slots: 1 })))
          assert.include(refused.message, 'enrollment denied')
          const denied = yield* firstEvent(events, 'EnrollmentDenied', () => true)
          assert.isTrue(denied._tag === 'Some' && denied.value.workerId === 'intruder')
          assert.strictEqual((yield* cluster.kernel.invoke(fleetWorkers, {})).length, 2)
        }),
      ),
    deadline,
  )

  it.live(
    'a tiny job stays local without hashing the workspace, and matches a forced remote run',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 2 })
          const fixture = tests(1, 10)
          const workspace = yield* makeWorkspace(fixture)
          const input = { workspace: workspace.root, files: workspace.files, localSlots: 1 }
          const run = yield* cluster.kernel.invoke(testsRun, input)
          assert.strictEqual(run.placement.chosen, 'local')
          assert.strictEqual(run.placement.reason, 'local-below-remote-floor')
          assert.isUndefined(run.placement.snapshotId)
          assert.isUndefined(run.placement.remote)
          assert.deepStrictEqual(outcomes(run.results), yield* expectedOutcomes(fixture))
          assert.isTrue(run.results.every(result => result.ranOn === 'local'))

          const forcedRemote = yield* cluster.kernel.invoke(testsRun, { ...input, placement: 'remote' })
          assert.strictEqual(forcedRemote.placement.reason, 'forced')
          assert.deepStrictEqual(outcomes(forcedRemote.results), outcomes(run.results))
          assert.isTrue(forcedRemote.results.every(result => result.ranOn.startsWith('worker-')))
        }),
      ),
    deadline,
  )

  it.live(
    'a big job (by history) shards across 3 workers and gives the same results as local',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 3 })
          // The planner sees 3 × 1000 ms of history; the files themselves finish at once, so the run is cheap.
          const fixture = tests(3, 0, 1_000)
          const workspace = yield* makeWorkspace(fixture)
          const input = { workspace: workspace.root, files: workspace.files, localSlots: 1 }
          const remote = yield* cluster.kernel.invoke(testsRun, input)
          assert.strictEqual(remote.placement.chosen, 'remote')
          assert.strictEqual(remote.placement.reason, 'remote-cheaper')
          assert.strictEqual(remote.placement.local.totalMs, 3 * 1_070)
          assert.strictEqual(remote.placement.remote?.shards.length, 3)
          assert.isDefined(remote.placement.snapshotId)
          assert.deepStrictEqual(outcomes(remote.results), yield* expectedOutcomes(fixture))
          assert.deepStrictEqual([...new Set(remote.results.map(result => result.ranOn))].sort(), ['worker-1', 'worker-2', 'worker-3'])

          const local = yield* cluster.kernel.invoke(testsRun, { ...input, localSlots: 3, placement: 'local' })
          assert.strictEqual(local.placement.reason, 'forced')
          assert.deepStrictEqual(outcomes(local.results), outcomes(remote.results))
        }),
      ),
    deadline,
  )

  it.live(
    'a slow link keeps the run local after hashing; the workspace root comes from workspace.root; no worker falls back',
    () =>
      live(
        Effect.gen(function* () {
          const fixture = tests(3, 0, 10)
          const workspace = yield* makeWorkspace(fixture)
          // No `workspace` input: the root is resolved through tools-core's `workspace.root` operation.
          const slowLink = yield* startCluster({ workers: 3, workspaceRoot: workspace.root, costModel: { ...defaultCostModel, bandwidthBytesPerMs: 1 } })
          const empty = yield* startCluster({ workers: 0 })
          const input = { files: workspace.files, localSlots: 1 }
          const plan = yield* slowLink.kernel.invoke(testsPlan, input)
          assert.strictEqual(plan.chosen, 'local')
          assert.strictEqual(plan.reason, 'local-cheaper')
          assert.isDefined(plan.snapshotId)
          assert.isAbove(plan.remote?.transferBytes ?? 0, 0)
          const noWorkers = yield* empty.kernel.invoke(testsPlan, input)
          assert.strictEqual(noWorkers.reason, 'no-eligible-workers')
          assert.include(noWorkers.summary, 'fleet.enroll')
          // Forcing remote without a worker is an error with a recovery path, not a silent local run.
          const forcedNoWorker = yield* Effect.flip(empty.kernel.invoke(testsPlan, { ...input, placement: 'remote' }))
          assert.strictEqual(forcedNoWorker._tag, 'PlacementFailed')
          assert.include(forcedNoWorker._tag === 'PlacementFailed' ? forcedNoWorker.hint : '', 'fleet.enroll')

          const localCommand = yield* empty.kernel.invoke(fleetRun, { command: 'echo here', workspace: workspace.root })
          assert.strictEqual(localCommand.placement.chosen, 'local')
          assert.strictEqual(localCommand.placement.reason, 'no-eligible-workers')
          assert.strictEqual(localCommand.result.ranOn, 'local')
          assert.strictEqual(localCommand.result.stdout, 'here\n')
        }),
      ),
    deadline,
  )

  it.live(
    'a second run transfers only the changed and new files',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 2 })
          const fixture = tests(2, 0)
          const workspace = yield* makeWorkspace(fixture)
          const input = { workspace: workspace.root, files: workspace.files, localSlots: 1, placement: 'remote' as const }
          const first = yield* cluster.kernel.invoke(testsRun, input)
          assert.strictEqual(first.synced.length, 2)
          assert.isTrue(first.synced.every(sync => sync.blobs === 2 + 3))

          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.writeFileString(path.join(workspace.root, 'tests', 't01.test.mjs'), '// edited, not committed\n', { flag: 'a' })
          yield* fs.writeFileString(path.join(workspace.root, 'src', 'untracked-helper.mjs'), 'export const helper = 1\n')
          const plan = yield* cluster.kernel.invoke(testsPlan, input)
          const second = yield* cluster.kernel.invoke(testsRun, input)
          assert.deepStrictEqual(
            second.synced.map(sync => sync.blobs),
            [2, 2],
          )
          assert.strictEqual(
            second.synced.reduce((total, sync) => total + sync.bytes, 0),
            plan.remote?.transferBytes ?? 0,
          )
          assert.deepStrictEqual(outcomes(second.results), yield* expectedOutcomes(fixture))
        }),
      ),
    deadline,
  )

  it.live(
    'fleet.run runs on a chosen worker, auto-picks one, and runs in a subdirectory of the snapshot',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 2 })
          const workspace = yield* makeWorkspace(tests(1, 0))
          const input = { workspace: workspace.root }

          // Shell builtins only: a spawned external binary goes through whatever `PATH` the host has, and a cold or
          // page-starved one (Nix store, under memory pressure) can take seconds to exec.
          const chosen = yield* cluster.kernel.invoke(fleetRun, {
            ...input,
            command: 'read -r first < lib.mjs; echo "$first"; exit 3',
            workerId: 'worker-2',
            cwd: 'src',
          })
          assert.deepStrictEqual(chosen.placement, {
            chosen: 'remote',
            reason: 'chosen-worker',
            summary: 'caller asked for worker worker-2',
            workerId: 'worker-2',
          })
          assert.strictEqual(chosen.result.ranOn, 'worker-2')
          assert.strictEqual(chosen.result.status, 'exited')
          assert.strictEqual(chosen.result.exitCode, 3)
          assert.strictEqual(chosen.result.cwd, 'src')
          assert.include(chosen.result.stdout, '// Busy-waits')

          const auto = yield* cluster.kernel.invoke(fleetRun, { ...input, command: 'for file in src/*; do echo "$file"; done' })
          assert.strictEqual(auto.placement.chosen, 'remote')
          assert.strictEqual(auto.placement.reason, 'auto-picked-worker')
          assert.strictEqual(auto.result.cwd, '.')
          assert.include(auto.result.stdout, 'lib.mjs')
        }),
      ),
    deadline,
  )

  it.live(
    'a run with no workspace ships no snapshot: a cwd holding a database and .env never reaches the worker',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-cwd-' })
          yield* fs.writeFileString(path.join(cwd, 'notrecode.sqlite'), 'installation identity seeds')
          yield* fs.writeFileString(path.join(cwd, '.env'), 'REMOTE_TOKEN=secret')
          yield* fs.writeFileString(path.join(cwd, 'notes.md'), 'project notes')
          const cluster = yield* startCluster({ workers: 1, workspaceRoot: cwd })

          const run = yield* cluster.kernel.invoke(fleetRun, { command: 'ls -A; cat notrecode.sqlite .env notes.md 2>/dev/null; echo done' })
          assert.strictEqual(run.placement.chosen, 'remote')
          assert.strictEqual(run.result.ranOn, 'worker-1')
          // The worker got an empty workspace: no database, no .env, and no project file either.
          assert.strictEqual(run.result.stdout, 'done\n')
          assert.deepStrictEqual(yield* fs.readDirectory(path.join(cluster.homes, 'worker-1', 'runs')), [])
        }),
      ),
    deadline,
  )

  it.live(
    'a snapshot of an explicit workspace excludes secrets before anything is synced',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const cluster = yield* startCluster({ workers: 1 })
          const workspace = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-secrets-' })
          for (const directory of ['src', 'data', '.git']) yield* fs.makeDirectory(path.join(workspace, directory), { recursive: true })
          yield* fs.writeFileString(path.join(workspace, 'notes.txt'), 'shipped\n')
          yield* fs.writeFileString(path.join(workspace, 'src', 'app.mjs'), 'export const app = 1\n')
          yield* fs.writeFileString(path.join(workspace, 'data', 'notrecode.sqlite'), 'installation identity seeds')
          yield* fs.writeFileString(path.join(workspace, '.env'), 'REMOTE_TOKEN=secret')
          yield* fs.writeFileString(path.join(workspace, 'id_ed25519'), '-----BEGIN OPENSSH PRIVATE KEY-----')
          yield* fs.writeFileString(path.join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n')

          const listed = yield* cluster.kernel.invoke(fleetRun, { workspace, command: 'find . -type f | sort', placement: 'remote', fresh: true })
          assert.strictEqual(listed.result.ranOn, 'worker-1')
          assert.deepStrictEqual(listed.result.stdout.trim().split('\n'), ['./notes.txt', './src/app.mjs'])
          const runs = path.join(cluster.homes, 'worker-1', 'runs')
          assert.deepStrictEqual(yield* fs.readDirectory(runs), [], 'the run directory is deleted before the reply')

          const failed = yield* cluster.kernel.invoke(fleetRun, { workspace, command: 'exit 3', placement: 'remote', fresh: true })
          assert.strictEqual(failed.result.exitCode, 3)
          assert.deepStrictEqual(yield* fs.readDirectory(runs), [], 'a failed run cleans up too')
        }),
      ),
    deadline,
  )

  it.live(
    'a worker keeps the run directory only when asked, for debugging',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const cluster = yield* startCluster({ workers: 1, keepRunDirectories: true })
          const workspace = yield* makeWorkspace(tests(1, 0))
          const run = yield* cluster.kernel.invoke(fleetRun, { workspace: workspace.root, command: 'echo kept', placement: 'remote' })
          assert.strictEqual(run.result.stdout, 'kept\n')
          assert.strictEqual((yield* fs.readDirectory(path.join(cluster.homes, 'worker-1', 'runs'))).length, 1)
        }),
      ),
    deadline,
  )

  it.live(
    'a file the workspace can run stays runnable on the worker, and a plain one stays plain',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const cluster = yield* startCluster({ workers: 1 })
          const workspace = yield* makeWorkspace(tests(1, 0))
          yield* fs.writeFileString(path.join(workspace.root, 'fake-cli.sh'), '#!/bin/sh\necho ran\n')
          yield* fs.chmod(path.join(workspace.root, 'fake-cli.sh'), 0o755)
          const run = yield* cluster.kernel.invoke(fleetRun, {
            workspace: workspace.root,
            command: './fake-cli.sh && test ! -x package.json && echo plain',
            placement: 'remote',
          })
          assert.strictEqual(run.result.stdout, 'ran\nplain\n', run.result.stderr)
        }),
      ),
    deadline,
  )

  it.live(
    'a tests.run deletes its snapshot on every synced worker when the run ends',
    () =>
      live(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const cluster = yield* startCluster({ workers: 2 })
          const workspace = yield* makeWorkspace(tests(2, 0))
          const run = yield* cluster.kernel.invoke(testsRun, { workspace: workspace.root, files: workspace.files, localSlots: 1, placement: 'remote' })
          assert.strictEqual(run.placement.chosen, 'remote')
          assert.isTrue(run.results.every(result => result.ranOn.startsWith('worker-')))
          // Fire-and-forget: the worker deletes once the Release frame arrives, so the test polls instead of assuming.
          for (const workerId of ['worker-1', 'worker-2']) yield* waitForEmptyRunDirectories(path.join(cluster.homes, workerId, 'runs'))
        }),
      ),
    deadline,
  )

  it.live(
    'an interrupted tests.run releases its snapshot, deleted once the last shard ends',
    () =>
      live(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const cluster = yield* startCluster({ workers: 2 })
          // Each shard busy-waits 400 ms, so the cancel lands while a shard still runs.
          const workspace = yield* makeWorkspace(tests(2, 400))
          const events = yield* PubSub.subscribe(cluster.coordinator.events)
          const running = yield* Effect.forkScoped(
            cluster.kernel.invoke(testsRun, { workspace: workspace.root, files: workspace.files, localSlots: 1, placement: 'remote' }),
          )
          const dispatched = yield* firstEvent(events, 'ShardDispatched', () => true)
          assert.isTrue(dispatched._tag === 'Some', 'a shard was dispatched before the cancel')
          yield* Fiber.interrupt(running)
          for (const workerId of ['worker-1', 'worker-2']) yield* waitForEmptyRunDirectories(path.join(cluster.homes, workerId, 'runs'))
        }),
      ),
    deadline,
  )

  it.live(
    'keepRunDirectories keeps a tests.run snapshot too',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const cluster = yield* startCluster({ workers: 1, keepRunDirectories: true })
          const workspace = yield* makeWorkspace(tests(1, 0))
          yield* cluster.kernel.invoke(testsRun, { workspace: workspace.root, files: workspace.files, localSlots: 1, placement: 'remote' })
          assert.strictEqual((yield* fs.readDirectory(path.join(cluster.homes, 'worker-1', 'runs'))).length, 1)
        }),
      ),
    deadline,
  )

  it.live(
    'fleet.run runs here when asked, refuses an unknown worker and a cwd escape, and times out',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const workspace = yield* makeWorkspace(tests(1, 0))
          const input = { workspace: workspace.root }

          const here = yield* cluster.kernel.invoke(fleetRun, { ...input, command: 'echo local', placement: 'local' })
          assert.strictEqual(here.placement.chosen, 'local')
          assert.strictEqual(here.placement.reason, 'forced')
          assert.strictEqual(here.result.ranOn, 'local')
          assert.strictEqual(here.result.stdout, 'local\n')

          const missing = yield* Effect.flip(cluster.kernel.invoke(fleetRun, { ...input, command: 'echo nope', workerId: 'ghost' }))
          assert.strictEqual(missing._tag, 'NoSuchWorker')
          assert.deepStrictEqual(missing._tag === 'NoSuchWorker' ? [...missing.live].sort() : [], ['worker-1'])

          const escape = yield* Effect.flip(cluster.kernel.invoke(fleetRun, { ...input, command: 'echo nope', cwd: '../outside' }))
          assert.strictEqual(escape._tag, 'FleetFailure')
          assert.include(escape._tag === 'FleetFailure' ? escape.message : '', 'inside the workspace')

          const timedOut = yield* cluster.kernel.invoke(fleetRun, { ...input, command: 'sleep 5', placement: 'remote', timeoutMs: 250 })
          assert.strictEqual(timedOut.result.status, 'timedOut')
          assert.isNull(timedOut.result.exitCode)
        }),
      ),
    deadline,
  )

  it.live(
    'the runtime-hosted plugin owns its coordinator, and a joined worker reports readiness and every frame it handles',
    () =>
      live(
        Effect.gen(function* () {
          // No coordinator is passed in: the plugin builds (and scopes) its own, as the runtime's built-in does.
          const kernel = yield* makeKernel([hostedTestFleetPlugin({ listen: { port: 0 }, leaseTtlMs: 10_000, heartbeatMs: 1_000 })])
          const enrollment = yield* kernel.invoke(fleetEnroll, {})
          assert.match(enrollment.url, /^ws:\/\/[^:]+:\d+$/)

          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const workspace = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-hosted-workspace-' })
          yield* fs.writeFileString(path.join(workspace, 'note.txt'), 'from the host\n')
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-hosted-worker-' })

          const joined = yield* Deferred.make<void>()
          const frames = yield* PubSub.unbounded<CoordinatorMessage['_tag']>()
          yield* Effect.forkScoped(
            Effect.scoped(
              runWorker({
                url: enrollment.url,
                token: enrollment.token,
                workerId: 'hosted-1',
                homeDirectory: home,
                onJoined: Deferred.succeed(joined, undefined),
                onMessage: message => PubSub.publish(frames, message._tag),
              }),
            ),
          )
          yield* Deferred.await(joined)
          assert.deepStrictEqual(
            (yield* kernel.invoke(fleetWorkers, {})).map(worker => worker.id),
            ['hosted-1'],
          )

          const commandFrame = Stream.fromPubSub(frames).pipe(
            Stream.filter(tag => tag === 'RunKept'),
            Stream.runHead,
          )
          const watching = yield* Effect.forkScoped(commandFrame)
          const ran = yield* kernel.invoke(fleetRun, { command: 'read -r note < note.txt; echo "$note"', workspace, placement: 'remote' })
          assert.strictEqual(ran.result.ranOn, 'hosted-1')
          assert.strictEqual(ran.result.stdout, 'from the host\n')
          assert.isTrue((yield* Fiber.join(watching))._tag === 'Some', 'the worker observer saw the command frame')
        }),
      ),
    deadline,
  )

  it.live(
    'labels place fleet.run on a matching worker and never fall back here; a worker-bound token works once; a drained worker leaves',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const workspace = yield* makeWorkspace(tests(1, 0))
          const input = { workspace: workspace.root }
          const bound = yield* cluster.kernel.invoke(fleetEnroll, { workerId: 'gpu-1' })
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const join = (workerId: string) => ({ url: bound.url, token: bound.token, workerId, homeDirectory: path.join(cluster.homes, workerId) })
          const stolen = yield* Effect.exit(Effect.scoped(runWorker(join('thief'))))
          assert.include(String(stolen), 'bound to worker gpu-1')
          const joined = yield* Deferred.make<void>()
          yield* Effect.forkScoped(Effect.scoped(runWorker({ ...join('gpu-1'), labels: ['gpu', 'region=eu'], onJoined: Deferred.succeed(joined, undefined) })))
          yield* Deferred.await(joined)
          const replay = yield* Effect.exit(Effect.scoped(runWorker({ ...join('gpu-1'), homeDirectory: path.join(cluster.homes, 'replay') })))
          assert.include(String(replay), 'unknown or expired')

          const ran = yield* cluster.kernel.invoke(fleetRun, { ...input, command: 'echo on-gpu', labels: ['gpu'] })
          assert.deepStrictEqual([ran.placement.reason, ran.result.ranOn, ran.result.stdout], ['auto-picked-worker', 'gpu-1', 'on-gpu\n'])
          const missing = yield* Effect.flip(cluster.kernel.invoke(fleetRun, { ...input, command: 'echo nope', labels: ['tpu'] }))
          assert.strictEqual(missing._tag, 'PlacementFailed')
          assert.include(missing.message, 'nothing provisions workers on demand')
          const wrong = yield* Effect.flip(cluster.kernel.invoke(fleetRun, { ...input, command: 'echo nope', labels: ['gpu'], workerId: 'worker-1' }))
          assert.strictEqual(wrong._tag, 'PlacementFailed')

          assert.deepStrictEqual(yield* cluster.kernel.invoke(fleetDrain, { workerId: 'gpu-1', timeoutMs: 1_000, confirm: true }), {
            workerId: 'gpu-1',
            outstanding: 0,
          })
          assert.deepStrictEqual(
            (yield* cluster.kernel.invoke(fleetWorkers, {})).map(worker => worker.id),
            ['worker-1'],
          )
          assert.isTrue(yield* fs.exists(path.join(cluster.homes, 'gpu-1')))
        }),
      ),
    deadline,
  )
})
