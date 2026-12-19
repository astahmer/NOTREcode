import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { TransportClient } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import { Deferred, Effect, Fiber, Option, Queue, Schema, Stream } from 'effect'
import { runsStart } from '../src/index.ts'
import { runsStatusItem } from '../src/ui-metadata.ts'
import { fixtureAppend, platform, restart, scratch } from './fixtures.ts'

/**
 * An idle page re-read `runs.statusLines` every 30 s for the "at work" status item (11 reads in a 5 min recording),
 * because the item named no watch. It follows `runs.watch` now: a run that starts or settles moves the count at once,
 * and nothing reads it while no run changes.
 */

/** The page's connection over a real kernel, as the web transport answers it. */
const pageClient = (kernel: KernelShape): TransportClient => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input) => kernel.invoke(operation, input),
  invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
  stream: (operation, input) =>
    Stream.unwrap(
      Effect.map(Effect.orDie(Schema.encodeEffect(operation.input)(input)), encoded =>
        kernel.streamEncoded(operation.id, encoded).pipe(
          Stream.mapEffect(value => Schema.decodeUnknownEffect(operation.output)(value)),
          Stream.orDie,
        ),
      ),
    ),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

const decodeLines = Schema.decodeUnknownOption(Schema.Struct({ lines: Schema.Array(Schema.String) }))

/** Holds the append of `line` open until released: a run at work until the test lets it finish. */
const gate = (line: string) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const plugin = definePlugin({
      id: 'gate',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(fixtureAppend).around({
          name: 'gate',
          band: 'outermost',
          wrap: next => input =>
            input.line === line ? Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)), next(input)) : next(input),
        }),
      ]),
    })

    return { plugin, reached: Deferred.await(reached), release: Deferred.succeed(release, undefined) }
  })

describe('the runs status item', () => {
  it.live(
    'reads its rows again when a run starts and when it settles, with no timer',
    () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const held = yield* gate('B')
        yield* restart({
          db,
          plugins: [held.plugin],
          use: session =>
            Effect.gen(function* () {
              const counts = yield* Queue.unbounded<number>()
              yield* Effect.forkScoped(
                Stream.runForEach(queryAnswers(runsStatusItem.query), answer =>
                  Option.match(decodeLines(answer), { onNone: () => Effect.void, onSome: read => Queue.offer(counts, read.lines.length) }),
                ).pipe(Effect.provideService(KernelClient, pageClient(session.kernel))),
              )
              const until = (rows: number) => Queue.take(counts).pipe(Effect.repeat({ until: (seen: number) => seen === rows }), Effect.timeout('10 seconds'))
              yield* until(0)
              const started = yield* Effect.forkChild(
                session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A', 'B'] }, runId: 'run-1' }),
              )
              yield* held.reached
              yield* until(1)
              yield* held.release
              assert.strictEqual((yield* Fiber.join(started)).state, 'completed')
              yield* until(0)
            }).pipe(Effect.scoped),
        })
      }).pipe(Effect.scoped, Effect.provide(platform)),
    30_000,
  )
})
