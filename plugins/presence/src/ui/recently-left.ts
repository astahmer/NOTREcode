import { KernelClient } from '@notrecode/web-plugin/client'
import { Clock, Duration, Effect, Queue, Schema, Stream } from 'effect'
import { type PresenceView, presenceList } from '../contracts/heartbeat.ts'
import { type PresenceOverview, presenceOverview } from '../contracts/views.ts'

/**
 * Recently left (M22): a person who was here and disconnected (closed the page, their lease expired, they left) stays
 * listed for `leftMillis`, dimmed, "left 4m ago", in the header's people list and in Here now; never on a thread row and
 * never in a count (Slack's and Discord's "last active", Figma's file viewers keep no such trace). Persons only: an agent
 * that stops is its run ending, told elsewhere. No toast: it is there when looked for.
 *
 * The page's own memory, never stored on the server and never sent: what the page saw in the overview it already follows
 * (`presence.overview`, shared with the rows), and who of those is gone from it. Gone is not left: the overview leaves out
 * whoever hides where they are, a face past a row's three and a lease gone quiet, so one `presence.list` of their last
 * thread tells them apart. Listed and fresh: they are still here (hidden, or past the faces) and nothing is drawn; listed
 * stale: they went quiet `ageMillis` ago; not listed: they left now. A reload forgets them.
 */

/** How long one who left stays listed (owner ask). */
const leftMillis = 600_000

/** The coarse tick a "left 4m ago" moves on, run only while such a row is drawn. */
const tickMillis = 30_000

/** One person who left: who, where they were last seen (the thread and its title), and when they left. */
export const LeftPerson = Schema.Struct({
  participant: Schema.String,
  name: Schema.NullOr(Schema.String),
  thread: Schema.String,
  title: Schema.String,
  at: Schema.Number,
})
export type LeftPerson = typeof LeftPerson.Type

/** Someone the overview names now: a person on a thread the reader can read. */
type Seen = Omit<LeftPerson, 'at'>

/** What the page remembers: who the last overview named, and who left. */
export type LeftMemory = { readonly seen: ReadonlyMap<string, Seen>; readonly left: ReadonlyArray<LeftPerson> }

/** What one overview did to the memory, and who it no longer names (to ask about). */
type LeftStep = { readonly memory: LeftMemory; readonly gone: ReadonlyArray<Seen> }

const empty: LeftMemory = { seen: new Map(), left: [] }

/** The persons of an overview, each once, where it names them first (the thread seen last). Never an agent. */
const personsOf = (overview: PresenceOverview): ReadonlyMap<string, Seen> => {
  const persons = new Map<string, Seen>()
  for (const thread of overview.threads)
    for (const watcher of thread.watchers)
      if (watcher.kind === 'human' && !persons.has(watcher.participant))
        persons.set(watcher.participant, { participant: watcher.participant, name: watcher.name, thread: thread.thread, title: thread.title ?? thread.thread })
  return persons
}

/** Whether one who left `at` is still listed at `now`. */
const recent = (person: LeftPerson, now: number) => now - person.at < leftMillis

/**
 * A new overview: who it names is seen (and no longer left: they came back), and who was seen and is gone from it is
 * `gone`, to be asked about. Forgetting them at once means a second island reading the same overview asks nothing again.
 */
const observe = (memory: LeftMemory, overview: PresenceOverview, now: number): LeftStep => {
  const seen = personsOf(overview)
  const gone = [...memory.seen.values()].filter(person => !seen.has(person.participant))
  const left = memory.left.filter(person => !seen.has(person.participant) && recent(person, now))
  return { memory: { seen, left: left.length === memory.left.length ? memory.left : left }, gone }
}

/**
 * What `presence.list` of their last thread said about one gone from the overview (null: it could not tell, so they are
 * gone for the reader): still here and fresh, nothing; quiet, they left when they went quiet; not listed, they left now.
 */
