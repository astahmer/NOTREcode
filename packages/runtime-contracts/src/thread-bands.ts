import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Option, Schema, Stream } from 'effect'
import { AnswerData, cardStillReading, type ContextCard, ContextCards } from './context-cards.ts'
import { FieldPath } from './ui.ts'

/**
 * What a band above the composer says while it is folded (`ThreadBand`, golden rule 16), and the one line every band
 * folds into (plans/work/web-thread-ux.md RM-2, RM-3, RM-8). A plugin declares its words as data next to its dock item;
 * the host decides which are said, in what order, so no view names a plugin's band.
 */

/**
 * One thing a band may say. It holds while `when` passes over the answer and, when the band lists something, while at
 * least one entry passes `where` and not `unless`; `{count}` in `text` is how many do.
 */
const Clause = Schema.Struct({
  when: Schema.optionalKey(AnswerData.Check),
  where: Schema.optionalKey(AnswerData.Check),
  unless: Schema.optionalKey(AnswerData.Check),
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
  /** While the bands show, its own row says what these words say: they are said only while it is folded. */
  foldedOnly: Schema.optionalKey(Schema.Boolean),
  failed: Clauses,
  needs: Clauses,
  live: Clauses,
  counts: Clauses,
  /**
   * How the band stands as a button in the thread's jump row (`threads.edgeBands`): its icon, the short words while
   * `when` holds over the answer, and the strip name a press opens with Status. Only a `live` band stands there.
   */
  edge: Schema.optionalKey(
    Schema.Struct({
      icon: Schema.String,
      when: Schema.optionalKey(AnswerData.Check),
      text: AnswerData.Templates,
      strip: Schema.optionalKey(Schema.NonEmptyString),
    }),
  ),
})
export type ThreadBand = typeof ThreadBand.Type

const states = ['failed', 'needs', 'live', 'quiet'] as const

export const ThreadBandView = Schema.Struct({
  /** `plugin.id`. */
  id: Schema.String,
  title: Schema.String,
  state: Schema.Literals(states),
  text: Schema.String,
  /** How many things need the person, where the words of `needs` count them: the number in `text`, never one of its own. */
  count: Schema.optionalKey(Schema.Int),
  /** Said only while the bands are folded (`ThreadBand.foldedOnly`). */
  foldedOnly: Schema.optionalKey(Schema.Boolean),
  /** The jump-row button's icon, short words and strip name, when the band declares one and its `when` holds. */
  edge: Schema.optionalKey(
    Schema.Struct({
      icon: Schema.String,
      text: Schema.String,
      strip: Schema.optionalKey(Schema.String),
    }),
  ),
})
export type ThreadBandView = typeof ThreadBandView.Type

const said = (clause: Clause, answer: Schema.Json, entries: ReadonlyArray<Schema.Json> | null) => {
  if (!AnswerData.passes(clause.when, answer)) return null
  const count = (entries ?? []).filter(
    entry => AnswerData.passes(clause.where, entry) && (clause.unless === undefined || !AnswerData.passes(clause.unless, entry)),
  ).length
  return entries !== null && count === 0 ? null : AnswerData.counted(clause.text, answer, count)
}

