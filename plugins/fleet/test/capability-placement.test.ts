import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Option, PubSub, Ref, Result, Schema, Scope } from 'effect'
import { Socket } from 'effect/socket'
import { fleetRun, FleetRunInput, fleetWorkers, testsPlan, testsRun } from '../src/contracts.ts'
import { CoordinatorMessage, fleetWireVersions, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { makeFrameDecoder } from '../src/wire.ts'
import { live, makeWorkspace, startCluster } from './cluster.ts'

/**
 * A worker says which machine it is and which checkouts it holds; a caller may require one architecture (hard) and prefer a
 * repository (soft). These tests are hand-written WebSocket clients enrolled on a real coordinator — the shape
 * `old-worker-stream.test.ts` and `wire-version.test.ts` use — because the claim is about what a worker *advertises*, and
 * this process cannot pretend to run on two architectures at once.
 */

// `Blobs` arrives as a binary frame, so this fixture reads frames the way a worker does.
const decodeCoordinatorFrame = makeFrameDecoder(CoordinatorMessage)
const encodeWorkerFrame = Schema.encodeSync(WorkerMessageJson)
const decodeWorkerFrame = Schema.decodeUnknownExit(WorkerMessageJson)
const decodeFleetRunInput = Schema.decodeUnknownExit(FleetRunInput)

interface WireWorker {
  readonly id: string
  /** Every frame the coordinator wrote to this worker, in order. */
  readonly frames: Ref.Ref<ReadonlyArray<CoordinatorMessage>>
  /** The files of every `RunShard` frame, in order. */
  readonly shards: Ref.Ref<ReadonlyArray<ReadonlyArray<string>>>
  readonly commands: Ref.Ref<ReadonlyArray<string>>
  readonly welcomed: Deferred.Deferred<void>
  /** Closes this machine's socket: what a worker losing its connection looks like to the coordinator. */
  readonly stop: Effect.Effect<void>
}

/**
 * One enrolled worker with the capabilities a test chooses: it answers `Prepare` with every blob it does not hold (none,
 * so nothing is worth sending twice), `Blobs` with `Ready`, `RunShard` with one result per file, and `RunCommand` with a
 * success. Closing it is a loss; enrolling the same id again is a rejoin under a new incarnation.
 */
const connectWorker = (input: {
  readonly url: string
  readonly token: string
  readonly id: string
  readonly arch?: string | undefined
  readonly repositories?: ReadonlyArray<string> | undefined
  readonly slots?: number | undefined
  /** Called with each `RunShard` frame's files before it is answered: a test's signal that this machine got work. */
  readonly onShard?: ((files: ReadonlyArray<string>) => Effect.Effect<void>) | undefined
}): Effect.Effect<WireWorker, never, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const frames = yield* Ref.make<ReadonlyArray<CoordinatorMessage>>([])
    const shards = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
    const commands = yield* Ref.make<ReadonlyArray<string>>([])
    const welcomed = yield* Deferred.make<void>()
    const closed = yield* Ref.make(false)
    const stop = Effect.suspend(() =>
      Effect.flatMap(Ref.get(closed), shut => (shut ? Effect.void : Effect.andThen(Ref.set(closed, true), Scope.close(scope, Exit.void)))),
    )
    yield* Effect.addFinalizer(() => stop)
    const advertised: Extract<WorkerMessage, { _tag: 'Hello' }>['capabilities'] = {
      cpus: 1,
      slots: input.slots ?? 1,
      tools: ['node'],
      platform: 'test',
      streams: true,
    }
    // Only what this machine says about itself: a worker before these fields sends neither key, and the coordinator admits it.
    const attesting = input.arch === undefined ? advertised : { ...advertised, arch: input.arch }
    const capabilities = input.repositories === undefined ? attesting : { ...attesting, repositories: [...input.repositories] }
    const hello: WorkerMessage = {
      _tag: 'Hello',
      token: input.token,
      workerId: input.id,
      capabilities,
      cachedBlobs: [],
      wireVersions: [...fleetWireVersions],
    }
    const body = Effect.gen(function* () {
      const socket = yield* Socket.makeWebSocket(input.url)
      const writer = yield* socket.writer
      const { pull } = yield* socket.reader
      const answer = (frame: CoordinatorMessage): Effect.Effect<void, Socket.SocketError> =>
        Effect.gen(function* () {
          yield* Ref.update(frames, list => [...list, frame])
          if (frame._tag === 'Welcome') return yield* Deferred.succeed(welcomed, undefined).pipe(Effect.asVoid)
          if (frame._tag === 'Prepare')
            return yield* writer.write(encodeWorkerFrame({ _tag: 'Need', requestId: frame.requestId, missing: frame.manifest.map(entry => entry.hash) }))
          if (frame._tag === 'Blobs') return yield* writer.write(encodeWorkerFrame({ _tag: 'Ready', requestId: frame.requestId }))
          if (frame._tag === 'RunShard') {
            yield* Ref.update(shards, list => [...list, frame.files])
            if (input.onShard !== undefined) yield* input.onShard(frame.files)
            const results = frame.files.map(path => ({ path, exitCode: 0, output: `ok ${path}`, durationMs: 1, ranOn: input.id }))
            return yield* writer.write(encodeWorkerFrame({ _tag: 'ShardDone', requestId: frame.requestId, results }))
          }
          if (frame._tag === 'RunCommand') {
            yield* Ref.update(commands, list => [...list, frame.command])
            return yield* writer.write(
              encodeWorkerFrame({
                _tag: 'CommandDone',
                requestId: frame.requestId,
                result: {
                  command: frame.command,
                  cwd: frame.cwd,
                  status: 'exited',
                  exitCode: 0,
                  stdout: `ok on ${input.id}`,
                  stderr: '',
                  durationMs: 1,
                  ranOn: input.id,
                },
              }),
            )
          }
          // `Release` and the workspace frames are fire-and-forget: this fixture holds nothing to hand back.
          yield* Effect.void
        })
      yield* writer.write(encodeWorkerFrame(hello))
      yield* pull.pipe(
        Effect.flatMap(texts =>
          Effect.forEach(
            texts,
            frame => Effect.flatMap(decodeCoordinatorFrame(frame), decoded => (Result.isFailure(decoded) ? Effect.void : answer(decoded.success))),
            { discard: true },
          ),
        ),
        Effect.forever,
        Effect.ignore,
      )
    })
    yield* Effect.forkIn(Effect.scoped(body), scope)

    return { id: input.id, frames, shards, commands, welcomed, stop }
  })

