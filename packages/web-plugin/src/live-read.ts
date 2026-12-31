import { heardLatest } from '@notrecode/runtime-contracts/heard'
import { settled } from '@notrecode/runtime-contracts/settled'
import { ReadsLetGo } from '@notrecode/transport/client'
import { Clock, Duration, Effect, Option, Predicate, Queue, Ref, Result, Schema, Stream } from 'effect'
import { isNotExposed } from './client.ts'
import { LiveTrouble } from './live-trouble.ts'
import { PageVisibility } from './visibility.ts'

/** A read the server never answered: it counts as failed, so the reads after it still run. */
class ReadTimedOut extends Schema.TaggedError<ReadTimedOut>()('ReadTimedOut', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A read that takes longer than this has lost its answer, unless its view says `answersWithin`: most page reads take a few seconds. */
const longestRead = Duration.seconds(15)

/** The longest a read that keeps failing gets: a list that takes 20 s on a busy server is then shown instead of asked for ever. */
const longestRetried = Duration.seconds(60)

/** A trouble shorter than this is not told: the view shows its last rows and the read is tried again. */
const toldAfter = 30_000

/** Before the 2nd, 3rd… try. A lost connection is asked for sooner: the call fails in the page and costs the server nothing. */
const pauseBefore = (trouble: Trouble) => Math.min(trouble.offline ? 4_000 : 60_000, 2_000 * 2 ** (trouble.failures - 1))

const isOffline = Predicate.isTagged('Disconnected')

/** Failed tries in a row: when the first of them started, and whether the view was told. */
interface Trouble {
  readonly failures: number
  readonly since: number
  readonly told: boolean
  readonly offline: boolean
}

/** How long the first read waits for the word of a watch that opens with one: a watch that says nothing must not hide the view. */
const longestWord = Duration.seconds(2)

/**
 * A read a view keeps up to date: once at the start, then once more after each burst of `changes`. A running read always
 * finishes, and what changed meanwhile brings one more read after it, once the changes are quiet for 150 ms or 2 s after
 * the first. Restarting the read on each change instead never answers while changes come faster than the read.
 *
 * Give it to a `Subscription` keyed by what the read is for (a filter, a file, a thread): another key ends this read, so
 * its late answer is never shown. A counter in the key reads at once for a person's own action (Retry). A hidden browser
 * tab reads nothing, and once when it is shown again.
 *
 * `opensWithWord`: the watch behind `changes` says where things stand as soon as it opens (`processes.watch`,
 * `triggers.watch`). The first read then follows that word, so it is one read and not one before the word and one for it.
 *
 * `alreadyRead`: the view holds an answer when it starts to follow (a folder just listed), so the first read is the one for
 * the first change. A tab that comes back from hidden still reads at once: what changed meanwhile was not heard.
 *
 * `rest`: a costly read starts at least `atLeast` after the start of the one before it, however the changes pause. `since`
 * is when the view last read (null: never), so a panel that comes back within that time waits it out too, as a tab does.
 *
 * `answersWithin`: how long a read known to be slow may take before it counts as failed.
 *
 * A failure that passes by itself (no answer in time, a lost connection, an overloaded server) is tried again after a
 * pause that doubles from 2 s to 1 minute, each try with twice the time of the one before it. Changes meanwhile do not
 * hurry it: a busy thread changes every second, and a server that is late already must not be asked more. The try answers
 * for the changes that came before it, so they bring no read of their own. Only a failure that lasts 30 s becomes `failed`'s message, once. A refusal becomes it at once, and the next change reads again. The view
 * keeps what it shows either way.
 *
 * `trouble`: what other views on the page read too. Every failure then counts as passing and is reported there instead of
 * to `failed`, so all of them share one line and one Retry; an operation this server does not expose reports nothing.
 */
const followLiveRead = <A, E, R, E2, R2, F = never>(options: {
  readonly changes: Stream.Stream<unknown, E, R>
  readonly read: Effect.Effect<A, E2, R2>
  readonly failed?: (error: E | E2 | ReadTimedOut) => F
  readonly opensWithWord?: boolean
  readonly alreadyRead?: boolean
  readonly rest?: { readonly atLeast: Duration.Input; readonly since: number | null }
  readonly answersWithin?: Duration.Input
  readonly trouble?: LiveTrouble
}): Stream.Stream<A | F, never, R | R2> => {
  const { failed, rest } = options
  const within = options.answersWithin === undefined ? longestRead : Duration.fromInputUnsafe(options.answersWithin)
  const answersTo = (error: E | E2 | ReadTimedOut): ReadonlyArray<F> => (failed === undefined ? [] : [failed(error)])
  const answerWithin = (failures: number) => {
    const longest = Math.max(Duration.toMillis(within), Duration.toMillis(longestRetried))
    const time = Duration.millis(Math.min(longest, Duration.toMillis(within) * 2 ** failures))

    // A try given up ends on the server at once: else a Retry right after joins it, kept 2 s, and waits for nothing again.
    return options.read.pipe(
      Effect.provideService(ReadsLetGo, true),
      Effect.timeoutOrElse({
        duration: time,
        orElse: () => Effect.fail(new ReadTimedOut({ message: 'the server is slow to answer', hint: 'it is asked again by itself' })),
      }),
      Effect.result,
    )
  }

  const follow = ({ held, readAt }: { readonly held: Ref.Ref<boolean>; readonly readAt: Ref.Ref<number | null> }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Followed before the first read starts, so a change during that read is not missed.
        // Each change is its number: `heard` counts them all, `covered` those a later try has already read.
        const heard = yield* Ref.make(0)
        const covered = yield* Ref.make(0)
        const numbered = options.changes.pipe(Stream.mapEffect(() => Ref.updateAndGet(heard, count => count + 1)))
        const changed = yield* heardLatest([numbered])
        // A watch that failed or ended says no word: the read goes out at once, and `again` tells the failure.
        if (options.opensWithWord === true) yield* Queue.take(changed).pipe(Effect.timeoutOption(longestWord), Effect.ignore)
        const rested = Effect.gen(function* () {
          const last = yield* Ref.get(readAt)
          if (rest === undefined || last === null) return
          yield* Effect.sleep(Math.max(0, last + Duration.toMillis(rest.atLeast) - (yield* Clock.currentTimeMillis)))
        })
        const again = Stream.fromQueue(changed).pipe(
          settled({ quiet: '150 millis', atMost: '2 seconds', hold: rested }),
          Stream.filterEffect(change => Effect.map(Ref.get(covered), count => change > count)),
        )
        // What changed while the first read waited is in its answer. A failed watch keeps its failure for `again`.
        const opening = rested.pipe(Effect.andThen(Queue.clear(changed)), Effect.ignore)

        // Only the start holds an answer: a later follow is a tab that came back.
        const first = (yield* Ref.getAndSet(held, false)) ? Stream.empty : Stream.fromEffect<unknown, never, never>(opening)

        const place = yield* Effect.transposeOption(Option.map(Option.fromUndefinedOr(options.trouble), trouble => trouble.place))
        const says = (state: 'none' | 'waits' | 'reads') => (Option.isSome(place) ? place.value.says(state) : Effect.void)
        // A Retry may join a read another view has on its way, which knows nothing of later changes: only a pause that ran
        // its whole time makes the next try cover them.
        const pause = (trouble: Trouble) => {
          const time = Effect.sleep(pauseBefore(trouble)).pipe(
            Effect.andThen(Ref.get(heard)),
            Effect.flatMap(count => Ref.set(covered, count)),
          )

          return options.trouble === undefined ? time : Effect.raceFirst(time, options.trouble.asked)
        }

        /** One try. It answers what the view is told, and the trouble the next try starts with, if there is one. */
        const attempt = Effect.fnUntraced(function* (trouble: Trouble | null) {
          if (trouble !== null) {
            yield* pause(trouble)
            if (trouble.told) yield* says('reads')
          }
          const startedAt = yield* Clock.currentTimeMillis
          yield* Ref.set(readAt, startedAt)
          const result = yield* answerWithin(trouble?.failures ?? 0)
          if (Result.isSuccess(result)) {
            yield* says('none')
            return [[result.success], Option.none<Trouble>()] as const
          }
          const error = result.failure
          const over = options.trouble === undefined ? !LiveTrouble.passes(error) : isNotExposed(error)
          if (over) {
            yield* says('none')
            return [options.trouble === undefined ? answersTo(error) : [], Option.none<Trouble>()] as const
          }
          const failures = (trouble?.failures ?? 0) + 1
          const since = trouble?.since ?? startedAt
          const told = trouble?.told === true || (failures > 1 && (yield* Clock.currentTimeMillis) - since >= toldAfter)
          if (told) yield* says('waits')
          const tells = told && trouble?.told !== true && options.trouble === undefined

          return [tells ? answersTo(error) : [], Option.some<Trouble>({ failures, since, told, offline: isOffline(error) })] as const
        })

        return Stream.concat(first, again).pipe(
          Stream.flatMap(() => Stream.paginate<Trouble | null, A | F, never, R2>(null, attempt)),
          Stream.catch(error => Stream.fromIterable(answersTo(error))),
        )
      }),
    )

  return Stream.unwrap(
    // A view that starts in a hidden tab hears nothing until it is shown, so it reads then.
    Effect.sync(() => options.alreadyRead === true && PageVisibility.now()).pipe(
      Effect.flatMap(held => Effect.all({ held: Ref.make(held), readAt: Ref.make(rest?.since ?? null) })),
      Effect.map(state => PageVisibility.follow(follow(state))),
    ),
  )
}

/** The reads of a live view, each finished before the next. */
export class LiveRead {
  static readonly follow = followLiveRead
}