const judge = (memory: LeftMemory, person: Seen, view: PresenceView | null, now: number): LeftMemory => {
  // Back in an overview read since: the answer is late.
  if (memory.seen.has(person.participant)) return memory
  const leases = view === null ? [] : view.watchers.filter(watcher => watcher.participant === person.participant)
  if (leases.some(watcher => !watcher.stale)) return memory
  const quiet = Math.min(...leases.map(watcher => watcher.ageMillis))
  const at = Number.isFinite(quiet) ? now - quiet : now
  return { ...memory, left: [{ ...person, at }, ...memory.left.filter(other => other.participant !== person.participant)] }
}

/** The ones to draw at `now`, the latest to leave first. */
const shownAt = (left: ReadonlyArray<LeftPerson>, now: number) => left.filter(person => recent(person, now)).toSorted((a, b) => b.at - a.at)

/** "left just now", "left 4m ago": minutes, as the tick is coarse. */
const ago = (millis: number) => {
  const minutes = Math.floor(Math.max(0, millis) / 60_000)
  return minutes < 1 ? 'left just now' : `left ${String(minutes)}m ago`
}

/** The page's one memory, and who listens to its `left`. */
const live = { memory: empty, listeners: new Set<(left: ReadonlyArray<LeftPerson>) => void>() }

const remember = (memory: LeftMemory) => {
  const before = live.memory.left
  live.memory = memory
  if (memory.left !== before) for (const listener of live.listeners) listener(memory.left)
}

/** Hears one overview: forgets who came back, asks about each one gone. */
const heard = Effect.fn('recently left hear')(function* (overview: PresenceOverview) {
  const now = yield* Clock.currentTimeMillis
  const step = observe(live.memory, overview, now)
  remember(step.memory)
  if (step.gone.length === 0) return
  const client = yield* KernelClient

  yield* Effect.forEach(
    step.gone,
    person =>
      client.invoke(presenceList, { thread: person.thread }).pipe(
        Effect.match({ onSuccess: view => view, onFailure: () => null }),
        Effect.flatMap(view => Clock.currentTimeMillis.pipe(Effect.map(at => remember(judge(live.memory, person, view, at))))),
      ),
    { concurrency: 4, discard: true },
  )
})

/** The left now, then each change. */
const lefts = Stream.callback<ReadonlyArray<LeftPerson>>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = (left: ReadonlyArray<LeftPerson>) => Queue.offerUnsafe(queue, left)
      live.listeners.add(listener)
      listener(live.memory.left)
      return listener
    }),
    listener => Effect.sync(() => live.listeners.delete(listener)),
  ),
)

/**
 * Who left and the time, for an island: the page's memory, kept up by the overview the page already follows (replayed,
 * so no stream is added). Each island hears the same overview; the memory forgets as it hears, so asking is done once.
 */
const changes = Stream.merge(
  lefts,
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(presenceOverview, {}, { replay: true })))).pipe(
    Stream.mapEffect(heard),
    // Presence is the quietest part of the page (D20): a refused or broken stream leaves the memory as it is.
    Stream.catchCause(() => Stream.empty),
    Stream.drain,
  ),
).pipe(Stream.mapEffect(left => Clock.currentTimeMillis.pipe(Effect.map(now => ({ left, now })))))

/** The coarse clock a "left 4m ago" reads, subscribed only while one is drawn. */
const ticks = Stream.tick(Duration.millis(tickMillis)).pipe(Stream.mapEffect(() => Clock.currentTimeMillis))

/** Recently left: the page's memory of who left, its rules, and the words a dimmed row says. */
export class RecentlyLeft {
  static readonly leftMillis = leftMillis
  static readonly tickMillis = tickMillis
  static readonly empty = empty
  static readonly observe = observe
  static readonly judge = judge
  static readonly shownAt = shownAt
  static readonly ago = ago
  static readonly changes = changes
  static readonly ticks = ticks
  /** Hears an overview as the page would (a test, with a `KernelClient` of its own). */
  static readonly heard = heard
  /** The page's memory now (a test). */
  static readonly now = () => live.memory
  /** Starts the page's memory over (a test). */
  static readonly reset = () => remember(empty)
}
