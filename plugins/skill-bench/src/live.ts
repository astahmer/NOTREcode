import { type EventBusShape, EventTopic } from '@notrecode/events-bus/bus'
import { Cause, Clock, Effect, Exit, Fiber, Random, Stream, SubscriptionRef, SynchronizedRef } from 'effect'
import { LiveMatch } from './contracts.ts'

/**
 * The live board travels on the event bus, so a match played by `notre skill-bench run` in a shell shows in the arena
 * `notre serve` draws: both processes share the home's bus.
 */
const boardTopic = EventTopic.make({ name: 'skill-bench.live', schema: LiveMatch })

/** How often a match in play says so again: a server started mid-match hears the whole board within one beat. */
const beatMs = 5_000
/** How long a match in play may stay silent before its board says the command stopped: a killed process says nothing. */
export const silenceMs = 30_000

const inPlay = (board: LiveMatch) => board.phase === 'playing' || board.phase === 'judging'

const lost = (board: LiveMatch): LiveMatch => ({
  ...board,
  phase: 'failed',
  summary: 'The command or server playing this match stopped before it ended. Play the match again.',
})

const reasonOf = <E extends { readonly message: string }>(cause: Cause.Cause<E>) =>
  Cause.hasInterruptsOnly(cause) ? 'The match was stopped before it ended.' : (Cause.prettyErrors(cause)[0]?.message ?? 'The match failed.')

export type LiveUpdate = (change: (current: LiveMatch) => LiveMatch) => Effect.Effect<void>

/** The installation's live board: every process follows the bus, the one that plays a match writes to it. Needs a scope. */
export const makeLiveBoard = Effect.fn('skillbench live board')(function* (input: { readonly bus: EventBusShape }) {
  const { bus } = input
  const shown = yield* SubscriptionRef.make<LiveMatch | null>(null)
  /** The matches this process plays: it writes their boards itself, and skips them when the bus says them again. */
  const own = new Set<string>()
  /** Shows a board unless a later match holds the place; answers whether it did. */
  const offer = (next: LiveMatch) =>
    SubscriptionRef.modify(shown, current =>
      current === null || next.key === current.key || next.startedAt >= current.startedAt ? [true, next] : [false, current],
    )
  const heard = yield* bus.subscribe(boardTopic)
  yield* heard.pipe(
    Stream.flatMap(delivery => (delivery._tag === 'Event' && !own.has(delivery.value.key) ? Stream.succeed(delivery.value) : Stream.empty)),
    // Shown before the switch below, which drops what it has not passed on when the next board arrives.
    Stream.filterEffect(offer),
    Stream.switchMap(board => (inPlay(board) ? Stream.fromEffect(Effect.delay(Effect.succeed(lost(board)), silenceMs)) : Stream.empty)),
    Stream.runForEach(offer),
    Effect.forkScoped,
  )

  /** Shows a match while `play` runs it; a match that fails or is stopped ends its board with the reason. */
  const during = <A, E extends { readonly message: string }, R>(
    opening: Omit<LiveMatch, 'key' | 'startedAt'>,
    play: (match: { readonly key: string; readonly update: LiveUpdate }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis
      const key = `live-${startedAt.toString(36)}-${(yield* Random.nextIntBetween(0, 36 ** 4)).toString(36)}`
      own.add(key)
      const board = yield* SynchronizedRef.make<LiveMatch>({ ...opening, key, startedAt })
      // Written and said under one lock, so two judges finishing together never publish an older board last.
      const update: LiveUpdate = change =>
        SynchronizedRef.updateEffect(board, current => {
          const next = change(current)
          return offer(next).pipe(Effect.andThen(bus.publish(boardTopic, next)), Effect.as(next))
        })
      const say = update(current => current)
      yield* say
      const beats = yield* Effect.forkChild(Effect.forever(Effect.delay(say, beatMs)))

      return yield* play({ key, update }).pipe(
        Effect.onExit(exit =>
          Effect.andThen(
            Fiber.interrupt(beats),
            Exit.isFailure(exit) ? update(current => ({ ...current, phase: 'failed', summary: reasonOf(exit.cause) })) : Effect.void,
          ),
        ),
      )
    })

  return { changes: SubscriptionRef.changes(shown), during }
})
export type LiveBoard = Effect.Success<ReturnType<typeof makeLiveBoard>>
