import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Deferred, Effect, Fiber, Layer, Option, PubSub, Ref, Result, Schema, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { fleetDrain, fleetExec, fleetRun, fleetWorkers } from '../src/contracts.ts'
import { makeCoordinator, type CoordinatorEvent } from '../src/coordinator.ts'
import type { HostReading } from '../src/host-reading.ts'
import { fleetEnroll, fleetPlugin } from '../src/index.ts'
import { type CoordinatorMessage, CoordinatorMessageJson, fleetWireVersions, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { live, makeWorkspace } from './cluster.ts'

/**
 * A worker slot is taken before the first snapshot await, not when the first frame is sent. Two calls that start while
 * one is still hashing its workspace must not both believe the same slot is free: the second one is refused before it
 * snapshots anything, or a 1-slot worker receives work it cannot run and its "full" verdict arrives after the damage.
 *
 * The worker here is a hand-written WebSocket client (as `wire-version.test.ts` and `old-worker-stream.test.ts` use), so
 * a test can hold the exchange at an exact step: holding `Prepare` keeps the first attempt admitted and unfinished while
 * the second, third and fourth arrive, and the frames it received are the launch count the assertions read.
 */

const workerId = 'worker-1'

/** A worker that advertises one slot over a real loopback WebSocket. */
const capabilities = { cpus: 1, slots: 1, tools: ['node'], platform: 'test', streams: true } as const

/** The next coordinator event that matches, from a subscription taken before the action that publishes it. */
const awaitEvent = (subscription: PubSub.Subscription<CoordinatorEvent>, match: (event: CoordinatorEvent) => boolean) =>
  Stream.fromSubscription(subscription).pipe(
    Stream.filter(match),
    Stream.runHead,
    Effect.timeoutOption('5 seconds'),
    Effect.flatMap(matched =>
      Option.isNone(matched)
        ? Effect.die(new Error('the coordinator published no matching event within 5 s'))
        : Option.match(matched.value, {
            onNone: () => Effect.die(new Error('the coordinator published no matching event within 5 s')),
            onSome: value => Effect.succeed(value),
          }),
    ),
  )

/** The frames one scripted session received, in order: a launch count is the `RunCommand`/`RunStream` entries. */
const received = (frames: Ref.Ref<ReadonlyArray<string>>) => Ref.get(frames)

/** What one scripted connection answers: a `Need` for the snapshot, then a result for whatever runs. */
const scriptedSession = (input: {
  readonly url: string
  readonly token: string
  readonly workerId: string
  readonly reading?: HostReading | undefined
  /** Hold every `Prepare` unanswered: the first attempt stays admitted and its sync never completes. */
  readonly holdPrepare?: boolean
  readonly frames: Ref.Ref<ReadonlyArray<string>>
  /** Completes when the first `Prepare` arrives: the attempt is admitted and preparing. */
  readonly preparing: Deferred.Deferred<void>
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* Socket.makeWebSocket(input.url)
      const writer = yield* socket.writer
      const send = (message: WorkerMessage) => writer.write(Schema.encodeSync(WorkerMessageJson)(message))
      const pull = yield* Socket.readerString(socket)
      // The reader starts before the `Hello`: a WebSocket only flushes to a peer whose frames are read, so a write with
      // no reader parked behind it never reaches the coordinator.
      yield* Effect.forkScoped(
        pull.pipe(
          Effect.flatMap(texts =>
            Effect.gen(function* () {
              for (const text of texts) {
                const decoded = Schema.decodeUnknownOption(CoordinatorMessageJson)(text)
                if (Option.isNone(decoded)) continue
                const frame: CoordinatorMessage = decoded.value
                yield* Ref.update(input.frames, current => [...current, frame._tag])
                if (frame._tag === 'Prepare') {
                  yield* Deferred.succeed(input.preparing, undefined)
                  if (input.holdPrepare === true) continue
                  yield* send({ _tag: 'Need', requestId: frame.requestId, missing: [] })
                } else if (frame._tag === 'Blobs') {
                  yield* send({ _tag: 'Ready', requestId: frame.requestId })
                } else if (frame._tag === 'RunCommand') {
                  yield* send({
                    _tag: 'CommandDone',
                    requestId: frame.requestId,
                    result: {
                      command: frame.command,
                      cwd: frame.cwd,
                      status: 'exited',
                      exitCode: 0,
                      stdout: 'ok\n',
                      stderr: '',
                      durationMs: 1,
                      ranOn: input.workerId,
                    },
                  })
                } else if (frame._tag === 'RunStream') {
                  yield* send({ _tag: 'StreamDone', requestId: frame.requestId, exitCode: 0, signal: null, timedOut: false })
                }
              }
            }),
          ),
          Effect.forever,
          Effect.ignore,
        ),
      )
      const hello: WorkerMessage = {
        _tag: 'Hello',
        token: input.token,
        workerId: input.workerId,
        capabilities: { ...capabilities },
        cachedBlobs: [],
        wireVersions: [...fleetWireVersions],
      }
      yield* send(input.reading === undefined ? hello : { ...hello, reading: input.reading })
      // The session lives until its scope closes: the forked reader is what answers for it.
      yield* Effect.never
    }),
  )

