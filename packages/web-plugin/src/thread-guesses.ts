import { Effect, Queue, Schema, Stream } from 'effect'

/** The fields of a reader's own mark a press sets (`threads.mark`); an absent one keeps what the row shows. */
const GuessedMark = Schema.Struct({
  pinned: Schema.optionalKey(Schema.Boolean),
  done: Schema.optionalKey(Schema.Boolean),
  snoozedUntil: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  unread: Schema.optionalKey(Schema.Boolean),
})

/** What a person pressed on a thread, as every view of the page can draw it before the server answers. */
const ThreadGuess = Schema.Union([
  Schema.TaggedStruct('Renamed', { threadId: Schema.String, title: Schema.String }),
  Schema.TaggedStruct('Archived', { threadId: Schema.String }),
  Schema.TaggedStruct('Marked', { threadId: Schema.String, mark: GuessedMark }),
  /** Mark all read over the project the pressing list shows, in the list's own form (`''`: every project). */
  Schema.TaggedStruct('ReadAll', { project: Schema.String }),
])
type ThreadGuess = typeof ThreadGuess.Type

/**
 * One step of a guess: `guessed` at the press, then `held` when the server took the write or `refused` when it did not.
 * `at` is the `updatedAt` the server gave the thread: a view whose row is newer already holds the change, or a later one.
 */
export const ThreadGuessEvent = Schema.Struct({
  id: Schema.Number,
  guess: ThreadGuess,
  step: Schema.Literals(['guessed', 'held', 'refused']),
  at: Schema.Number,
})
export type ThreadGuessEvent = typeof ThreadGuessEvent.Type

/** A guess whose write is still in flight. */
export const PendingGuess = Schema.Struct({ id: Schema.Number, guess: ThreadGuess })
export type PendingGuess = typeof PendingGuess.Type

const pending = new Map<number, ThreadGuess>()
const listeners = new Set<(event: ThreadGuessEvent) => void>()
let lastId = 0

const publish = (event: ThreadGuessEvent) => {
  if (event.step === 'guessed') pending.set(event.id, event.guess)
  else pending.delete(event.id)
  for (const listener of listeners) listener(event)
}

/** The guesses in flight on subscribe, so a list opened during a write draws it too, then every step. */
const changes: Stream.Stream<ThreadGuessEvent> = Stream.callback<ThreadGuessEvent>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = (event: ThreadGuessEvent) => Queue.offerUnsafe(queue, event)
      listeners.add(listener)
      for (const [id, guess] of pending) listener({ id, guess, step: 'guessed', at: 0 })
      return listener
    }),
    listener => Effect.sync(() => listeners.delete(listener)),
  ),
)

/**
 * Runs `write` with `guess` shown in every view of the page meanwhile. A failed or interrupted write takes it back; the
 * server stays authoritative either way, since the thread feed carries what it really did.
 */
const during = <A, E, R>(options: {
  readonly guess: ThreadGuess
  readonly write: Effect.Effect<A, E, R>
  /** The thread's `updatedAt` in the answer; left out for a mark, which does not move it. */
  readonly at?: (answer: A) => number
}): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    lastId += 1
    // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: another write bumps lastId before this one ends
    const id = lastId
    const guess = options.guess
    publish({ id, guess, step: 'guessed', at: 0 })
    return options.write.pipe(
      Effect.onExit(exit =>
        Effect.sync(() =>
          publish(exit._tag === 'Success' ? { id, guess, step: 'held', at: options.at?.(exit.value) ?? 0 } : { id, guess, step: 'refused', at: 0 }),
        ),
      ),
    )
  })

/** The guesses in flight after `event`. */
const pendingAfter = (guesses: ReadonlyArray<PendingGuess>, event: ThreadGuessEvent): ReadonlyArray<PendingGuess> => {
  const others = guesses.filter(each => each.id !== event.id)
  return event.step === 'guessed' ? [...others, { id: event.id, guess: event.guess }] : others
}

/** `rows` with every rename and archive in flight drawn over them; the same array when none touches them. */
const drawn = <Row extends { readonly id: string; readonly title: string }>(
  rows: ReadonlyArray<Row>,
  guesses: ReadonlyArray<PendingGuess>,
): ReadonlyArray<Row> =>
  guesses.reduce<ReadonlyArray<Row>>((shown, { guess }) => {
    if (guess._tag !== 'Renamed' && guess._tag !== 'Archived') return shown
    if (!shown.some(row => row.id === guess.threadId)) return shown
    return guess._tag === 'Archived'
      ? shown.filter(row => row.id !== guess.threadId)
      : shown.map(row => (row.id === guess.threadId ? { ...row, title: guess.title } : row))
  }, rows)

/**
 * The rows once the server took `guess` at `at`: the change becomes the row's own, so nothing flickers between the answer
 * and the feed's event. A row the feed already moved past `at` is left alone.
 */
const settled = <Row extends { readonly id: string; readonly title: string; readonly updatedAt: number }>(
  rows: ReadonlyArray<Row>,
  held: { readonly id: number; readonly guess: ThreadGuess; readonly at: number },
): ReadonlyArray<Row> => {
  const guess = held.guess
  if (guess._tag !== 'Renamed' && guess._tag !== 'Archived') return rows
  const older = rows.some(row => row.id === guess.threadId && row.updatedAt < held.at)
  return older ? drawn(rows, [held]) : rows
}

/**
 * A rename, an archive or a mark shown in every view of the page at the press (apps/web/README.md "How the page syncs"): the thread
 * lists and the shell's titles draw from the `threads.watch` feed, which the transport's `optimistic` overlay (one guess
 * per keyed read) does not reach. A guess lives here only while its write is in flight.
 */
export class ThreadGuesses {
  static readonly changes = changes
  static readonly during = during
  static readonly pendingAfter = pendingAfter
  static readonly drawn = drawn
  static readonly settled = settled
}
