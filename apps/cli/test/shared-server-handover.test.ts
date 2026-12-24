import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { keeperPlugin } from '@notrecode/agent-runtimes'
import { KeeperTurns } from '@notrecode/agent-runtimes/keeper/turns'
import { scratch } from '@notrecode/cli-testing/scratch'
import { Host } from '@notrecode/host'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { runKind, runsGet, runsPlugin, runsStart, runsTakeOver, runsWatch, RunStates } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Deferred, Effect, Fiber, FileSystem, Layer, Path, Ref, Schedule, Schema, Stream, SubscriptionRef } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { makeHandOver, takeFrom } from '../src/shared-server/handover.ts'
import { makeProjectRuntimes } from '../src/shared-server/projects.ts'
import { makeSharedServerRouter } from '../src/shared-server/router.ts'
import { makeSessionRegistry } from '../src/shared-server/sessions.ts'
import { ServerFile, slotPaths } from '../src/shared-server/slot.ts'

const builds = { older: 'maaaaaaa-0123abcd', newer: 'mbbbbbbb-0123abcd' }

/**
 * A CLI turn as the hand-over sees it: it holds a keeper and never ends by itself. Cut, it is held in its closing until
 * the test lets it go, then asks what a real turn asks there: whether to leave its CLI running. Any later drive ends.
 */
const makeTurn = Effect.fn('test turn make')(function* (keeperId: string) {
  const drives = yield* Ref.make(0)
  const reached = yield* Deferred.make<void>()
  const closing = yield* Deferred.make<void>()
  const close = yield* Deferred.make<void>()
  const cli = yield* Deferred.make<'left running' | 'stopped'>()
  const runId = `run-${keeperId}`
  const closed = Effect.gen(function* () {
    yield* Deferred.succeed(closing, undefined)
    yield* Deferred.await(close)
    yield* Deferred.succeed(cli, KeeperTurns.keepAlive(keeperId, runId) ? 'left running' : 'stopped')
    KeeperTurns.release({ keeperId, runId })
  })
  const firstDrive = Effect.gen(function* () {
    KeeperTurns.hold({ keeperId, runId })
    yield* Deferred.succeed(reached, undefined)

    return yield* Effect.never
  }).pipe(Effect.onInterrupt(() => closed))

  const plugin = definePlugin({
    id: 'test-turn',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: 'test.turn',
        description: 'Holds a keeper until it is cut; its next drive ends at once.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        run: () =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(drives, count => count + 1)) === 0) yield* firstDrive

            return {}
          }),
      }),
    ]),
  })

  return {
    plugin,
    runId,
    keeperId,
    start: Effect.fn('test turn start')(function* (kernel: KernelShape) {
      // A test that fails before it lets the turn close: the kernel could not close, and later files would see the hold.
      yield* Effect.addFinalizer(() =>
        Effect.andThen(
          Effect.sync(() => KeeperTurns.release({ keeperId, runId })),
          Deferred.succeed(close, undefined),
        ),
      )
      yield* Effect.forkScoped(kernel.invoke(runsStart, { kind: 'test.turn', input: {}, runId }))
      yield* Deferred.await(reached)
    }),
    closing: Deferred.await(closing),
    close: Deferred.succeed(close, undefined),
    cli: Deferred.await(cli),
    drives: Ref.get(drives),
  }
})

const IsTakeBack = Schema.Struct({ takeBack: Schema.Literal(true) })

