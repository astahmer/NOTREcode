import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Option, Schema, Stream } from 'effect'
import { AnswerData, ContextCards } from './context-cards.ts'
import { FieldPath } from './ui.ts'

/**
 * What a band above the composer says while it is folded (`ThreadBand`, golden rule 16), and the one line every band
 * folds into (plans/work/web-thread-ux.md RM-2, RM-3, RM-8). A plugin declares its words as data next to its dock item;
 * the host decides which are said, in what order, so no view names a plugin's band.
 */

/**
 * One thing a band may say. It holds while `when` passes over the answer and, when the band lists something, while at
 * least one entry passes `where`; `{count}` in `text` is how many do.
 */
const Clause = Schema.Struct({
  when: Schema.optionalKey(AnswerData.Check),
  where: Schema.optionalKey(AnswerData.Check),
  text: AnswerData.Templates,
})
type Clause = typeof Clause.Type

/** What a band may say in one state: the first clause that holds is said. */
const Clauses = Schema.optionalKey(Schema.NonEmptyArray(Clause))

/**
 * One band. `query` is read with `{threadId}` in its input and again on every `watch` event; `list` is where its entries
 * are (default: the answer, when it is a list). `failed`, `needs` and `live` are facts: the first that holds is said at
 * the left of the line; `needs` is only for a named action the person has not taken. With none of them the band is
 * quiet and the first of `counts` that holds is counted at the right end; none holding, it says nothing.
 */
export const ThreadBand = Schema.TaggedStruct('ThreadBand', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  title: Schema.NonEmptyString,
  /** Orders the bands of one state and the counts, lowest first; the last count is the last one a narrow line drops. */
  rank: Schema.optionalKey(Schema.Number),
  query: AnswerData.Query,
  list: Schema.optionalKey(FieldPath),
  failed: Clauses,
  needs: Clauses,
  live: Clauses,
  counts: Clauses,
})
export type ThreadBand = typeof ThreadBand.Type

const states = ['failed', 'needs', 'live', 'quiet'] as const

export const ThreadBandView = Schema.Struct({
  /** `plugin.id`. */
  id: Schema.String,
  title: Schema.String,
  state: Schema.Literals(states),
  text: Schema.String,
})
export type ThreadBandView = typeof ThreadBandView.Type

const said = (clause: Clause, answer: Schema.Json, entries: ReadonlyArray<Schema.Json> | null): string | null => {
  if (!AnswerData.passes(clause.when, answer)) return null
  const count = (entries ?? []).filter(entry => AnswerData.passes(clause.where, entry)).length
  return entries !== null && count === 0 ? null : AnswerData.filled(clause.text, answer, count)
}

/** What a band says for its query's answer; null when it has nothing to say. */
const view = (band: ThreadBand, answer: Schema.Json): ThreadBandView | null => {
  const listed = band.list === undefined ? answer : AnswerData.at(answer, band.list)
  const entries = Array.isArray(listed) ? listed : band.list === undefined ? null : []
  const clauses = [
    ...(band.failed ?? []).map(clause => ['failed', clause] as const),
    ...(band.needs ?? []).map(clause => ['needs', clause] as const),
    ...(band.live ?? []).map(clause => ['live', clause] as const),
    ...(band.counts ?? []).map(clause => ['quiet', clause] as const),
  ]
  for (const [state, clause] of clauses) {
    const text = said(clause, answer, entries)
    if (text !== null) return { id: `${band.plugin}.${band.id}`, title: band.title, state, text }
  }
  return null
}

const decodeBand = Schema.decodeUnknownOption(ThreadBand)

/** The bands among `ui.contributions`' entries, in rank order (default 1000), then by id. */
const of = (entries: ReadonlyArray<unknown>): ReadonlyArray<ThreadBand> =>
  entries
    .flatMap(entry => Option.toArray(decodeBand(entry)))
    .sort((left, right) => (left.rank ?? 1000) - (right.rank ?? 1000) || `${left.plugin}.${left.id}`.localeCompare(`${right.plugin}.${right.id}`))

const input = (band: ThreadBand, threadId: string) => AnswerData.inputOf(band.query.input ?? {}, { threadId })

/** How long one band's query may take before the line leaves it out: a hung plugin never holds the line. */
const bandTimeout = '5 seconds'

/**
 * Every band of a thread with something to say, then what the context cards need from the person, so a pane too narrow
 * for the column still says it. A band whose query fails or runs late is left out: the line is never an error.
 */