/** A coordinator, a kernel with the fleet plugin and a scripted worker: the fixture every case below drives. */
const startAdmission = (options: { readonly minFreeDiskBytes?: number | undefined } = {}) =>
  Effect.gen(function* () {
    const base = { leaseTtlMs: 60_000, heartbeatMs: 10_000 }
    const coordinator = yield* makeCoordinator(options.minFreeDiskBytes === undefined ? base : { ...base, minFreeDiskBytes: options.minFreeDiskBytes })
    const services = yield* Layer.build(Layer.merge(Workspace.layer('/admission-installation'), ShellJobs.layer))
    const kernel = yield* makeKernel([toolsCorePlugin(), fleetPlugin({ coordinator })]).pipe(Effect.provide(services))
    const enrollment = yield* kernel.invoke(fleetEnroll, {})

    const connect = (input: { readonly workerId?: string | undefined; readonly reading?: HostReading | undefined; readonly holdPrepare?: boolean }) =>
      Effect.gen(function* () {
        const frames = yield* Ref.make<ReadonlyArray<string>>([])
        const preparing = yield* Deferred.make<void>()
        const joined = { url: enrollment.url, token: enrollment.token, workerId: input.workerId ?? workerId, frames, preparing }
        const measured = input.reading === undefined ? joined : { ...joined, reading: input.reading }
        const connection = yield* Effect.forkScoped(scriptedSession(input.holdPrepare === true ? { ...measured, holdPrepare: true } : measured))
        // The Hello is written, but the coordinator enrolls it on its own read loop: wait for the join so no call races it.
        const joinedLive = yield* coordinator.awaitWorker(measured.workerId).pipe(Effect.timeoutOption('5 seconds'))
        if (Option.isNone(joinedLive)) return yield* Effect.die(new Error(`${measured.workerId} did not join within 5 s`))

        return { frames, preparing, connection }
      })
    return { coordinator, kernel, enrollment, connect }
  })

/** The typed error a refused call carries, or a failed assertion when the call was admitted after all. */
const refusalOf = <A, E>(outcome: Option.Option<Result.Result<A, E>>): E => {
  assert.isTrue(Option.isSome(outcome), 'the call was refused instead of waiting for a slot')
  const result = Option.getOrThrow(outcome)
  assert.isTrue(Result.isFailure(result), 'a refused call fails rather than succeeding')
  if (Result.isSuccess(result)) throw new Error('unreachable')
  return result.failure
}

/** One named `fleet.run` call, bounded: a call that is admitted would wait on the held `Prepare`, so a timeout is the red. */
const namedRun = (kernel: KernelShape, root: string, id: string = workerId) =>
  Effect.result(kernel.invoke(fleetRun, { command: 'echo second', workspace: root, workerId: id, timeoutMs: 60_000 })).pipe(Effect.timeoutOption('2 seconds'))