/** Tells when the runs are first asked for, and can hold the first call that takes anything back, whichever it is. */
const makeGate = Effect.fn('test gate make')(function* (options: { readonly holdTakeBack: boolean }) {
  const asked = yield* Deferred.make<void>()
  const held = yield* Deferred.make<void>()
  const go = yield* Deferred.make<void>()
  if (!options.holdTakeBack) yield* Deferred.succeed(go, undefined)

  const plugin = definePlugin({
    id: 'test-gate',
    version: '1.0.0',
    setup: Effect.succeed([
      contributeEach({
        select: operation => operation.id === 'runs.handover' || operation.id === 'agent.external.handover',
        build: operation => ({
          phase: 'around',
          name: 'gate',
          band: 'outermost',
          wrap: next => input => {
            const call = next(input)
            if (!Effect.isEffect(call)) return call
            if (Schema.is(IsTakeBack)(input)) return Effect.andThen(Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(go)), call)
            if (operation.id !== 'runs.handover') return call
            return Effect.tap(call, () => Deferred.succeed(asked, undefined))
          },
        }),
      }),
    ]),
  })

  return { plugin, asked: Deferred.await(asked), held: Deferred.await(held), go: Deferred.succeed(go, undefined) }
})

/** One server's kernel over the shared journal. */
const boot = (options: { readonly db: string; readonly plugins: ReadonlyArray<Plugin> }) =>
  Effect.flatMap(Layer.build(SqlitePlatform.node({ filename: options.db })), services =>
    makeKernel([runsPlugin(), keeperPlugin(), ...options.plugins]).pipe(Effect.provideContext(services)),
  )

/** What a server sends with its ask: the plugins its kernel loads. No kind here re-pins. */
const takerOf = (kernel: KernelShape) =>
  Effect.scoped(
    Effect.map(
      Effect.acquireRelease(kernel.pin, pin => pin.release),
      pin => ({ pid: 0, plugins: pin.plugins, repins: [] }),
    ),
  )

/** Who serves the home, as the older server reads it: this live process on the newer build, one still booting, or nobody. */
const homeOf = Effect.fn('test home')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const servers = path.join(home, 'servers')
  yield* fs.makeDirectory(servers, { recursive: true })
  const lock = path.join(servers, 'serve.lock')
  const booting = fs.writeFileString(lock, JSON.stringify({ pid: host.pid }))
  const record = { schema: 3, pid: host.pid, url: 'http://127.0.0.1:1', startedAt: 0, safe: false, safeHint: null, build: builds.newer }

  return {
    booting,
    serving: Effect.andThen(booting, fs.writeFileString(path.join(servers, 'served.json'), JSON.stringify(record))),
    gone: fs.remove(lock),
  }
})

const olderServer = (options: { readonly home: string; readonly kernel: KernelShape }) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    return yield* makeHandOver({
      home: options.home,
      build: builds.older,
      hosted: Effect.succeed([{ project: '/project', kernel: options.kernel, scope }]),
    })
  })

