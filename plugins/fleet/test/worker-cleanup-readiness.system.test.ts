import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Deferred, Effect, Exit, FileSystem, Option, Path, Queue, Ref, Schema } from 'effect'
import { Socket } from 'effect/socket'
import { CleanupEntry, type CleanupReport } from '../src/move-cleanup.ts'
import { type CoordinatorMessage, CoordinatorMessageJson, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { runWorker, type WorkerOptions } from '../src/worker.ts'
import { live } from './cluster.ts'

/**
 * The frame a coordinator sends before admission finishes must not execute. A worker's rejoin opens a fresh cleanup
 * epoch over the ledger the daemon before it left, and that pass is what proves the old epoch's snapshot roots, move
 * spools and processes are gone. Serving before it answers executes work on a machine whose state nobody proved clean,
 * and a pass that ends `blocked` — a record the worker cannot prove — is exactly the case a worker must refuse, not
 * serve through. `drained` is the only state that admits a frame.
 *
 * Every case runs a real `runWorker` over a real loopback WebSocket against a hand-rolled coordinator that greets the
 * worker and then queues one harmless request, on a home whose cleanup ledger a dead epoch really wrote.
 */
const deadline = 20_000

/** The request the coordinator queues right after `Welcome`, before the worker could possibly have admitted it. */
const queuedRequest: Extract<CoordinatorMessage, { _tag: 'RunCommand' }> = {
  _tag: 'RunCommand',
  requestId: 'req-1',
  snapshotId: 'snap-1',
  cwd: '.',
  command: 'printf ran > marker.txt',
}

/** A worker home under a temporary root: the ledger, the markers and the run directories all live in it. */
const fixture = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cleanup-readiness-' })
    const home = path.join(root, 'worker-1')
    yield* fs.makeDirectory(home, { recursive: true })

    return { home, fs, path }
  })

interface Seed {
  /** The ledger id, `<kind>:<key>`. */
  readonly id: string
  /** The directory the dead epoch left: the witness this test reads before and after the attempt. */
  readonly directory: string
  /**
   * Whether the marker the dead epoch wrote for that directory still holds its exact content. Without it the record
   * cannot be proven the worker's own, so the pass refuses it and the report is `blocked`.
   */
  readonly marker: boolean
}

/**
 * The ledger a daemon that died mid-turn leaves: one real directory the old epoch owned, a generation file so the next
 * open is a new epoch, and — for the sealed record — no marker to prove the directory is the worker's own.
 */
const seedOldEpoch = (home: string, seed: Seed) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const cleanupDirectory = path.join(home, 'cleanup')
    const markerDirectory = path.join(cleanupDirectory, 'markers')
    yield* fs.makeDirectory(markerDirectory, { recursive: true })
    yield* fs.makeDirectory(seed.directory, { recursive: true })
    yield* fs.writeFileString(path.join(seed.directory, 'payload.txt'), 'left by the epoch before\n')
    const resolved = path.resolve(seed.directory)
    const markerFile = path.join(markerDirectory, encodeURIComponent(seed.id))
    if (seed.marker) yield* fs.writeFileString(markerFile, `${seed.id}\n${resolved}\n`)
    const entry: CleanupEntry = {
      id: seed.id,
      kind: 'spool',
      worker: 'worker-1',
      epoch: 'worker-1:0',
      title: 'a move spool the last epoch left',
      pid: null,
      command: null,
      path: resolved,
      marker: markerFile,
      acquiredAt: 1,
    }
    yield* fs.writeFileString(path.join(cleanupDirectory, 'generation.json'), '{"generation":0}\n')
    yield* fs.writeFileString(path.join(cleanupDirectory, 'ledger.json'), `${JSON.stringify([entry], null, 2)}\n`)

    return { entry, markerFile }
  })

/** The ledger as it stands on disk: what a second daemon would open, and the record a refusal has to keep. */
const ledgerIds = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const text = yield* fs.readFileString(path.join(home, 'cleanup', 'ledger.json'))
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(CleanupEntry)))(text)

    return decoded.map(entry => entry.id)
  })

/**
 * The wire, without the product's coordinator: it greets each connection with a `Welcome` and immediately queues the
 * one request, so that frame is already on its way when admission decides. Every frame the worker sends is kept, and
 * `closed` completes when the worker ended the connection it was refused on. The read loop nests a chunk at a time, as
 * `coordinator.ts` does: one `pull` yields what arrived, and only the next one keeps the connection open.
 */