/** What `startCluster` answers: the coordinator, the kernel and the enrollment a fixture worker joins with. */
type Cluster = Effect.Success<ReturnType<typeof startCluster>>

/**
 * Waits until the coordinator reports this id lost: the socket close reached it, so the session that held it is gone and
 * the next join under the id is a new incarnation rather than a duplicate.
 */
const awaitLost = (cluster: Cluster, id: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const events = yield* PubSub.subscribe(cluster.coordinator.events)
      while ((yield* cluster.coordinator.liveWorkers).some(worker => worker.id === id)) yield* PubSub.take(events)
    }),
  ).pipe(Effect.timeout('5 seconds'))

/** Enrolls one fixture worker on a running cluster and waits for its session. */
const joinWorker = (
  cluster: Cluster,
  input: {
    readonly id: string
    readonly arch?: string | undefined
    readonly repositories?: ReadonlyArray<string> | undefined
    readonly slots?: number | undefined
    readonly onShard?: ((files: ReadonlyArray<string>) => Effect.Effect<void>) | undefined
  },
) =>
  Effect.gen(function* () {
    const enrollment = cluster.join(input.id)
    const worker = yield* connectWorker({ url: enrollment.url, token: enrollment.token, ...input })
    const greeted = yield* Deferred.await(worker.welcomed).pipe(Effect.timeoutOption('5 seconds'))
    assert.isTrue(Option.isSome(greeted), `${input.id} was never welcomed, so its session is not live`)
    yield* cluster.coordinator.awaitWorker(input.id)

    return worker
  })

const frameTags = (worker: WireWorker) => Effect.map(Ref.get(worker.frames), frames => frames.map(frame => frame._tag))