describe('fleet execution admission', () => {
  // 30 s: a real coordinator, kernel and loopback WebSocket client, plus three bounded refusal windows.
  it.live(
    'a name, an auto remote-only call and a pinned stream are refused while the only slot prepares',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startAdmission()
          const workspace = yield* makeWorkspace([])
          const worker = yield* cluster.connect({ holdPrepare: true })
          const first = yield* Effect.forkChild(
            cluster.kernel.invoke(fleetRun, { command: 'echo first', workspace: workspace.root, workerId, timeoutMs: 60_000 }),
          )
          yield* Deferred.await(worker.preparing)

          // The attempt is admitted and its `Prepare` is out, so the slot is taken before the result is known. One slot,
          // one reservation: the sync's own `Prepare` counts inside the ticket, not beside it.
          assert.strictEqual(cluster.coordinator.outstanding(workerId), 1, 'the admitted attempt holds exactly one slot')
          const shown = yield* cluster.kernel.invoke(fleetWorkers, {})
          assert.strictEqual(shown.find(row => row.id === workerId)?.outstanding, 1, 'fleet.workers shows the reservation while it prepares')

          const named = yield* namedRun(cluster.kernel, workspace.root)
          refusalOf(named)
          const auto = yield* Effect.result(cluster.kernel.invoke(fleetRun, { command: 'echo auto', workspace: workspace.root, placement: 'remote' })).pipe(
            Effect.timeoutOption('2 seconds'),
          )
          refusalOf(auto)
          const pinned = yield* Effect.result(
            Stream.runDrain(
              cluster.kernel.stream(fleetExec, { workerId, binary: process.execPath, args: ['-e', 'console.log(1)'], workspace: workspace.root }),
            ),
          ).pipe(Effect.timeoutOption('2 seconds'))
          refusalOf(pinned)

          // No second dispatch reached the worker: one `Prepare`, and nothing that would have spawned a program.
          assert.deepStrictEqual((yield* received(worker.frames)).filter(tag => tag === 'Prepare').length, 1, 'the refusals were decided before a second sync')
          assert.deepStrictEqual(
            (yield* received(worker.frames)).filter(tag => tag === 'RunCommand' || tag === 'RunStream'),
            [],
            'no program was ever spawned',
          )

          // Interrupting the admitted attempt gives the slot back: the next call may take it.
          yield* Fiber.interrupt(first)
          assert.strictEqual(cluster.coordinator.outstanding(workerId), 0, 'an interrupted call frees its reservation')
          const freed = yield* cluster.kernel.invoke(fleetWorkers, {})
          assert.strictEqual(freed.find(row => row.id === workerId)?.outstanding, 0, 'fleet.workers agrees the slot is back')
        }),
      ),
    30_000,
  )

  // 20 s: two real loopback WebSocket clients, one low-disk and one unmeasured.
  it.live(
    'a low disk refuses a named call and an unmeasured worker is admitted, as a generic call falls back here',
    () =>
      live(
        Effect.gen(function* () {
          const gib = 1024 ** 3
          const cluster = yield* startAdmission({ minFreeDiskBytes: 8 * gib })
          const workspace = yield* makeWorkspace([])
          const low = yield* cluster.connect({ workerId: 'low-1', reading: { freeDiskBytes: 1 * gib, freeMemoryBytes: 4 * gib, sampledAtMs: 0 } })

          const refused = yield* Effect.result(cluster.kernel.invoke(fleetRun, { command: 'echo hi', workspace: workspace.root, workerId: 'low-1' }))
          assert.strictEqual(refused._tag, 'Failure')
          if (refused._tag === 'Failure') {
            assert.strictEqual(refused.failure._tag, 'PlacementFailed')
            assert.include(refused.failure.message, 'free disk')
            assert.include(refused.failure.message, 'low-1')
          }
          assert.deepStrictEqual(
            (yield* received(low.frames)).filter(tag => tag === 'Prepare'),
            [],
            'a disk-short worker never received the snapshot',
          )

          // An ordinary generic call keeps its local fallback: a fleet it cannot place does not make the call fail.
          const local = yield* cluster.kernel.invoke(fleetRun, { command: 'echo here', workspace: workspace.root })
          assert.strictEqual(local.placement.chosen, 'local')
          assert.strictEqual(local.result.ranOn, 'local')
          assert.include(local.result.stdout, 'here')

          // A worker that reported no reading is unknown, not zero: it is admitted and runs the call.
          const unknown = yield* cluster.connect({ workerId: 'unknown-1' })
          const placed = yield* cluster.kernel.invoke(fleetRun, { command: 'echo hi', workspace: workspace.root, workerId: 'unknown-1' })
          assert.strictEqual(placed.placement.chosen, 'remote')
          assert.strictEqual(placed.result.ranOn, 'unknown-1')
          assert.strictEqual(placed.result.stdout, 'ok\n')
          assert.strictEqual(cluster.coordinator.outstanding('unknown-1'), 0, 'a settled call releases its reservation')
          assert.strictEqual((yield* received(unknown.frames)).filter(tag => tag === 'RunCommand').length, 1, 'the unmeasured worker ran it once')
        }),
      ),
    20_000,
  )

  // 20 s: a real coordinator and drain, one held `Prepare`, one drain that must report it instead of calling it idle.
  it.live(
    'a drain sees the admitted attempt as outstanding, and a new call is refused while it drains',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startAdmission()
          const workspace = yield* makeWorkspace([])
          const worker = yield* cluster.connect({ holdPrepare: true })
          const first = yield* Effect.forkChild(
            cluster.kernel.invoke(fleetRun, { command: 'echo first', workspace: workspace.root, workerId, timeoutMs: 60_000 }),
          )
          yield* Deferred.await(worker.preparing)

          // The drain must wait for the admitted attempt: a reservation is work in flight, not a free slot.
          const subscription = yield* PubSub.subscribe(cluster.coordinator.events)
          const draining = yield* Effect.forkChild(cluster.kernel.invoke(fleetDrain, { workerId, timeoutMs: 5_000, confirm: true }))
          const started = yield* awaitEvent(subscription, event => event._tag === 'WorkerDraining' && event.workerId === workerId)
          assert.strictEqual(started._tag, 'WorkerDraining', 'the drain announced itself before waiting on the reservation')

          const during = yield* namedRun(cluster.kernel, workspace.root)
          const failure = refusalOf(during)
          assert.strictEqual(failure._tag, 'PlacementFailed')
          assert.include(
            failure._tag === 'PlacementFailed' ? failure.hint : '',
            'notre fleet machines',
            'the refusal names the command that shows who is not draining',
          )
          assert.deepStrictEqual((yield* received(worker.frames)).filter(tag => tag === 'Prepare').length, 1, 'a draining worker got no second sync')

          // The attempt ends, the drain settles with nothing left and answers 0.
          yield* Fiber.interrupt(first)
          const settled = yield* Fiber.join(draining)
          assert.strictEqual(settled.outstanding, 0, 'the drain finished once the reservation was released')
        }),
      ),
    20_000,
  )

  // 30 s: a loopback session that disconnects and rejoins under the same id.
  it.live(
    'a rejoin under the same id does not inherit the admitted slot, and the interrupted attempt frees it',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startAdmission()
          const workspace = yield* makeWorkspace([])
          const worker = yield* cluster.connect({ holdPrepare: true })
          const first = yield* Effect.forkChild(
            cluster.kernel.invoke(fleetRun, { command: 'echo first', workspace: workspace.root, workerId, timeoutMs: 60_000 }),
          )
          yield* Deferred.await(worker.preparing)
          assert.strictEqual(cluster.coordinator.outstanding(workerId), 1, 'the attempt holds its slot')

          const subscription = yield* PubSub.subscribe(cluster.coordinator.events)
          yield* Fiber.interrupt(worker.connection)
          const lostEvent = yield* awaitEvent(subscription, event => event._tag === 'WorkerLost' && event.workerId === workerId)
          assert.strictEqual(lostEvent._tag, 'WorkerLost', 'the coordinator forgot the session the attempt was admitted on')

          // The worker comes back under the same id: a new session, which does not inherit what the old one was admitted
          // for. The attempt fails with the loss, it is never transferred to the session that joined.
          const rejoined = yield* cluster.connect({ holdPrepare: true })
          const lost = yield* Fiber.await(first)
          assert.isTrue(lost._tag === 'Failure', 'the attempt admitted to the old session fails instead of running on the new one')
          assert.deepStrictEqual(
            (yield* Ref.get(rejoined.frames)).filter(tag => tag === 'Prepare' || tag === 'RunCommand'),
            [],
            'nothing the old session was admitted for was sent to the one that joined',
          )
          assert.strictEqual(cluster.coordinator.outstanding(workerId), 0, 'no reservation survived the rejoin')
        }),
      ),
    30_000,
  )
})