const greetingCoordinator = () =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1', maxPayload: 1024 * 1024 })
    const frames = yield* Queue.unbounded<WorkerMessage>()
    const closed = yield* Deferred.make<void>()
    const encode = Schema.encodeSync(CoordinatorMessageJson)
    yield* Effect.forkScoped(
      server
        .run(socket =>
          Effect.scoped(
            Effect.gen(function* () {
              const writer = yield* socket.writer
              const pull = yield* Socket.readerString(socket)
              const greeted = yield* Ref.make(false)
              let reading = true
              yield* Effect.ensuring(
                Effect.gen(function* () {
                  while (reading) {
                    for (const text of yield* pull) {
                      const frame = Schema.decodeUnknownOption(WorkerMessageJson)(text)
                      if (Option.isNone(frame)) continue
                      yield* Queue.offer(frames, frame.value)
                      if (frame.value._tag !== 'Hello') continue
                      // One welcome per connection: a second `Hello` on it is a worker this test did not ask for.
                      if (yield* Ref.getAndSet(greeted, true)) continue
                      yield* writer.write(encode({ _tag: 'Welcome', heartbeatMs: 1_000, wireVersion: 2 }))
                      yield* writer.write(encode(queuedRequest))
                    }
                  }
                }),
                // The worker ended this connection: the read this loop was parked on is what fails first.
                Deferred.done(closed, Exit.void),
              )
            }),
          ),
        )
        .pipe(Effect.ignore),
    )

    const address = server.address
    const port = address._tag === 'InetAddressV4' || address._tag === 'InetAddressV6' ? address.port : 0
    return { url: `ws://127.0.0.1:${port}`, frames, closed }
  })

/** One session, bounded: a session that never ends is a worker that served, which is the failure this test looks for. */
const session = (options: WorkerOptions) => Effect.scoped(runWorker(options)).pipe(Effect.timeoutOption('10 seconds'))

/** The first frame the worker sends that `matches`, once it arrives. */
const awaitFrame = (frames: Queue.Queue<WorkerMessage>, matches: (frame: WorkerMessage) => boolean): Effect.Effect<WorkerMessage> =>
  Queue.take(frames).pipe(Effect.flatMap(frame => (matches(frame) ? Effect.succeed(frame) : awaitFrame(frames, matches))))

/** The marker file the queued request would write: no marker means the request never ran. */
const markerOf = (path: Path.Path, home: string) => path.join(home, 'runs', queuedRequest.snapshotId, 'marker.txt')

