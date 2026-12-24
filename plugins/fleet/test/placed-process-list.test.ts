import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type Process, processesList, processesStart, processesWatch } from '@notrecode/processes/contracts'
import { Deferred, Duration, Effect, Exit, Fiber, FileSystem, Option, Queue, Schedule, Schema, Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import type { Coordinator } from '../src/coordinator.ts'
import { fleetPlugin } from '../src/index.ts'
import { CoordinatorMessageJson, fleetWireVersions, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { makeTestCoordinator } from '../src/testing.ts'
import { live } from './cluster.ts'

const record = (name: string, thread: string): Process => ({
  name,
  command: 'node app.mjs',
  cwd: '/',
  thread,
  env: {},
  ports: {},
  restart: { policy: 'never', maxRestarts: 3 },
  status: 'running',
  pid: 1,
  exitCode: null,
  restarts: 0,
  startedAt: 1,
  updatedAt: 1,
  log: '/log',
  note: null,
  terminal: false,
})

const RemoteName = Schema.Struct({ name: Schema.String, thread: Schema.String })

/** A worker written by hand over the real socket: it answers from `table`, counts its whole reads, can fail them, and can hold them back. */
const joinWorker = Effect.fn('test worker join')(function* (coordinator: Coordinator, workerId: string, table: Array<Process>) {
  const state = { lists: 0, silent: false, held: false }
  /** The answers of held reads, as the table was when each was asked. */
  const waiting: Array<Effect.Effect<void>> = []
  const asked = yield* Queue.unbounded<void>()
  const scope = yield* Scope.fork(yield* Effect.scope)
  yield* Effect.gen(function* () {
    const token = yield* coordinator.issueEnrollmentToken(60_000, { workerId })
    const socket = yield* Socket.makeWebSocket(coordinator.url)
    const writer = yield* socket.writer
    const pull = yield* Socket.readerString(socket)
    const send = (message: WorkerMessage) => writer.write(Schema.encodeSync(WorkerMessageJson)(message))
    const answer = (text: string) =>
      Effect.gen(function* () {
        const frame = Option.getOrUndefined(Schema.decodeUnknownOption(CoordinatorMessageJson)(text))
        if (frame?._tag !== 'ProcessCall') return
        const { requestId } = frame
        if (frame.op === 'list') state.lists += 1
        if (state.silent) return yield* send({ _tag: 'Failed', requestId, message: 'no answer' })
        if (frame.op === 'list' && state.held) {
          waiting.push(Effect.ignore(send({ _tag: 'ProcessAnswer', requestId, output: [...table] })))
          return yield* Queue.offer(asked, undefined)
        }
        if (frame.op === 'list') return yield* send({ _tag: 'ProcessAnswer', requestId, output: table })
        const start = yield* Schema.decodeUnknownEffect(RemoteName)(frame.input)
        const started = record(start.name, start.thread)
        table.push(started)
        yield* send({ _tag: 'ProcessAnswer', requestId, output: started })
      })
    yield* Effect.forkScoped(Effect.forever(Effect.flatMap(pull, texts => Effect.forEach(texts, answer, { discard: true }))).pipe(Effect.ignore))
    yield* send({
      _tag: 'Hello',
      token,
      workerId,
      capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'test', streams: true, processes: true },
      cachedBlobs: [],
      wireVersions: [...fleetWireVersions],
    })
  }).pipe(Scope.provide(scope))
  yield* connected(coordinator, workerId, true)

  /** Answers every held read, and the next ones at once. */
  const release = Effect.suspend(() => {
    state.held = false
    return Effect.forEach(waiting.splice(0), answer => answer, { discard: true })
  })

  return { state, asked: Queue.take(asked), release, leave: Effect.andThen(Scope.close(scope, Exit.void), connected(coordinator, workerId, false)) }
})

const connected = (coordinator: Coordinator, workerId: string, expected: boolean) =>
  coordinator
    .processWorkers()
    .pipe(Effect.repeat({ until: workers => workers.includes(workerId) === expected, schedule: Schedule.spaced(Duration.millis(10)), times: 500 }))

/** This machine's own supervisor, which runs nothing. */
const hostProcesses = definePlugin({
  id: 'host-processes',
  version: '1.0.0',
  operations: [processesList, processesStart, processesWatch],
  setup: Effect.succeed([
    contribute(processesList).impl({ name: 'host', strength: 'default', run: () => Effect.succeed([]) }),
    contribute(processesStart).impl({ name: 'host', strength: 'default', run: input => Effect.succeed(record(input.name, input.thread ?? '')) }),
    contribute(processesWatch).impl({ name: 'host', strength: 'default', run: () => Stream.concat(Stream.succeed({ at: 0 }), Stream.never) }),
  ]),
})

/** `directory` holds the coordinator's files, so a second one made on it is the server started again. */
const setupIn = Effect.fn('test fleet setup')(function* (directory: string | undefined, processListWaitMs = 10_000) {
  const files = directory === undefined ? {} : { hostsFile: `${directory}/hosts.json`, placedFile: `${directory}/placed-processes.json` }
  const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000, ...files })
  const kernel = yield* makeKernel([hostProcesses, fleetPlugin({ coordinator, processListWaitMs })])
  const list = (thread?: string) =>
    Effect.map(kernel.invoke(processesList, thread === undefined ? {} : { thread }), all => all.map(each => `${each.name} ${each.status}`))

  return { coordinator, kernel, list }
})
const setup = setupIn(undefined)