const read = <E>(
  invoke: (operation: string, payload: Schema.Json) => Effect.Effect<unknown, E>,
  threadId: string,
): Effect.Effect<ReadonlyArray<ThreadBandView>> =>
  Effect.gen(function* () {
    const answer = yield* invoke('ui.contributions', {})
    const contributions: ReadonlyArray<unknown> = Array.isArray(answer) ? answer : []
    const bands = yield* Effect.forEach(
      of(contributions),
      band =>
        invoke(band.query.operation, input(band, threadId)).pipe(
          Effect.flatMap(value => Schema.decodeUnknownEffect(Schema.Json)(value)),
          Effect.map(value => view(band, value)),
          Effect.timeout(bandTimeout),
          Effect.catchCause(() => Effect.succeed(null)),
        ),
      { concurrency: 'unbounded' },
    )
    const own = new Set(of(contributions).map(band => band.plugin))
    // A card whose plugin has a band says its need there; one a run card answers in place is already on the composer.
    const asking = ContextCards.of(contributions).filter(card => card.needs !== undefined && card.answeredInPlace === undefined && !own.has(card.plugin))
    const cards = yield* ContextCards.read((operation, payload) => (operation === 'ui.contributions' ? Effect.succeed(asking) : invoke(operation, payload)), {
      threadId,
      since: null,
    })

    return [
      ...bands.filter(band => band !== null),
      ...cards.flatMap(card =>
        card.needs === null ? [] : [{ id: card.id, title: card.title, state: 'needs' as const, text: `${card.title}: ${card.needs}` }],
      ),
    ]
  }).pipe(Effect.catchCause(() => Effect.succeed([])))

/** A band's id each time its watch reports a change; the first event is the state now, which the line has read. */
const changes = <E>(
  stream: (operation: string, payload: Schema.Json) => Stream.Stream<unknown, E>,
  bands: ReadonlyArray<ThreadBand>,
  threadId: string,
): Stream.Stream<{ readonly band: string }> =>
  Stream.mergeAll({ concurrency: 'unbounded' })(
    bands.flatMap(band =>
      band.query.watch === undefined
        ? []
        : [
            stream(band.query.watch, input(band, threadId)).pipe(
              Stream.drop(1),
              Stream.map(() => ({ band: `${band.plugin}.${band.id}` })),
              Stream.catchCause(() => Stream.empty),
            ),
          ],
    ),
  )

interface ThreadLine {
  /** What is said at the left, most urgent first. */
  readonly facts: ReadonlyArray<ThreadBandView>
  /** The facts there was no room for: "2 more", or "1 needs you" when the hidden ones do. */
  readonly more: string | null
  /** The quiet counts, in the order a narrow line drops them. */
  readonly counts: ReadonlyArray<ThreadBandView>
}

/** The host's pick: failed, then needs, then live, `room` of them at most; quiet bands are only counted. */
const pick = (views: ReadonlyArray<ThreadBandView>, room: number): ThreadLine => {
  const facts = states.flatMap(state => (state === 'quiet' ? [] : views.filter(each => each.state === state)))
  const hidden = facts.slice(room)
  const needing = hidden.filter(each => each.state === 'needs').length
  return {
    facts: facts.slice(0, room),
    more: hidden.length === 0 ? null : needing > 0 ? `${String(needing)} ${needing === 1 ? 'needs' : 'need'} you` : `${String(hidden.length)} more`,
    counts: views.filter(each => each.state === 'quiet'),
  }
}

/** How every client reads the bands folded into a thread's one line. */
export class ThreadBands {
  static readonly of = of
  static readonly view = view
  static readonly read = read
  static readonly changes = changes
  static readonly pick = pick
}

const Thread = Schema.Struct({ threadId: Schema.NonEmptyString.annotate({ description: 'Thread id, as `notre threads list` prints it.' }) })

export const uiThreadBands = defineOperation({
  id: 'ui.threadBands',
  kind: 'query',
  // Any plugin may contribute a band, and each band names its own query: only every plugin gives every band.
  callsOthersById: true,
  exposure: ['ui'],
  description:
    'What the bands above a thread\'s composer say while they are folded into one line (`ThreadBand` in `ui.contributions`): each with its state (`failed`, `needs` you, `live`, or `quiet`) and its words, such as "1 goal paused" or "3 queued". A band with nothing to say is left out. Read-only.',
  input: Thread,
  output: Schema.Array(ThreadBandView),
})

export const uiThreadBandsChanges = defineOperation({
  id: 'ui.threadBandsChanges',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    "Each change a thread's bands declare a watch for (`ThreadBand.query.watch`): the band's id, once per event, so the line reads `ui.threadBands` again. Read-only.",
  input: Thread,
  output: Schema.Struct({ band: Schema.String }),
})