const completed = (kernel: KernelShape, runId: string) =>
  Effect.gen(function* () {
    yield* kernel.stream(runsWatch, { runId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runHead,
    )
    assert.strictEqual((yield* kernel.invoke(runsGet, { runId })).state, 'completed')
  })

/** Reads enough for anything able to run meanwhile to have run: the hand-over makes far fewer calls than this. */
const letOthersRun = (kernel: KernelShape, runId: string) =>
  Effect.forEach(Array.from({ length: 50 }), () => kernel.invoke(runsGet, { runId }), { discard: true })

describe('an older shared server while the newer one comes and goes', () => {
  it.live(
    'a newer server that asks while the runs are being taken back gets them, and the CLI goes on',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const turn = yield* makeTurn('asks-meanwhile')
        const gate = yield* makeGate({ holdTakeBack: true })
        const db = dirs.file('runs.sqlite')
        const older = yield* boot({ db, plugins: [turn.plugin, gate.plugin] })
        const newer = yield* boot({ db, plugins: [turn.plugin, gate.plugin] })
        const home = yield* homeOf(dirs.home)
        const handOver = yield* olderServer({ home: dirs.home, kernel: older })
        yield* turn.start(older)

        yield* home.serving
        const taker = yield* takerOf(newer)
        const first = yield* Effect.forkChild(handOver.ask({ after: 0, taker }))
        yield* turn.closing
        yield* home.gone
        const takingBack = yield* Effect.forkChild(handOver.tick)
        yield* gate.held
        yield* home.serving
        const second = yield* Effect.forkChild(handOver.ask({ after: 0, taker }))
        yield* letOthersRun(older, turn.runId)
        yield* gate.go
        yield* Fiber.join(takingBack)
        // The hand-over of the second server has begun once this returns.
        yield* handOver.tick
        yield* turn.close

        assert.strictEqual(yield* turn.cli, 'left running')
        assert.deepStrictEqual(yield* Fiber.join(second), { runIds: [turn.runId], next: 1 })
        assert.deepStrictEqual(yield* Fiber.join(first), { runIds: [], next: 0 }, 'the call of the server that is gone was ended')
        assert.deepStrictEqual(yield* newer.invoke(runsTakeOver, { runIds: [turn.runId] }), { taken: [turn.runId], leased: [] })
        yield* completed(newer, turn.runId)
        assert.strictEqual(yield* turn.drives, 2, 'one drive in each server')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots two kernels and migrates the runs schema on a scratch journal.
    20_000,
  )

  it.live(
    'a call that waits for a run ends when the hand-over does',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const gate = yield* makeGate({ holdTakeBack: false })
        const older = yield* boot({ db: dirs.file('runs.sqlite'), plugins: [gate.plugin] })
        const home = yield* homeOf(dirs.home)
        const handOver = yield* olderServer({ home: dirs.home, kernel: older })
        yield* home.serving
        const taker = yield* takerOf(older)
        const waiting = yield* Effect.forkChild(handOver.ask({ after: 0, taker }))
        yield* gate.asked
        yield* home.gone
        yield* handOver.tick

        assert.deepStrictEqual(yield* Fiber.join(waiting), { runIds: [], next: 0 })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots a kernel and migrates the runs schema on a scratch journal.
    20_000,
  )

  it.live(
    'the newer server dies while a turn it was given is closing: its CLI goes on, and this server drives the run again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const turn = yield* makeTurn('closes-late')
        const older = yield* boot({ db: dirs.file('runs.sqlite'), plugins: [turn.plugin] })
        const home = yield* homeOf(dirs.home)
        const handOver = yield* olderServer({ home: dirs.home, kernel: older })
        yield* turn.start(older)

        yield* home.serving
        const taker = yield* takerOf(older)
        yield* Effect.forkChild(handOver.ask({ after: 0, taker }))
        yield* turn.closing
        yield* home.gone
        yield* handOver.tick
        yield* turn.close
        assert.strictEqual(yield* turn.cli, 'left running')

        // The daemon's own check, until it finds the lease free.
        const checks = yield* Effect.forkChild(Effect.repeat(handOver.tick, Schedule.spaced('10 millis')))
        yield* completed(older, turn.runId)
        yield* Fiber.interrupt(checks)
        yield* handOver.tick
        assert.isFalse(KeeperTurns.handedOver(turn.keeperId), 'a turn that ends from now on stops its CLI again')
        assert.strictEqual(yield* turn.drives, 2)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots a kernel and migrates the runs schema on a scratch journal.
    20_000,
  )
})

/** What an older shared server that runs in this process leaves on disk for the others. */
const olderSlot = Effect.fn('test older slot')(function* (options: { readonly home: string; readonly token: string; readonly url: string }) {
  const fs = yield* FileSystem.FileSystem
  const host = yield* Host
  const paths = yield* slotPaths({ home: options.home, build: builds.older, envKey: 'test' })
  yield* fs.makeDirectory(paths.directory, { recursive: true })
  yield* fs.writeFileString(paths.token, options.token)
  const server: ServerFile = { schema: 2, pid: host.pid, url: options.url, build: builds.older, builtAt: null, envKey: 'test', startedAt: 0 }

  return { paths, server }
})

describe('takeFrom: the newer server asks an older one', () => {
  it.live(
    'asks again after a refusal that passes and after runs it could not take',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const turn = yield* makeTurn('asked-again')
        const failures = yield* Ref.make(0)
        // The first take of a run fails, like a journal another process holds locked.
        const failsOnce = definePlugin({
          id: 'test-fails-once',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(runsTakeOver).around({
              name: 'fails-once',
              band: 'outermost',
              wrap: next => input =>
                // Asked for no run it only says what this server can do, which is not the take that is to fail.
                input.runIds.length === 0
                  ? next(input)
                  : Effect.flatMap(
                      Ref.getAndUpdate(failures, count => count + 1),
                      count => (count === 0 ? Effect.die('the journal is locked') : next(input)),
                    ),
            }),
          ]),
        })
        const db = dirs.file('runs.sqlite')
        const older = yield* boot({ db, plugins: [turn.plugin] })
        const newer = yield* boot({ db, plugins: [turn.plugin, failsOnce] })
        const home = yield* homeOf(dirs.home)
        const handOver = yield* olderServer({ home: dirs.home, kernel: older })
        yield* turn.start(older)
        yield* turn.close

        const token = 'scratch-token'
        const runtimes = yield* makeProjectRuntimes({
          pid: 4242,
          build: builds.older,
          token,
          maxProjects: 1,
          projectIdleMs: 60_000,
          graceMs: 1_000,
          draining: yield* SubscriptionRef.make(false),
          sessions: yield* makeSessionRegistry,
          home: dirs.home,
          scriptedModelFile: undefined,
          drain: Effect.void,
        })
        const refused = yield* Deferred.make<number>()
        const app = makeSharedServerRouter({
          runtimes,
          token,
          daemon: { info: Effect.die('server.info is not asked here'), drain: Effect.void, handOver: handOver.ask },
        }).pipe(
          Effect.tap((response: HttpServerResponse.HttpServerResponse) =>
            Effect.flatMap(HttpServerRequest.HttpServerRequest, request =>
              // The newer server first asks this one to prove itself (`GET /health`), which it does.
              request.method === 'POST' ? Deferred.succeed(refused, response.status) : Effect.void,
            ),
          ),
        )
        const http = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
        yield* http.serve(app)
        const { paths, server } = yield* olderSlot({ home: dirs.home, token, url: HttpServer.formatAddress(http.address) })

        yield* home.booting
        yield* Effect.forkScoped(takeFrom({ kernel: newer, paths, server, draining: yield* Ref.make(false) }))
        assert.strictEqual(yield* Deferred.await(refused), 503, 'a home whose server is still starting answers "not yet"')
        yield* home.serving
        yield* completed(newer, turn.runId)

        assert.strictEqual(yield* turn.cli, 'left running')
        assert.isAtLeast(yield* Ref.get(failures), 2, 'the take that failed was made again')
        assert.strictEqual(yield* turn.drives, 2, 'one drive in each server')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots two kernels, and waits out the second between two asks twice.
    20_000,
  )

  it.live(
    'stops asking what cannot prove that it is the older server, and sends it no token',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const newer = yield* boot({ db: dirs.file('runs.sqlite'), plugins: [] })
        const posted = yield* Ref.make(0)
        const http = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
        yield* http.serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest
            if (request.method === 'POST' || request.headers.authorization !== undefined) yield* Ref.update(posted, count => count + 1)

            // A build from before the proof, or another program that got the port.
            return HttpServerResponse.jsonUnsafe({ status: 'ok' })
          }),
        )
        const { paths, server } = yield* olderSlot({ home: dirs.home, token: 'scratch-token', url: HttpServer.formatAddress(http.address) })

        yield* takeFrom({ kernel: newer, paths, server, draining: yield* Ref.make(false) })
        assert.strictEqual(yield* Ref.get(posted), 0)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots a kernel and migrates the runs schema on a scratch journal.
    20_000,
  )
})
