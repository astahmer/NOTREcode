import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, Queue, Ref, Schedule, Schema, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { type FleetExecEvent, fleetExec, FleetFailure } from '../src/contracts.ts'
import { fleetEnroll, fleetOperationIds, fleetPlugin } from '../src/index.ts'
import { type CoordinatorMessage, CoordinatorMessageJson, fleetWireVersions, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { runWorker } from '../src/worker.ts'
import { live, makeWorkspace, startCluster, waitForEmptyRunDirectories } from './cluster.ts'
import { makeTestCoordinator } from '../src/testing.ts'

/**
 * Every test here boots a worker over a real loopback WebSocket and spawns real `node` processes, so a loaded machine can
 * spend over a second just starting one. The deadline bounds a hung run; it asserts nothing about speed.
 */
const deadline = 15_000

/** One program, no shell: `node -e` prints, reads stdin once, then exits. */
const echoScript = [
  "console.log('out-1')",
  "console.log('out-2')",
  "console.log('out-3')",
  "console.error('err-1')",
  'process.stdin.setEncoding("utf8")',
  'process.stdin.on("data", chunk => {',
  '  console.log("stdin:" + chunk.trim())',
  '  console.log("given:" + process.env.NOTRE_GIVEN)',
  '  console.log("path:" + (process.env.PATH === undefined ? "unset" : "set"))',
  '  process.exit(0)',
  '})',
].join('\n')

const hangScript = 'console.log("pid:" + process.pid); setInterval(() => {}, 1_000)'

/** Polls an OS fact that sends no signal: a bounded wait, then the assertion decides. */
const waitUntilGone = (pid: number) =>
  isAlive(pid).pipe(Effect.repeat({ schedule: Schedule.spaced('25 millis'), while: alive => alive }), Effect.asVoid, Effect.timeout('5 seconds'))

/** A worker whose `onMessage` is observable, so a test can prove the coordinator sent `Cancel`. */
const startObservedWorker = Effect.fn('exec test worker')(function* (input: { readonly workerId: string }) {
  const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
  const kernel = yield* makeKernel([fleetPlugin({ coordinator })])
  const enrollment = yield* kernel.invoke(fleetEnroll, {})
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-exec-worker-' })
  const joined = yield* Deferred.make<void>()
  const cancelled = yield* Deferred.make<void>()
  const seen: Array<CoordinatorMessage['_tag']> = []
  yield* Effect.forkScoped(
    Effect.scoped(
      runWorker({
        url: enrollment.url,
        token: enrollment.token,
        workerId: input.workerId,
        homeDirectory: home,
        onJoined: Deferred.succeed(joined, undefined),
        onMessage: message =>
          Effect.gen(function* () {
            seen.push(message._tag)
            if (message._tag === 'Cancel') yield* Deferred.succeed(cancelled, undefined)
          }),
      }),
    ),
  )
  yield* Deferred.await(joined)

  return { coordinator, kernel, cancelled, seen }
})

const isAlive = (pid: number) =>
  Effect.sync(() => {
    try {
      // Signal 0 probes for the process without sending anything.
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  })

/** Concurrent: each case has its own coordinator, worker and workspace. */
describe.concurrent('fleet.exec', () => {
  // 15 s: a real worker over a loopback WebSocket and a real `node` process.
  it.live(
    'a run with no workspace streams in an empty run directory it deletes before the exit frame',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const collected = Array.from(
            yield* Stream.runCollect(
              cluster.kernel.stream(fleetExec, {
                workerId: 'worker-1',
                binary: process.execPath,
                args: ['-e', 'console.log(process.cwd())'],
                timeoutMs: 10_000,
              }),
            ),
          )
          const stdout = collected.flatMap(event => (event._tag === 'Stdout' ? [event.text] : [])).join('')
          assert.include(stdout, '/runs/')
          assert.deepStrictEqual(collected.at(-1), { _tag: 'Exited', exitCode: 0, signal: null, timedOut: false, ranOn: 'worker-1' })
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          assert.deepStrictEqual(yield* fs.readDirectory(path.join(cluster.homes, 'worker-1', 'runs')), [])
        }),
      ),
    deadline,
  )

  // 15 s: a real worker over a loopback WebSocket plus a hanging child process to cancel.
  it.live(
    'cancelling a stream deletes its run directory too',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const workspace = yield* makeWorkspace([])
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const runs = path.join(cluster.homes, 'worker-1', 'runs')
          const events = yield* Queue.unbounded<FleetExecEvent>()
          const consuming = yield* Effect.forkScoped(
            Stream.runForEach(
              cluster.kernel.stream(fleetExec, {
                workerId: 'worker-1',
                binary: process.execPath,
                args: ['-e', hangScript],
                workspace: workspace.root,
                timeoutMs: 60_000,
              }),
              event => Queue.offer(events, event),
            ),
          )
          const first = yield* Queue.take(events).pipe(Effect.timeoutOption('10 seconds'))
          assert.isTrue(Option.isSome(first), 'the program printed its pid before the cancel')
          assert.strictEqual((yield* fs.readDirectory(runs)).length, 1)

          yield* Fiber.interrupt(consuming)
          yield* waitForEmptyRunDirectories(runs)
          assert.deepStrictEqual(yield* fs.readDirectory(runs), [])
        }),
      ),
    deadline,
  )

  // 20 s: a real worker, a real child, and one run directory the worker cannot delete.
  it.live(
    'a run whose directory cannot be deleted still answers its exit, and says so on stderr',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const workspace = yield* makeWorkspace([])
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const runs = path.join(cluster.homes, 'worker-1', 'runs')
          // Prints, holds the run open until this test took the write permission away, then exits green.
          const release = path.join(cluster.homes, 'release')
          const script = 'setInterval(() => { if (require("fs").existsSync(process.argv[1])) process.exit(0) }, 20)'
          const collecting = yield* Effect.forkScoped(
            Stream.runCollect(
              cluster.kernel.stream(fleetExec, {
                workerId: 'worker-1',
                binary: process.execPath,
                args: ['-e', script, release],
                workspace: workspace.root,
                timeoutMs: 60_000,
              }),
            ),
          )
          // A stream syncs the shared `<snapshot>` copy, materializes its own `<snapshot>.<request>` copy, then removes
          // the shared one before the program starts: wait, on the OS fact, until the run's own copy is all that is left.
          const waitForRun = Effect.gen(function* () {
            const present = yield* fs.readDirectory(runs)
            const own = present.filter(name => name.includes('.'))
            if (own.length === 0 || own.length !== present.length) return yield* Effect.fail('not yet')

            return own
          })
          const runDirectories = yield* waitForRun.pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 100 }))
          assert.strictEqual(runDirectories.length, 1)
          const runDirectory = path.join(runs, runDirectories[0] ?? '')
          // A directory with no write bit: removing what it holds now fails the way a real worker hit it.
          yield* fs.chmod(runDirectory, 0o500)
          yield* fs.writeFileString(release, '')
          const seen = Array.from(
            yield* Effect.ensuring(
              Fiber.join(collecting),
              Effect.gen(function* () {
                yield* fs.chmod(runDirectory, 0o700).pipe(Effect.ignore)
                // A directory the worker kept is the next cache pass's job; this test removes it itself.
                yield* fs.remove(runDirectory, { recursive: true, force: true }).pipe(Effect.ignore)
              }),
            ),
          )
          const exited = seen.filter(event => event._tag === 'Exited')
          assert.deepStrictEqual(exited, [{ _tag: 'Exited', exitCode: 0, signal: null, timedOut: false, ranOn: 'worker-1' }])
          const stderr = seen.flatMap(event => (event._tag === 'Stderr' ? [event.text] : [])).join('')
          assert.include(stderr, 'could not be deleted')
          assert.include(stderr, 'the next cache pass retries')
        }),
      ),
    20_000,
  )

  // 15 s: a real worker over a loopback WebSocket plus real `node` processes.
  it.live(
    'streams one program stdout and stderr on a worker, feeds stdin, applies env (a null removes an inherited name), and ends with the exit',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const workspace = yield* makeWorkspace([])
          // Arbitrary programs stay an in-process seam: a client must not be able to run them through the transport.
          assert.notInclude(fleetOperationIds, 'fleet.exec')
          const collected = Array.from(
            yield* Stream.runCollect(
              cluster.kernel.stream(fleetExec, {
                workerId: 'worker-1',
                binary: process.execPath,
                args: ['-e', echoScript],
                stdin: 'hello stdin\n',
                env: { NOTRE_GIVEN: 'from-coordinator', PATH: null },
                workspace: workspace.root,
                timeoutMs: 10_000,
              }),
            ),
          )
          // Chunk boundaries are the OS pipe's, not the program's: only the concatenation is guaranteed to keep order.
          const stdout = collected.flatMap(event => (event._tag === 'Stdout' ? [event.text] : [])).join('')
          const stderr = collected.flatMap(event => (event._tag === 'Stderr' ? [event.text] : [])).join('')
          assert.strictEqual(stdout, ['out-1', 'out-2', 'out-3', 'stdin:hello stdin', 'given:from-coordinator', 'path:unset', ''].join('\n'))
          assert.include(stderr, 'err-1')
          const exited = collected.filter(event => event._tag === 'Exited')
          assert.deepStrictEqual(exited, [{ _tag: 'Exited', exitCode: 0, signal: null, timedOut: false, ranOn: 'worker-1' }])
          assert.strictEqual(collected.at(-1)?._tag, 'Exited')
        }),
      ),
    deadline,
  )

  it.live(
    'keeps probe stdin open after its request until the worker deadline',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const workspace = yield* makeWorkspace([])
          const events = Array.from(
            yield* Stream.runCollect(
              cluster.kernel.stream(fleetExec, {
                workerId: 'worker-1',
                binary: process.execPath,
                args: ['-e', 'process.stdin.once("data", () => console.log("reply")); process.stdin.once("end", () => process.exit(0))'],
                stdin: 'query\n',
                keepStdinOpen: true,
                workspace: workspace.root,
                timeoutMs: 1_000,
              }),
            ),
          )
          const stdout = events.flatMap(event => (event._tag === 'Stdout' ? [event.text] : [])).join('')
          assert.strictEqual(stdout, 'reply\n')
          assert.deepInclude(events.at(-1), { _tag: 'Exited', timedOut: true })
        }),
      ),
    deadline,
  )

  // 15 s: a real worker over a loopback WebSocket plus a real `node` process group to kill.
  it.live(
    'interrupting the stream sends a Cancel that kills the process group, and the exited child is gone',
    () =>
      live(
        Effect.gen(function* () {
          const worker = yield* startObservedWorker({ workerId: 'exec-1' })
          const workspace = yield* makeWorkspace([])
          const events = yield* Queue.unbounded<FleetExecEvent>()
          const consuming = yield* Effect.forkScoped(
            Stream.runForEach(
              worker.kernel.stream(fleetExec, {
                workerId: 'exec-1',
                binary: process.execPath,
                args: ['-e', hangScript],
                workspace: workspace.root,
                timeoutMs: 60_000,
              }),
              event => Queue.offer(events, event),
            ),
          )
          const first = yield* Queue.take(events).pipe(Effect.timeoutOption('10 seconds'))
          assert.isTrue(Option.isSome(first), 'the worker streamed the program output')
          const event = Option.getOrThrow(first)
          assert.strictEqual(event._tag, 'Stdout')
          const match = /pid:(\d+)/.exec(event._tag === 'Stdout' ? event.text : '')
          assert.isNotNull(match, 'the program printed its pid')
          const pid = Number(match?.[1])

          yield* Fiber.interrupt(consuming)
          const cancelSeen = yield* Deferred.await(worker.cancelled).pipe(Effect.timeoutOption('5 seconds'))
          assert.isTrue(Option.isSome(cancelSeen), 'the worker handled a Cancel frame')
          assert.include(worker.seen, 'Cancel')

          // Wait for the OS to reap the child group; the kill is asynchronous by nature.
          yield* waitUntilGone(pid)
          assert.isFalse(yield* isAlive(pid), 'the child process is gone')
        }),
      ),
    deadline,
  )

  // 15 s: a real worker over a loopback WebSocket plus a real `node` process to time out.
  it.live(
    'a program past its timeout ends with Exited timedOut and its process group is killed',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const workspace = yield* makeWorkspace([])
          const collected = Array.from(
            yield* Stream.runCollect(
              cluster.kernel.stream(fleetExec, {
                workerId: 'worker-1',
                binary: process.execPath,
                args: ['-e', hangScript],
                workspace: workspace.root,
                // Long enough for node to start and print its pid on a loaded lander; the script never ends by itself.
                timeoutMs: 2_000,
              }),
            ),
          )
          const pid = Number(/pid:(\d+)/.exec(collected.flatMap(event => (event._tag === 'Stdout' ? [event.text] : [])).join(''))?.[1])
          assert.isTrue(pid > 0, 'the program printed its pid before the timeout')
          assert.deepStrictEqual(collected.at(-1), { _tag: 'Exited', exitCode: null, signal: null, timedOut: true, ranOn: 'worker-1' })
          yield* waitUntilGone(pid)
          assert.isFalse(yield* isAlive(pid), 'the timed-out process group is gone')
        }),
      ),
    deadline,
  )

  // 15 s: a real coordinator and a hand-written WebSocket client speaking the worker protocol.
  it.live(
    'a worker whose Hello lacks `streams` is refused before any sync, with a recovery hint instead of a hang',
    () =>
      live(
        Effect.gen(function* () {
          const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
          const kernel = yield* makeKernel([fleetPlugin({ coordinator })])
          const enrollment = yield* kernel.invoke(fleetEnroll, {})
          // An older worker: the same Hello a pre-streaming notrecode sends, without the `streams` capability.
          const old: WorkerMessage = {
            _tag: 'Hello',
            token: enrollment.token,
            workerId: 'old-1',
            capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'legacy' },
            cachedBlobs: [],
            wireVersions: [...fleetWireVersions],
          }
          yield* Effect.scoped(
            Effect.gen(function* () {
              const socket = yield* Socket.makeWebSocket(enrollment.url)
              const writer = yield* socket.writer
              // A WebSocket only flushes to a peer whose frames are read, so this reader stays forked; it keeps what it
              // decodes, because the frames an old worker never receives are the claim under test.
              const sent = yield* Ref.make<ReadonlyArray<CoordinatorMessage>>([])
              const greeted = yield* Deferred.make<void>()
              const pull = yield* Socket.readerString(socket)
              const decode = Schema.decodeUnknownOption(CoordinatorMessageJson)
              yield* Effect.forkScoped(
                pull.pipe(
                  Effect.flatMap(frames =>
                    Effect.gen(function* () {
                      for (const text of frames) {
                        const frame = decode(text)
                        if (Option.isNone(frame)) continue
                        yield* Ref.update(sent, current => [...current, frame.value])
                        if (frame.value._tag === 'Welcome') yield* Deferred.succeed(greeted, undefined)
                      }
                    }),
                  ),
                  Effect.forever,
                  Effect.ignore,
                ),
              )
              yield* writer.write(Schema.encodeSync(WorkerMessageJson)(old))
              yield* coordinator.awaitWorker('old-1')
              const welcomed = yield* Deferred.await(greeted).pipe(Effect.timeoutOption('5 seconds'))
              assert.isTrue(Option.isSome(welcomed), 'the coordinator greeted this worker, so its session is live and can be sent frames')
              const workspace = yield* makeWorkspace([])
              const run = yield* Effect.flip(
                Stream.runCollect(kernel.stream(fleetExec, { workerId: 'old-1', binary: process.execPath, args: ['-e', '0'], workspace: workspace.root })),
              )
              assert.strictEqual(run._tag, 'FleetFailure')
              const failure = run._tag === 'FleetFailure' ? run : new FleetFailure({ message: '', hint: '' })
              const tags = (yield* Ref.get(sent)).map(frame => frame._tag)
              // The refusal is the whole exchange: no snapshot sync reaches the worker, and no streamed command either.
              for (const tag of ['Prepare', 'Blobs', 'RunStream', 'Cancel'] as const)
                assert.notInclude(tags, tag, `an old worker is refused instead of being sent the ${tag} frame`)
              assert.include(failure.message, 'old-1')
              assert.include(failure.message, 'without streamed commands')
              assert.include(failure.hint, 'notre upgrade')
            }),
          )
        }),
      ),
    deadline,
  )

  // 15 s: a real worker over a loopback WebSocket plus a real `node` process at an empty workspace root.
  it.live(
    'an empty workspace is a valid snapshot: the program runs at its root and exits 0',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const fs = yield* FileSystem.FileSystem
          const empty = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-empty-workspace-' })
          const collected = Array.from(
            yield* Stream.runCollect(
              cluster.kernel.stream(fleetExec, {
                workerId: 'worker-1',
                binary: process.execPath,
                args: ['-e', 'console.log("entries:" + require("fs").readdirSync(".").length); console.log("cwd:" + process.cwd())'],
                workspace: empty,
              }),
            ),
          )
          const stdout = collected.flatMap(event => (event._tag === 'Stdout' ? [event.text] : [])).join('')
          assert.include(stdout, 'entries:0', 'the program runs inside the empty snapshot, not a missing directory')
          assert.match(stdout, /cwd:.*\/runs\/[0-9a-f]+/u, 'the working directory is the materialized snapshot root')
          assert.deepStrictEqual(collected.at(-1), { _tag: 'Exited', exitCode: 0, signal: null, timedOut: false, ranOn: 'worker-1' })
        }),
      ),
    deadline,
  )

  // 15 s: a real worker over a loopback WebSocket plus real `node` processes.
  it.live(
    'setup runs once in the snapshot before the program, and a failing setup fails the stream before the program starts',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // Empty on purpose: a snapshot carries no `node_modules`, which is what a setup program installs.
          const workspace = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-setup-workspace-' })
          const install = "const fs = require('fs'); fs.mkdirSync('node_modules', { recursive: true }); fs.writeFileSync('node_modules/.ready', 'ok')"
          const collected = Array.from(
            yield* Stream.runCollect(
              cluster.kernel.stream(fleetExec, {
                workerId: 'worker-1',
                workspace,
                setup: [process.execPath, '-e', install],
                binary: process.execPath,
                args: ['-e', "console.log(require('fs').readFileSync('node_modules/.ready','utf8'))"],
                timeoutMs: 10_000,
              }),
            ),
          )
          const stdout = collected.flatMap(event => (event._tag === 'Stdout' ? [event.text] : [])).join('')
          assert.strictEqual(stdout.trim(), 'ok', 'the program reads what the setup wrote in the same snapshot')
          assert.deepStrictEqual(collected.at(-1), { _tag: 'Exited', exitCode: 0, signal: null, timedOut: false, ranOn: 'worker-1' })
          // Dependencies installed on the worker are not edits: `node_modules` is never sent back to this workspace.
          assert.isFalse(yield* fs.exists(path.join(workspace, 'node_modules')), 'the dependencies installed on the worker stay there')

          const seen = yield* Ref.make<ReadonlyArray<FleetExecEvent>>([])
          const failure = yield* Effect.flip(
            Stream.runCollect(
              cluster.kernel
                .stream(fleetExec, {
                  workerId: 'worker-1',
                  workspace,
                  setup: [process.execPath, '-e', 'process.exit(3)'],
                  binary: process.execPath,
                  args: ['-e', "console.log('program-started')"],
                  timeoutMs: 10_000,
                })
                .pipe(Stream.tap(event => Ref.update(seen, current => [...current, event]))),
            ),
          )
          assert.strictEqual(failure._tag, 'FleetFailure')
          const message = failure._tag === 'FleetFailure' ? failure.message : ''
          assert.include(message, 'setup')
          assert.include(message, 'exited 3')
          assert.deepStrictEqual(yield* Ref.get(seen), [], 'the program never started, so no output arrived')
        }),
      ),
    deadline,
  )

  // 15 s: a real worker over a loopback WebSocket plus a real `node` process that writes a report file.
  it.live(
    'collect reads named files from the run directory and keeps them out of the patch',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 1 })
          const workspace = yield* makeWorkspace([])
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const collected = Array.from(
            yield* Stream.runCollect(
              cluster.kernel.stream(fleetExec, {
                workerId: 'worker-1',
                workspace: workspace.root,
                binary: process.execPath,
                args: [
                  '-e',
                  "const fs = require('fs'); fs.mkdirSync('.notrecode-report'); fs.writeFileSync('.notrecode-report/r.json', '{\"a\":1}'); fs.writeFileSync('b.txt', 'x')",
                ],
                collect: ['.notrecode-report/r.json', 'missing.json'],
                timeoutMs: 10_000,
              }),
            ),
          )
          assert.deepStrictEqual(
            collected.flatMap(event => (event._tag === 'Collected' ? [event.files] : [])),
            [
              [
                { path: '.notrecode-report/r.json', content: '{"a":1}' },
                { path: 'missing.json', content: null },
              ],
            ],
            'one Collected frame carries every named file, in the order it was asked for, a missing one as null',
          )
          // Before the patch: a caller saves the report before the turn's edits land in its workspace.
          const tags = collected.map(event => event._tag)
          assert.isBelow(tags.indexOf('Collected'), tags.indexOf('Applied'))
          // A collected directory is the report's own: it is never an edit of the program.
          assert.deepStrictEqual(
            collected.find(event => event._tag === 'Applied'),
            { _tag: 'Applied', changed: 1, conflicts: [], truncated: false },
          )
          assert.isFalse(yield* fs.exists(path.join(workspace.root, '.notrecode-report')), 'a collected path never reaches the workspace')
          assert.strictEqual(yield* fs.readFileString(path.join(workspace.root, 'b.txt')), 'x')
        }),
      ),
    deadline,
  )
})