/** The band's jump-row button while it is live and its `edge.when` holds, else null. */
const edgeOf = (band: ThreadBand, state: ThreadBandView['state'], answer: Schema.Json): NonNullable<ThreadBandView['edge']> | null => {
  if (state !== 'live' || band.edge === undefined || !AnswerData.passes(band.edge.when, answer)) return null
  const text = AnswerData.filled(band.edge.text, answer, 0)
  if (text === null) return null
  return { icon: band.edge.icon, text, ...(band.edge.strip === undefined ? {} : { strip: band.edge.strip }) }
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
    const words = said(clause, answer, entries)
    if (words === null) continue
    const count = state === 'needs' && words.count !== null && Number.isInteger(words.count) ? { count: words.count } : {}
    const edge = edgeOf(band, state, answer)
    return {
      id: `${band.plugin}.${band.id}`,
      title: band.title,
      state,
      text: words.text,
      ...count,
      ...(edge === null ? {} : { edge }),
      ...(band.foldedOnly === true ? { foldedOnly: true } : {}),
    }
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

/** Which part of the line one read answers: the bands, or the context cards that need the person (both when left out). */
const ThreadBandPart = Schema.Literals(['bands', 'cards'])
type ThreadBandPart = typeof ThreadBandPart.Type

/** Whether a view is the quiet fact of a card that has not answered yet (`ThreadBandPart` `cards`). */
const isStillReading = (view: ThreadBandView): boolean => view.state === 'quiet' && view.text === cardStillReading(view.title)

/** Every band of the thread with something to say, each read on its own; a band that fails or runs late is left out. */
const bandViews = (
  invoke: (operation: string, payload: Schema.Json) => Effect.Effect<unknown, unknown>,
  threadId: string,
  declared: ReadonlyArray<ThreadBand>,
): Effect.Effect<ReadonlyArray<ThreadBandView>> =>
  Effect.forEach(
    declared,
    band =>
      invoke(band.query.operation, input(band, threadId)).pipe(
        Effect.flatMap(value => Schema.decodeUnknownEffect(Schema.Json)(value)),
        Effect.map(value => view(band, value)),
        Effect.timeout(bandTimeout),
        Effect.catchCause(() => Effect.succeed(null)),
        // The wait, not the query: a read another caller already started has no span in this trace.
        Effect.withSpan('thread band read', { attributes: { band: `${band.plugin}.${band.id}` } }),
      ),
    { concurrency: 'unbounded' },
  ).pipe(Effect.map(views => views.filter(band => band !== null)))

/**
 * The cards that need the person, in the column's order; a card that is still reading at its cut-off is one quiet fact
 * before them, the first of the line's counts, so the line says it is waiting and never that it failed.
 */
const cardViews = (
  invoke: (operation: string, payload: Schema.Json) => Effect.Effect<unknown, unknown>,
  threadId: string,
  asking: ReadonlyArray<ContextCard>,
): Effect.Effect<ReadonlyArray<ThreadBandView>> =>
  ContextCards.read((operation, payload) => (operation === 'ui.contributions' ? Effect.succeed(asking) : invoke(operation, payload)), {
    threadId,
    since: null,
  }).pipe(
    Effect.map((cards): ReadonlyArray<ThreadBandView> =>
      cards.flatMap((card): ReadonlyArray<ThreadBandView> => {
        if (card.needs !== null) return [{ id: card.id, title: card.title, state: 'needs', text: `${card.title}: ${card.needs}` }]
        if (card.unread === true) return [{ id: card.id, title: card.title, state: 'quiet', text: cardStillReading(card.title) }]
        return []
      }),
    ),
    Effect.withSpan('thread band cards read', { attributes: { cards: asking.length } }),
  )

/**
 * The line's facts. Without `part`, every band with something to say, then what the context cards need from the person, so
 * a pane too narrow for the column still says it: the answer the CLI, agents and MCP get. With `part`, only that part:
 * the page asks both at once and draws each as it answers. A band whose query fails or runs late is left out: the line is
 * never an error.
 */
const read = <E>(
  invoke: (operation: string, payload: Schema.Json) => Effect.Effect<unknown, E>,
  threadId: string,
  part?: ThreadBandPart,
): Effect.Effect<ReadonlyArray<ThreadBandView>> =>
  Effect.gen(function* () {
    const answer = yield* invoke('ui.contributions', {})
    const contributions: ReadonlyArray<unknown> = Array.isArray(answer) ? answer : []
    const declared = of(contributions)
    const own = new Set(declared.map(band => band.plugin))
    // A card whose plugin has a band says its need there; one a run card answers in place is already on the composer.
    const asking = ContextCards.of(contributions).filter(card => card.needs !== undefined && card.answeredInPlace === undefined && !own.has(card.plugin))
    if (part === 'bands') return yield* bandViews(invoke, threadId, declared)
    if (part === 'cards') return yield* cardViews(invoke, threadId, asking)
    // Beside each other: the line waits for its slowest query, never for a slow band and then for a slow card.
    const [bands, cards] = yield* Effect.all([bandViews(invoke, threadId, declared), cardViews(invoke, threadId, asking)], {
      concurrency: 'unbounded',
    })

    return [...bands, ...cards.filter(card => !isStillReading(card))]
  }).pipe(Effect.catchCause(() => Effect.succeed([])))

/** A band's id each time its watch reports a change; an opening event for the state now, which the line has read, is left out. */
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
            stream(band.query.watch, AnswerData.watchInput(band.query, { threadId })).pipe(
              Stream.drop(AnswerData.opening(band.query)),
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

/**
 * The host's pick: failed, then needs, then live, `room` of them at most; quiet bands are only counted. A band whose id
 * is in `leaveOut` (it already stands as a button in the jump row) says nothing in the line. Within one state the order of
 * `views` holds: the line passes the cards still reading first (the first count), then the bands, then the cards that answered.
 */
const pick = (views: ReadonlyArray<ThreadBandView>, room: number, leaveOut: ReadonlyArray<string> = []): ThreadLine => {
  const kept = leaveOut.length === 0 ? views : views.filter(each => !leaveOut.includes(each.id))
  const facts = states.flatMap(state => (state === 'quiet' ? [] : kept.filter(each => each.state === state)))
  const hidden = facts.slice(room)
  const needing = hidden.filter(each => each.state === 'needs').length
  return {
    facts: facts.slice(0, room),
    more: hidden.length === 0 ? null : needing > 0 ? `${String(needing)} ${needing === 1 ? 'needs' : 'need'} you` : `${String(hidden.length)} more`,
    counts: kept.filter(each => each.state === 'quiet'),
  }
}

/** How every client reads the bands folded into a thread's one line. */
export class ThreadBands {
  static readonly of = of
  static readonly view = view
  static readonly read = read
  static readonly changes = changes
  static readonly pick = pick
  static readonly isStillReading = isStillReading
}

const Thread = Schema.Struct({ threadId: Schema.NonEmptyString.annotate({ description: 'Thread id, as `notre threads list` prints it.' }) })

export const uiThreadBands = defineOperation({
  id: 'ui.threadBands',
  kind: 'query',
  // Any plugin may contribute a band, and each band names its own query: only every plugin gives every band.
  callsOthersById: true,
  exposure: ['ui'],
  description:
    'What the bands above a thread\'s composer say while they are folded into one line (`ThreadBand` in `ui.contributions`): each with its state (`failed`, `needs` you, `live`, or `quiet`) and its words, such as "1 goal paused" or "3 queued". A band with nothing to say is left out. `part` reads only the bands or only the context cards that need you (the page asks both apart). Read-only.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    part: Schema.optionalKey(
      ThreadBandPart.annotate({
        description:
          'Which part to read: `bands` (what each band says) or `cards` (what the context cards need, a card still reading at its cut-off as a quiet fact). Omit for both.',
      }),
    ),
  }),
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
  // The watches it follows, and which bands there are, belong to one generation.
  onGenerationChange: 'restart',
})
