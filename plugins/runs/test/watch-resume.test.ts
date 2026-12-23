import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { Deferred, Effect, Exit, Fiber, Queue, Schedule, Scope, Stream } from 'effect'
import type { RunEvent } from '../src/contracts.ts'
import { runsStart, runsWatch } from '../src/index.ts'
import { platform, restart, scratch } from './fixtures.ts'

const owner: Authenticated = { participant: { id: 'owner', kind: 'human' }, scope: {}, owner: true }

const serveRuns = (options: { readonly kernel: KernelShape; readonly port?: number; readonly streamBuffer?: number }) =>
  serve({ expose: ['runs.watch'], port: options.port ?? 0, ...(options.streamBuffer === undefined ? {} : { streamBuffer: options.streamBuffer }) }).pipe(
    Effect.provideService(Kernel, options.kernel),
    Effect.provide(layerStaticTokens(new Map([['owner-token', owner]]))),
  )

const startLines = (options: { readonly kernel: KernelShape; readonly file: string }) => (runId: string, lines: ReadonlyArray<string>) =>
  options.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: options.file, lines }, runId })

const isEndOf = (runId: string) => (entry: RunEvent) => entry.runId === runId && entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'

/**
 * Everything the watch gives up to the end of `run-last`, each entry handed to `onEntry` first. `fromNow`, as the thread
 * list and a thread's header watch: they ask for no history, so an event a resume skips is lost to them.
 */
const watchUntilLast = <E, R>(client: TransportClient, onEntry: (entry: RunEvent) => Effect.Effect<unknown, E, R>) =>
  client
    .stream(runsWatch, { fromNow: true })
    .pipe(Stream.tap(onEntry), Stream.takeUntil(isEndOf('run-last')), Stream.runCollect, Effect.forkChild({ startImmediately: true }))

/** The watch starts at the journal's head at some later moment: runs are started until it has seen one. */
const untilWatching = <E, R>(options: {
  readonly name: string
  readonly start: ReturnType<typeof startLines>
  readonly watching: Effect.Effect<unknown, E, R>
}) =>
  Effect.raceFirst(
    options.watching,
    Effect.andThen(
      Effect.forEach(
        Array.from({ length: 1000 }, (_, index) => `${options.name}-${index}`),
        runId => options.start(runId, ['probe']),
        { discard: true },
      ),
      Effect.die('the watch never saw a run'),
    ),
  )

const assertOnceInOrder = (seen: ReadonlyArray<RunEvent>) => {
  const cursors = seen.map(entry => entry.cursor)
  assert.deepStrictEqual(
    cursors,
    [...new Set(cursors)].toSorted((left, right) => left - right),
    'in journal order, nothing twice',
  )
}

describe('runs.watch over the transport', () => {
  it.live('a page whose connection dropped while a run ended hears of that end once it is back', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: ({ kernel }) =>
          Effect.gen(function* () {
            const start = startLines({ kernel, file })
            const firstScope = yield* Scope.make()
            const first = yield* serveRuns({ kernel }).pipe(Scope.provide(firstScope))
            const client = yield* connect(first.wsUrl, { token: 'owner-token', reconnect: Schedule.spaced('10 millis') })
            const received = yield* Queue.unbounded<RunEvent>()
            const watcher = yield* watchUntilLast(client, entry => Queue.offer(received, entry))
            yield* untilWatching({ name: 'run-before', start, watching: Queue.take(received) })

            yield* Scope.close(firstScope, Exit.void)
            yield* client.status.pipe(
              Stream.filter(status => status === 'reconnecting'),
              Stream.take(1),
              Stream.runDrain,
            )
            yield* start('run-missed', ['missed'])
            yield* serveRuns({ kernel, port: Number(new URL(first.url).port) })
            yield* client.status.pipe(
              Stream.filter(status => status === 'connected'),
              Stream.take(1),
              Stream.runDrain,
            )
            // Runs go on until the resumed watch has heard of one, so the last one is never started before it listens.
            yield* Queue.clear(received)
            yield* untilWatching({ name: 'run-after', start, watching: Queue.take(received) })
            yield* start('run-last', ['last'])

            const seen = yield* Fiber.join(watcher)
            assert.isTrue(seen.some(isEndOf('run-missed')), 'the end of the run that finished while the connection was down')
            assertOnceInOrder(seen)
          }).pipe(Effect.scoped, Effect.provide(NodeSocket.layerWebSocketConstructor)),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a page that falls behind a long run gets each of its events once, up to its end', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: ({ kernel }) =>
          Effect.gen(function* () {
            const start = startLines({ kernel, file })
            // Small buffers on both sides: the watcher falls behind after a few events instead of hundreds.
            const server = yield* serveRuns({ kernel, streamBuffer: 4 })
            const client = yield* connect(server.wsUrl, { token: 'owner-token', streamWindow: 2 })
            const watching = yield* Deferred.make<void>()
            const reads = yield* Deferred.make<void>()
            const watcher = yield* watchUntilLast(client, () => Effect.andThen(Deferred.succeed(watching, undefined), Deferred.await(reads)))
            yield* untilWatching({ name: 'run-before', start, watching: Deferred.await(watching) })
            yield* start(
              'run-missed',
              Array.from({ length: 40 }, (_, index) => `line ${index}`),
            )
            yield* Deferred.succeed(reads, undefined)
            yield* start('run-last', ['last'])

            const seen = yield* Fiber.join(watcher)
            assert.strictEqual(seen.filter(entry => entry.runId === 'run-missed' && entry.event._tag === 'Activity').length, 80)
            assert.isTrue(seen.some(isEndOf('run-missed')))
            assertOnceInOrder(seen)
          }).pipe(Effect.scoped, Effect.provide(NodeSocket.layerWebSocketConstructor)),
      })
    }).pipe(Effect.provide(platform)),
  )
})