describe('processes.list over the fleet', () => {
  it.live("one thread's list asks only the machines that hold a process of that thread", () =>
    live(
      Effect.gen(function* () {
        const { coordinator, kernel, list } = yield* setup
        const holds = yield* joinWorker(coordinator, 'holds', [record('web', 'a')])
        const empty = yield* joinWorker(coordinator, 'empty', [])

        assert.deepStrictEqual(yield* list('a'), ['web running'], 'nothing is known yet: both machines are asked once')
        assert.deepStrictEqual([holds.state.lists, empty.state.lists], [1, 1])
        assert.deepStrictEqual(yield* list('a'), ['web running'])
        assert.deepStrictEqual(yield* list('b'), [])
        assert.deepStrictEqual([holds.state.lists, empty.state.lists], [2, 1], 'only the machine of thread a, and none for thread b')

        yield* kernel.invoke(processesStart, { name: 'api', command: 'node api.mjs', thread: 'b', placement: { workerId: 'empty' } })
        assert.deepStrictEqual(yield* list('b'), ['api running'], 'a start is seen by the next list')
        assert.deepStrictEqual([holds.state.lists, empty.state.lists], [2, 2])

        yield* list()
        assert.deepStrictEqual([holds.state.lists, empty.state.lists], [3, 3], 'the list of everything still asks every machine')
      }),
    ),
  )

  it.live('a machine that does not answer has its running processes listed as unknown, and is read again once it is back', () =>
    live(
      Effect.gen(function* () {
        const { coordinator, list } = yield* setup
        const first = yield* joinWorker(coordinator, 'box', [record('web', 'a'), { ...record('build', 'a'), status: 'exited', exitCode: 0 }])
        assert.deepStrictEqual(yield* list('a'), ['web running', 'build exited'])

        first.state.silent = true
        assert.deepStrictEqual(yield* list('a'), ['web unknown', 'build exited'], 'connected, but no answer')
        yield* first.leave
        assert.deepStrictEqual(yield* list('a'), ['web unknown', 'build exited'], 'gone')

        yield* joinWorker(coordinator, 'box', [record('web', 'a'), record('late', 'b')])
        assert.deepStrictEqual(yield* list('b'), ['late running'], 'a new session is read before a thread is called absent')
        assert.deepStrictEqual(yield* list('a'), ['web running'])
      }),
    ),
  )

  it.live('a server that started again lists the process of a machine that is away since, until the machine answers or is forgotten', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-placed-' })
        const running = { ...record('web', 'a'), env: { TOKEN: 'not-for-disk' } }
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { coordinator, list } = yield* setupIn(directory)
            yield* joinWorker(coordinator, 'box', [running, { ...record('build', 'a'), status: 'exited', exitCode: 0 }])
            assert.deepStrictEqual(yield* list('a'), ['web running', 'build exited'])
          }),
        )
        assert.notInclude(yield* fs.readFileString(`${directory}/placed-processes.json`), 'not-for-disk')

        yield* Effect.scoped(
          Effect.gen(function* () {
            const { coordinator, list } = yield* setupIn(directory)
            assert.deepStrictEqual(yield* list('a'), ['web unknown'], 'what ran there may still run; what had ended is not kept')
            assert.deepStrictEqual(yield* list('b'), [])
            const back = yield* joinWorker(coordinator, 'box', [])
            assert.deepStrictEqual(yield* list('a'), [], 'the machine is back and says it is gone')
            yield* back.leave
          }),
        )
        yield* Effect.scoped(Effect.flatMap(setupIn(directory), ({ list }) => Effect.map(list('a'), all => assert.deepStrictEqual(all, []))))
      }),
    ),
  )

  it.live('a forgotten machine takes its processes off the list', () =>
    live(
      Effect.gen(function* () {
        const { coordinator, list } = yield* setup
        const box = yield* joinWorker(coordinator, 'box', [record('web', 'a')])
        assert.deepStrictEqual(yield* list('a'), ['web running'])
        yield* box.leave
        assert.deepStrictEqual(yield* list('a'), ['web unknown'])
        yield* coordinator.forget('box')
        assert.deepStrictEqual(yield* list('a'), [])
      }),
    ),
  )

  it.live('a process started on another machine is a change processes.watch tells', () =>
    live(
      Effect.gen(function* () {
        const { coordinator, kernel } = yield* setup
        yield* joinWorker(coordinator, 'box', [])
        const following = yield* Deferred.make<void>()
        const heard = yield* kernel.stream(processesWatch, {}).pipe(
          Stream.tap(() => Deferred.succeed(following, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        )
        yield* Deferred.await(following)
        yield* kernel.invoke(processesStart, { name: 'api', command: 'node api.mjs', thread: 'b', placement: { workerId: 'box' } })
        assert.strictEqual((yield* Fiber.join(heard)).length, 2)
      }),
    ),
  )

  it.live('a machine that does not answer in time holds back no list: its last known processes stand, and its answer is told once', () =>
    live(
      Effect.gen(function* () {
        const { coordinator, kernel, list } = yield* setupIn(undefined, 100)
        const table = [record('web', 'a')]
        const slow = yield* joinWorker(coordinator, 'slow', table)
        const heard = yield* Queue.unbounded<void>()
        yield* kernel.stream(processesWatch, {}).pipe(
          Stream.runForEach(() => Queue.offer(heard, undefined)),
          Effect.forkScoped,
        )
        yield* Queue.take(heard)
        yield* list()
        yield* Queue.take(heard)
        yield* joinWorker(coordinator, 'quick', [record('api', 'b')])
        yield* list()
        yield* Queue.take(heard)
        const settled = yield* list().pipe(Effect.repeat({ until: all => all.length === 2 && all.every(each => each.endsWith('running')), times: 50 }))
        assert.deepStrictEqual(settled.toSorted(), ['api running', 'web running'])

        // Ended by itself: only this read can say so.
        table.splice(0)
        slow.state.held = true
        const before = slow.state.lists
        const first = new Map((yield* kernel.invoke(processesList, {})).map(each => [each.name, each]))
        assert.strictEqual(first.get('web')?.status, 'running')
        assert.match(first.get('web')?.note ?? '', /^slow has not answered yet; this is from \d+ s ago/)
        assert.strictEqual(first.get('api')?.status, 'running')
        assert.isNull(first.get('api')?.note, 'the quick machine answered')
        yield* list()
        assert.strictEqual(slow.state.lists, before + 1, 'one read of a machine at a time')

        yield* slow.release
        yield* Queue.take(heard)
        assert.deepStrictEqual(yield* list(), ['api running'])
        assert.strictEqual(yield* Queue.size(heard), 0, 'the same table again is no change')
      }),
    ),
  )

  it.live('a machine never read shows what was running there as unknown until it answers', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-placed-' })
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { coordinator, list } = yield* setupIn(directory)
            yield* joinWorker(coordinator, 'box', [record('web', 'a')])
            assert.deepStrictEqual(yield* list(), ['web running'])
          }),
        )
        const { coordinator, list } = yield* setupIn(directory, 100)
        const box = yield* joinWorker(coordinator, 'box', [record('web', 'a')])
        box.state.held = true
        assert.deepStrictEqual(yield* list(), ['web unknown'])
        yield* box.release
        const answered = yield* list().pipe(Effect.repeat({ until: all => all.includes('web running'), times: 50 }))
        assert.deepStrictEqual(answered, ['web running'])
      }),
    ),
  )

  it.live('a process started while the machine is being read stays on the list', () =>
    live(
      Effect.gen(function* () {
        const { coordinator, kernel, list } = yield* setup
        const box = yield* joinWorker(coordinator, 'box', [])
        box.state.held = true
        const reading = yield* Effect.forkScoped(list())
        yield* box.asked
        yield* kernel.invoke(processesStart, { name: 'api', command: 'node api.mjs', thread: 'b', placement: { workerId: 'box' } })
        yield* box.release
        assert.deepStrictEqual(yield* Fiber.join(reading), ['api running'], 'the answer was asked before the start')
      }),
    ),
  )
})