describe('fleet placement filters by architecture and uses checkout hints', () => {
  // 15 s: real loopback WebSocket clients on a real coordinator; no process is spawned.
  it.live(
    'a command for one architecture runs on that machine and the other one is never written to',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          const x64 = yield* joinWorker(cluster, { id: 'box-x64', arch: 'x64' })
          const arm = yield* joinWorker(cluster, { id: 'box-arm', arch: 'arm64' })

          const onX64 = yield* cluster.kernel.invoke(fleetRun, { command: 'uname -m', arch: 'x64', placement: 'remote' })
          assert.strictEqual(onX64.placement.workerId, 'box-x64')
          assert.strictEqual(onX64.result.ranOn, 'box-x64')
          assert.deepStrictEqual(yield* Ref.get(x64.commands), ['uname -m'])
          // The machine nobody asked for heard nothing past the handshake: a placement filter is not a delivery.
          assert.deepStrictEqual(yield* frameTags(arm), ['Welcome'])

          const onArm = yield* cluster.kernel.invoke(fleetRun, { command: 'uname -m', arch: 'arm64', placement: 'remote' })
          assert.strictEqual(onArm.placement.workerId, 'box-arm')
          assert.strictEqual(onArm.result.ranOn, 'box-arm')
        }),
      ),
    15_000,
  )

  // 15 s: two enrolled fixtures; the refusal is what this case measures.
  it.live(
    'an explicitly named worker on another architecture is refused with a hint, and runs nothing',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          const x64 = yield* joinWorker(cluster, { id: 'box-x64', arch: 'x64' })

          const refused = yield* Effect.flip(cluster.kernel.invoke(fleetRun, { command: 'uname -m', workerId: 'box-x64', arch: 'arm64' }))
          assert.strictEqual(refused._tag, 'PlacementFailed')
          if (refused._tag !== 'PlacementFailed') return
          assert.include(refused.message, 'x64')
          assert.include(refused.message, 'arm64')
          assert.notStrictEqual(refused.hint, '', 'a refusal with no next step is a dead end')
          assert.deepStrictEqual(yield* Ref.get(x64.commands), [], 'a refused placement sends no command')
          assert.deepStrictEqual(yield* frameTags(x64), ['Welcome'])
        }),
      ),
    15_000,
  )

  // 15 s: a fleet whose every machine has the wrong architecture; nothing is spawned.
  it.live(
    'a hard architecture never falls back to this machine, with auto placement or when asked for locally',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          yield* joinWorker(cluster, { id: 'box-x64', arch: 'x64' })
          yield* joinWorker(cluster, { id: 'box-ancient' })

          // Auto placement with a hard architecture is a requirement, exactly as labels are: no local fallback.
          const noMatch = yield* Effect.flip(cluster.kernel.invoke(fleetRun, { command: 'uname -m', arch: 'arm64' }))
          assert.strictEqual(noMatch._tag, 'PlacementFailed')
          if (noMatch._tag !== 'PlacementFailed') return
          assert.include(noMatch.message, 'arm64')

          // A worker that reported no architecture cannot attest one, so it is not a candidate either.
          assert.notInclude(noMatch.message, 'box-ancient runs')

          const forcedLocal = yield* Effect.flip(cluster.kernel.invoke(fleetRun, { command: 'uname -m', arch: 'arm64', placement: 'local' }))
          assert.strictEqual(forcedLocal._tag, 'PlacementFailed')
          if (forcedLocal._tag !== 'PlacementFailed') return
          assert.include(forcedLocal.message, 'arm64')
          assert.notStrictEqual(forcedLocal.hint, '')
        }),
      ),
    15_000,
  )

  // 15 s: two equal machines, so only the cheap ranking inputs can decide between them.
  it.live(
    'the checkout hint breaks a tie between equal machines and leaves the established ranking alone otherwise',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          yield* joinWorker(cluster, { id: 'box-a', arch: 'x64', repositories: ['checkout-a', 'shared'] })
          yield* joinWorker(cluster, { id: 'box-b', arch: 'x64', repositories: ['checkout-b'] })

          const preferred = yield* cluster.kernel.invoke(fleetRun, { command: 'true', preferRepository: 'checkout-b', placement: 'remote' })
          assert.strictEqual(preferred.placement.workerId, 'box-b', 'the machine holding the checkout wins the tie')

          // No machine holds it: the hint is a preference, so the fewest-requests/lowest-id order decides as before.
          const absent = yield* cluster.kernel.invoke(fleetRun, { command: 'true', preferRepository: 'checkout-z', placement: 'remote' })
          assert.strictEqual(absent.placement.workerId, 'box-a')

          const plain = yield* cluster.kernel.invoke(fleetRun, { command: 'true', placement: 'remote' })
          assert.strictEqual(plain.placement.workerId, 'box-a', 'a run with no hint places as it always did')
        }),
      ),
    15_000,
  )

  // 15 s: a hand-written wire payload, as a deployed worker sends it.
  it.live(
    'a worker from before these fields still decodes, and a malformed repository key is refused at the wire',
    () =>
      live(
        Effect.sync(() => {
          const legacy =
            '{"_tag":"Hello","token":"token","workerId":"old-1","capabilities":{"cpus":1,"slots":1,"tools":["node"],"platform":"legacy"},"cachedBlobs":[]}'
          assert.isTrue(Exit.isSuccess(decodeWorkerFrame(legacy)), 'an old hello carries no repositories and no arch, and must still enroll')

          const withKeys = (repositories: ReadonlyArray<string>) =>
            JSON.stringify({
              _tag: 'Hello',
              token: 'token',
              workerId: 'new-1',
              capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'test', arch: 'arm64', repositories },
              cachedBlobs: [],
            })
          assert.isTrue(Exit.isSuccess(decodeWorkerFrame(withKeys(['checkout-a', 'a.b-c_d']))))
          assert.isFalse(Exit.isSuccess(decodeWorkerFrame(withKeys(['Checkout A']))), 'a repository key is lower-case letters, digits, dot, dash, underscore')
          assert.isFalse(Exit.isSuccess(decodeWorkerFrame(withKeys(['checkout-a', 'checkout-a']))), 'a key listed twice is not two repositories')
          assert.isFalse(Exit.isSuccess(decodeWorkerFrame(withKeys(Array.from({ length: 33 }, (_, index) => `repo-${index}`)))), 'at most 32 keys')

          // The same rule on the calls a person makes, and `unknown` is never an architecture anybody can ask for.
          assert.isFalse(Exit.isSuccess(decodeFleetRunInput({ command: 'true', arch: 'unknown' })))
          assert.isFalse(Exit.isSuccess(decodeFleetRunInput({ command: 'true', arch: 'ARM64' })))
          assert.isFalse(Exit.isSuccess(decodeFleetRunInput({ command: 'true', preferRepository: 'Checkout A' })))
          assert.isTrue(Exit.isSuccess(decodeFleetRunInput({ command: 'true', arch: 'arm64', preferRepository: 'checkout-a' })))
        }),
      ),
    15_000,
  )

  // 15 s: two enrolled fixtures and one query.
  it.live(
    'fleet.workers forwards the checkouts a worker holds and says nothing for one that never sent them',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          yield* joinWorker(cluster, { id: 'box-arm', arch: 'arm64', repositories: ['checkout-a', 'checkout-b'] })
          yield* joinWorker(cluster, { id: 'box-old' })

          const listed = yield* cluster.kernel.invoke(fleetWorkers, {})
          const arm = listed.find(worker => worker.id === 'box-arm')
          const old = listed.find(worker => worker.id === 'box-old')
          assert.deepStrictEqual(arm?.repositories, ['checkout-a', 'checkout-b'])
          assert.strictEqual(arm?.arch, 'arm64')
          assert.isUndefined(old?.repositories, 'a worker that sent no repositories is not reported as holding none')
        }),
      ),
    15_000,
  )

  // 20 s: a real workspace hash, two enrolled fixtures and a real sync exchange.
  it.live(
    'every shard of a remote test run lands on the requested architecture',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          const armA = yield* joinWorker(cluster, { id: 'arm-a', arch: 'arm64' })
          const armB = yield* joinWorker(cluster, { id: 'arm-b', arch: 'arm64' })
          const x64 = yield* joinWorker(cluster, { id: 'x64-a', arch: 'x64' })
          const workspace = yield* makeWorkspace([
            { name: 'first', ms: 1, historicalMs: 400 },
            { name: 'second', ms: 1, historicalMs: 400 },
            { name: 'third', ms: 1, historicalMs: 400 },
          ])

          const run = yield* cluster.kernel.invoke(testsRun, { workspace: workspace.root, files: workspace.files, localSlots: 1, arch: 'arm64' })
          assert.strictEqual(run.placement.chosen, 'remote')
          assert.strictEqual(run.results.length, 3)
          for (const result of run.results) assert.include(['arm-a', 'arm-b'], result.ranOn)
          assert.strictEqual(run.ranLocallyAfterLoss, 0)
          assert.deepStrictEqual(yield* Ref.get(x64.shards), [], 'the wrong architecture received no shard')
          assert.isAtLeast((yield* Ref.get(armA.shards)).length + (yield* Ref.get(armB.shards)).length, 1)
        }),
      ),
    20_000,
  )

  // 20 s: a worker loss mid-shard, with a wrong-architecture machine standing by as the only "replacement".
  it.live(
    'a lost shard that needs one architecture is neither rerun on the machine that left nor run here',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          const left = yield* Deferred.make<void>()
          const arm = yield* joinWorker(cluster, {
            id: 'arm-a',
            arch: 'arm64',
            onShard: () => Deferred.succeed(left, undefined).pipe(Effect.asVoid),
          })
          const x64 = yield* joinWorker(cluster, { id: 'x64-a', arch: 'x64' })
          const workspace = yield* makeWorkspace([{ name: 'only', ms: 1, historicalMs: 400 }])

          const running = yield* Effect.forkScoped(
            Effect.flip(cluster.kernel.invoke(testsRun, { workspace: workspace.root, files: workspace.files, localSlots: 1, arch: 'arm64' })),
          )
          yield* Deferred.await(left).pipe(Effect.timeout('10 seconds'))
          // The machine dies holding the shard; no other arm64 machine is left, and the x64 one cannot stand in.
          yield* arm.stop
          const failed = yield* Fiber.join(running).pipe(Effect.timeout('10 seconds'))
          assert.strictEqual(failed._tag, 'PlacementFailed')
          if (failed._tag !== 'PlacementFailed') return
          assert.include(failed.message, 'arm64')
          assert.notStrictEqual(failed.hint, '')
          assert.deepStrictEqual(yield* Ref.get(x64.shards), [], 'an incompatible machine never receives a hard-arch shard')
        }),
      ),
    20_000,
  )

  // 15 s: one socket close and one rejoin under the same id, as a machine that changed architecture would.
  it.live(
    'a shard is checked against the session that is live now, not the one it was planned on',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          const first = yield* joinWorker(cluster, { id: 'flip', arch: 'arm64' })
          yield* first.stop
          yield* awaitLost(cluster, 'flip')
          const again = yield* joinWorker(cluster, { id: 'flip', arch: 'x64' })

          const refused = yield* Effect.flip(
            cluster.coordinator.runShard({ workerId: 'flip', snapshotId: 'snapshot-1', shard: 0, attempt: 1, files: ['tests/a.test.mjs'], arch: 'arm64' }),
          )
          assert.strictEqual(refused._tag, 'WorkerUnavailable')
          if (refused._tag === 'WorkerUnavailable') assert.include(refused.message, 'arm64')
          assert.deepStrictEqual(yield* Ref.get(again.shards), [], 'the frame is never sent when the live session cannot run it')

          // The same shard, described for what the live session actually is, goes through.
          const ran = yield* cluster.coordinator.runShard({
            workerId: 'flip',
            snapshotId: 'snapshot-1',
            shard: 0,
            attempt: 2,
            files: ['tests/a.test.mjs'],
            arch: 'x64',
          })
          assert.deepStrictEqual(
            ran.map(result => result.ranOn),
            ['flip'],
          )
        }),
      ),
    15_000,
  )

  // 20 s: two plans over one real workspace, plus one real run for the byte count.
  it.live(
    'a checkout hint never counts as synced bytes and does not change the transfer a plan estimates',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          yield* joinWorker(cluster, { id: 'repo-a', arch: 'x64', repositories: ['checkout-a'] })
          yield* joinWorker(cluster, { id: 'repo-b', arch: 'x64', repositories: ['checkout-b'] })
          const workspace = yield* makeWorkspace([
            { name: 'first', ms: 1, historicalMs: 400 },
            { name: 'second', ms: 1, historicalMs: 400 },
          ])

          const plain = yield* cluster.kernel.invoke(testsPlan, { workspace: workspace.root, files: workspace.files, localSlots: 1, placement: 'remote' })
          const hinted = yield* cluster.kernel.invoke(testsPlan, {
            workspace: workspace.root,
            files: workspace.files,
            localSlots: 1,
            placement: 'remote',
            preferRepository: 'checkout-b',
          })
          assert.strictEqual(hinted.remote?.transferBytes, plain.remote?.transferBytes, 'a hint moves no bytes')
          // The hint only reorders equal-cost choices, and the machine holding the checkout is the first shard's now.
          assert.strictEqual(hinted.remote?.shards[0]?.workerId, 'repo-b')
          assert.strictEqual(plain.remote?.shards[0]?.workerId, 'repo-a')

          const run = yield* cluster.kernel.invoke(testsRun, {
            workspace: workspace.root,
            files: workspace.files,
            localSlots: 1,
            placement: 'remote',
            preferRepository: 'checkout-b',
          })
          // What a worker reports as synced is the blobs it received: the hint adds no number to it.
          const synced = run.synced.reduce((total, stats) => total + stats.bytes, 0)
          assert.strictEqual(synced, plain.remote?.transferBytes, 'synced bytes are the workspace bytes, never a hint')
        }),
      ),
    20_000,
  )
})