describe('fleet worker cleanup readiness', () => {
  // 20 s: one real daemon over a loopback WebSocket, a real ledger, and a real `ps`-free refusal path.
  it.live(
    'a blocked old epoch cannot execute the first frame',
    () =>
      live(
        Effect.gen(function* () {
          const { home, fs, path } = yield* fixture()
          // The sealed record: a spool the dead epoch left with no marker proving it is this worker's own, so a pass can
          // only refuse it. That refusal is the witness the rest of the test reads.
          const witness = path.join(home, 'spool', 'left-behind')
          yield* seedOldEpoch(home, { id: 'spool:left-behind', directory: witness, marker: false })
          // The run directory the queued request would write its marker into, had the worker admitted it.
          yield* fs.makeDirectory(path.join(home, 'runs', queuedRequest.snapshotId), { recursive: true })
          const coordinator = yield* greetingCoordinator()
          const reports = yield* Ref.make<ReadonlyArray<CleanupReport>>([])
          const joined = yield* Ref.make(false)
          const ended = yield* Effect.exit(
            session({
              url: coordinator.url,
              token: 'enrollment-token',
              workerId: 'worker-1',
              homeDirectory: home,
              keepRunDirectories: true,
              onJoined: Ref.set(joined, true).pipe(Effect.asVoid),
              onReconcile: report => Ref.update(reports, seen => [...seen, report]).pipe(Effect.asVoid),
            }),
          )

          // The report is published before the refusal, and it is the pass's own: one refused record, nothing green.
          const published = yield* Ref.get(reports)
          assert.strictEqual(published.length, 1, 'the pass that blocked this home is published once')
          const report = published[0]
          assert.strictEqual(report?.state, 'blocked')
          assert.deepStrictEqual(
            report?.receipts.map(receipt => [receipt.id, receipt.state]),
            [['spool:left-behind', 'refused']],
          )
          assert.isFalse(yield* Ref.get(joined), 'a worker whose home did not drain never says it is ready')

          // A typed refusal names the home and the report, and the step that clears it: not a dead end, not a hang.
          assert.isTrue(Exit.isFailure(ended), 'the worker ends its session instead of serving the queued frame')
          const failure = Exit.isFailure(ended) ? Cause.findErrorOption(ended.cause) : Option.none()
          assert.isTrue(Option.isSome(failure), 'the session ends with a typed error, not a defect')
          const refusal = Option.getOrThrow(failure)
          assert.strictEqual(refusal._tag, 'WorkerError')
          assert.include(refusal.message, home, 'the refusal names the home whose cleanup blocked it')
          assert.include(refusal.message, 'blocked')
          assert.include(refusal.message, 'spool:left-behind', 'the refusal quotes the record the pass could not prove')
          assert.include(refusal.hint, 'notre worker join', 'the hint says how to come back once the record is cleared')

          // The connection is closed, and nothing this side could call a reply ever crossed it.
          yield* Deferred.await(coordinator.closed).pipe(Effect.timeout('10 seconds'))
          const sent = yield* Queue.takeAll(coordinator.frames)
          assert.isTrue(
            [...sent].every(frame => frame._tag !== 'CommandDone' && frame._tag !== 'Failed'),
            'no queued request is answered: a request admitted before the gate would come back complete',
          )
          assert.isFalse(yield* fs.exists(markerOf(path, home)), 'the queued command never ran')

          // The witness is untouched, and the record that could not be proven stays for the next pass.
          assert.isTrue(yield* fs.exists(witness), 'a record the pass refused keeps what it could not prove')
          assert.deepStrictEqual(yield* ledgerIds(home), ['spool:left-behind'], 'the refusal keeps its ledger record')
        }),
      ),
    deadline,
  )

  // 20 s: the same daemon, a ledger it can prove, and a real `sh` for the command it then admits.
  it.live(
    'a drained report precedes readiness and the queued command then completes',
    () =>
      live(
        Effect.gen(function* () {
          const { home, fs, path } = yield* fixture()
          // A record this epoch's pass can prove and reap: the marker holds the exact content the dead epoch wrote.
          const spool = path.join(home, 'spool', 'left-behind')
          yield* seedOldEpoch(home, { id: 'spool:left-behind', directory: spool, marker: true })
          yield* fs.makeDirectory(path.join(home, 'runs', queuedRequest.snapshotId), { recursive: true })
          const coordinator = yield* greetingCoordinator()
          const order = yield* Ref.make<ReadonlyArray<string>>([])
          const spoolAtReady = yield* Ref.make<Option.Option<boolean>>(Option.none())
          const reports = yield* Ref.make<ReadonlyArray<CleanupReport>>([])
          yield* Effect.forkScoped(
            session({
              url: coordinator.url,
              token: 'enrollment-token',
              workerId: 'worker-1',
              homeDirectory: home,
              keepRunDirectories: true,
              onWelcome: () => Ref.update(order, seen => [...seen, 'welcome']).pipe(Effect.asVoid),
              onReconcile: report =>
                Ref.update(order, seen => [...seen, `reconcile:${report.state}`]).pipe(
                  Effect.andThen(Ref.update(reports, seen => [...seen, report])),
                  Effect.asVoid,
                ),
              onJoined: Ref.update(order, seen => [...seen, 'joined']).pipe(
                Effect.andThen(fs.exists(spool).pipe(Effect.orElseSucceed(() => false))),
                Effect.flatMap(present => Ref.set(spoolAtReady, Option.some(present))),
                Effect.asVoid,
              ),
            }),
          )

          const done = yield* awaitFrame(coordinator.frames, frame => frame._tag === 'CommandDone').pipe(Effect.timeout('10 seconds'))
          assert.strictEqual(done._tag, 'CommandDone')
          assert.strictEqual(done._tag === 'CommandDone' ? done.requestId : undefined, queuedRequest.requestId)
          assert.strictEqual(done._tag === 'CommandDone' ? done.result.exitCode : undefined, 0, 'the admitted command ran and succeeded')
          assert.isTrue(yield* fs.exists(markerOf(path, home)), 'the admitted command wrote its marker')

          // The pass ran first: the report, then the ready signal, and the spool was already gone when readiness fired.
          assert.deepStrictEqual(yield* Ref.get(order), ['welcome', 'reconcile:drained', 'joined'], 'cleanup precedes readiness')
          const published = yield* Ref.get(reports)
          assert.deepStrictEqual(
            published[0]?.receipts.map(receipt => [receipt.id, receipt.state]),
            [['spool:left-behind', 'reaped']],
          )
          assert.strictEqual(Option.getOrThrow(yield* Ref.get(spoolAtReady)), false, 'what the old epoch left is gone before the worker is ready')

          assert.isFalse(yield* fs.exists(spool))
          assert.deepStrictEqual(yield* ledgerIds(home), [], 'a reaped record leaves no ledger entry')
        }),
      ),
    deadline,
  )
})
