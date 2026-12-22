import { assert, describe, it } from '@effect/vitest'
import { EventBuses, memoryTransport } from '@notrecode/events-bus'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { LiveMatch } from '../src/contracts.ts'
import { type LiveBoard, makeLiveBoard, silenceMs } from '../src/live.ts'

const opening: Omit<LiveMatch, 'key' | 'startedAt'> = {
  players: ['demo@00000000', 'none'],
  agents: ['scripted/default'],
  phase: 'playing',
  runs: { total: 2, done: [], running: [] },
  pairs: { total: 0, done: [] },
  matchId: null,
  winner: null,
  summary: '',
}

/** One process per call: its own bus and board over the home's shared transport. */
const home = Effect.gen(function* () {
  const shared = yield* memoryTransport()

  return Effect.gen(function* () {
    const transport = yield* shared.forBus
    const bus = yield* EventBuses.overTransport({ transport })

    return yield* makeLiveBoard({ bus })
  })
})

const until = (board: LiveBoard, done: (live: LiveMatch) => boolean) =>
  board.changes.pipe(
    Stream.filter((live): live is LiveMatch => live !== null && done(live)),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
  )

describe('the live board', () => {
  it.effect('shows a match another process plays, from its first run to its end', () =>
    Effect.gen(function* () {
      const boot = yield* home
      const server = yield* boot
      const cli = yield* boot
      const judged = yield* Deferred.make<void>()
      const playing = yield* cli
        .during(opening, ({ update }) =>
          Effect.andThen(
            Deferred.await(judged),
            update(live => ({ ...live, phase: 'done', summary: 'A wins' })),
          ),
        )
        .pipe(Effect.forkChild)
      const started = yield* until(server, live => live.phase === 'playing')
      assert.deepStrictEqual(started.players, opening.players)
      yield* Deferred.succeed(judged, undefined)
      const ended = yield* until(server, live => live.phase === 'done')
      assert.deepStrictEqual([ended.key, ended.summary], [started.key, 'A wins'])
      yield* Fiber.join(playing)
    }),
  )

  it.effect('reaches a server started in the middle of the match, and stays on while the match only waits', () =>
    Effect.gen(function* () {
      const boot = yield* home
      const cli = yield* boot
      const playing = yield* cli.during(opening, () => Effect.never).pipe(Effect.forkChild)
      yield* until(cli, live => live.phase === 'playing')
      const server = yield* boot
      yield* TestClock.adjust(silenceMs * 3)
      assert.strictEqual((yield* until(server, () => true)).phase, 'playing')
      yield* Fiber.interrupt(playing)
      assert.match((yield* until(server, live => live.phase === 'failed')).summary, /stopped before it ended/)
    }),
  )

  it.effect('shows every step of another process’s match, however fast they follow each other', () =>
    Effect.gen(function* () {
      const boot = yield* home
      const server = yield* boot
      const cli = yield* boot
      const seen = yield* server.changes.pipe(
        Stream.takeUntil(live => live?.phase === 'done'),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* cli.during(opening, ({ update }) =>
        Effect.andThen(
          update(live => ({ ...live, phase: 'judging' })),
          update(live => ({ ...live, phase: 'done' })),
        ),
      )
      assert.deepStrictEqual(
        [...(yield* Fiber.join(seen))].map(live => live?.phase ?? null),
        [null, 'playing', 'judging', 'done'],
      )
    }),
  )

  it.effect('says why a match failed', () =>
    Effect.gen(function* () {
      const boot = yield* home
      const server = yield* boot
      const cli = yield* boot
      yield* cli.during(opening, () => Effect.fail(new Error('no account can play'))).pipe(Effect.exit)
      assert.strictEqual((yield* until(server, live => live.phase === 'failed')).summary, 'no account can play')
    }),
  )

  it.effect('ends the board of a process that was killed, which says nothing', () =>
    Effect.gen(function* () {
      const shared = yield* memoryTransport()
      const boardOf = (silent: { value: boolean }) =>
        Effect.gen(function* () {
          const transport = yield* shared.forBus
          const bus = yield* EventBuses.overTransport({
            transport: { ...transport, append: record => (silent.value ? Effect.succeed(0) : transport.append(record)) },
          })

          return yield* makeLiveBoard({ bus })
        })
      const server = yield* boardOf({ value: false })
      const cut = { value: false }
      const cli = yield* boardOf(cut)
      yield* cli.during(opening, () => Effect.never).pipe(Effect.forkChild)
      yield* until(server, live => live.phase === 'playing')
      cut.value = true
      yield* TestClock.adjust(silenceMs)
      assert.match((yield* until(server, live => live.phase === 'failed')).summary, /command or server playing this match stopped/)
    }),
  )
})
