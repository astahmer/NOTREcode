import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Codecs } from '@notrecode/kernel/codecs'
import { settled } from '@notrecode/runtime-contracts/settled'
import { ThreadBands, ThreadBandView, uiThreadBands, uiThreadBandsChanges } from '@notrecode/runtime-contracts/thread-bands'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { watchOf } from '@notrecode/web-plugin/followed-watch'
import { KernelClient } from '@notrecode/web-plugin/client'
import { composerAnswers } from '@notrecode/web-plugin/composer-answers'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Effect, Option, Schema, Stream } from 'effect'
import { lineCards, lineViews } from './line-views.ts'

/**
 * What the bands above the composer say while they are folded, in one line at the end of the messages (owner 2026-12-22,
 * plans/work/web-thread-ux.md RM-2, RM-3): at the left what failed or needs the person in its own colour, the turn at
 * work, then what else runs; at the right the counts of what is quiet ("1 goal paused · 2 triggers · 3 queued"). A
 * press shows the bands again. Every band's word comes from its own data (`ThreadBand`), so a plugin the line never heard
 * of is said as the built-in ones are.
 */

/**
 * A count this page knows before the server's bands do (what it pressed into the queue): said in place of the quiet band
 * of the same id, `null` when there is nothing to count. A band that failed or needs the person keeps its own words.
 */
export const OwnCount = Schema.Struct({ id: Schema.String, title: Schema.String, text: Schema.NullOr(Schema.String) })
type OwnCount = typeof OwnCount.Type

const withOwn = (views: ReadonlyArray<ThreadBandView>, own: OwnCount | undefined): ReadonlyArray<ThreadBandView> => {
  if (own === undefined) return views
  const at = views.findIndex(view => view.id === own.id)
  if (at >= 0 && views[at]?.state !== 'quiet') return views
  const said = own.text === null ? [] : [{ id: own.id, title: own.title, state: 'quiet' as const, text: own.text }]
  return at < 0 ? [...views, ...said] : [...views.slice(0, at), ...said, ...views.slice(at + 1)]
}

const ThreadLineProps = Schema.Struct({
  threadId: Schema.NonEmptyString,
  /** Changes with what this page itself knows moved (a message queued, a tool that ended, the turn): the bands are read again. */
  version: Schema.String,
  /** The bands are shown. */
  open: Schema.Boolean,
  /** The button's id, where the focus returns, and the id of the bands it shows. */
  id: Schema.String,
  controls: Schema.String,
  /** The tab that draws it: a question docked on its message box is read from that tab's channel. */
  panel: Schema.optionalKey(Schema.String),
  /** The run's own question or request sits on the message box, right under this line. */
  asks: Schema.optionalKey(Schema.Boolean),
  own: Schema.optionalKey(OwnCount),
  /** The turn at work: how long it runs, and the command or thought it is in (`''` for none). Absent at rest. */
  working: Schema.optionalKey(Schema.Struct({ clock: Schema.String, tool: Schema.String, thought: Schema.String })),
  /** Facts a card in the thread's foot already shows: the line leaves them out (`thread-line.ts`). */
  omit: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Band ids that stand as buttons in the jump row while live (`threads.edgeBands`): the line leaves them out too. */
  edgeBands: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** One read of the bands: the thread, and what asked for it (the props' version, the watch's and the clock's round). */
const Asked = Schema.Tuple([Schema.String, Schema.String, Schema.Number])
type Asked = typeof Asked.Type

const ThreadLineModel = Schema.Struct({
  /** What the bands said, and the thread they said it for: a thread left draws its own kept answer, never these. */
  views: Schema.Array(ThreadBandView),
  viewsOf: Schema.String,
  /** What the context cards that need the person said, and the thread: read apart from the bands, so neither waits for the other. */
  cards: Schema.Array(ThreadBandView),
  cardsOf: Schema.String,
  /** The bands' read in flight. It runs to its end whatever changes meanwhile; then one more reads those changes. */
  reading: Schema.NullOr(Asked),
  /** The cards' read in flight, under the same rule. */
  cardsReading: Schema.NullOr(Asked),
  /** Reads of the bands asked by a watch or by the clock, beside the version's own. */
  round: Schema.Number,
  /** Reads of the cards asked by the clock or a turn's end; a band's change does not read the cards again. */
  cardsRound: Schema.Number,
  /** A question is docked on this tab's message box. */
  docked: Schema.Boolean,
})

export const ThreadLineMessage = UiSchema.TaggedEnum({
  Began: { asked: Asked },
  Read: { threadId: Schema.String, views: Schema.Array(ThreadBandView) },
  /** The read in flight ended; an answer the page keeps is drawn by `Drawn`. */
  Ended: { threadId: Schema.String },
  /** The page's last answer changed, or an answer just pressed is drawn over it. */
  Drawn: { threadId: Schema.String, views: Schema.Array(ThreadBandView) },
  /** The cards: the same three, for the cards part of the read. */
  CardsBegan: { asked: Asked },
  CardsRead: { threadId: Schema.String, views: Schema.Array(ThreadBandView) },
  CardsEnded: { threadId: Schema.String },
  CardsDrawn: { threadId: Schema.String, views: Schema.Array(ThreadBandView) },
  /** The clock or a turn's end: the bands and the cards are read again. */
  Refresh: {},
  /** A band's watch reported a change: the bands are read again, the cards keep their own clock. */
  BandsChanged: {},
  Docked: { docked: Schema.Boolean },
  Pressed: {},
  Left: {},
  Emptied: {},
})

export const ThreadLineEvents = UiSchema.TaggedEnum({
  /** The line was pressed: the bands show, or fold again. */
  Pressed: {},
  /** Escape on the line: the bands fold. */
  Left: {},
  /** The bands show and have had nothing to say for a second. */
  Emptied: {},
})

const styles = {
  line: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    height: '32px',
    margin: 0,
    paddingBlock: 0,
    paddingInline: 1,
    // The stack's card, as the queue's, filled so the messages scrolling behind it do not show through.
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg-muted',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    phone: { height: 'tap' },
    // Focus panel keeps the messages and the composer (RM-7): what failed or needs the person is on the composer's edge
    // (`thread-edge.ts`), which reads the facts this line goes on reading.
    '[data-wb-focus] &': { display: 'none' },
  }),
  /** Two facts, one on a phone or in a pane as narrow: each width draws its own pick, so "2 more" is right in both. */
  wide: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    flex: '0 1 auto',
    minWidth: 0,
    paneNarrow: { display: 'none' },
    phone: { display: 'none' },
  }),
  narrow: css.class({
    display: 'none',
    alignItems: 'center',
    gap: 1,
    flex: '0 1 auto',
    minWidth: 0,
    paneNarrow: { display: 'flex' },
    phone: { display: 'flex' },
  }),
  fact: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    // What waits on the person leads the line in its own colour (owner 2026-12-24).
    '&[data-state="failed"]': { color: 'danger-ink', fontWeight: 'semibold' },
    '&[data-state="needs"]': { color: 'warning-ink', fontWeight: 'semibold' },
  }),
  working: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, flex: '0 1 auto', minWidth: 0 }),
  workingWord: css.class({ flex: 'none', color: 'fg', fontWeight: 'semibold' }),
  clock: css.class({ flex: 'none', fontVariantNumeric: 'tabular-nums' }),
  thought: css.class({ minWidth: 0, color: 'fg-subtle', fontStyle: 'italic' }),
  mark: css.class({
    flex: 'none',
    width: '7px',
    height: '7px',
    borderRadius: 'round',
    backgroundColor: 'accent',
    // The shape says it too, for a reader who does not tell red from amber.
    '&[data-state="failed"]': { borderRadius: 'px', backgroundColor: 'danger' },
    '&[data-state="needs"]': { borderRadius: 'px', backgroundColor: 'warning', transform: 'rotate(45deg)' },
  }),
  more: css.class({ flex: 'none', color: 'fg-subtle' }),
  // Only the last count (the queue when present) sets the width the facts must leave free.
  counts: css.class({
    display: 'flex',
    flexDirection: 'row-reverse',
    flex: '1 0 auto',
    height: '20px',
    color: 'fg',
    overflow: 'hidden',
    fontVariantNumeric: 'tabular-nums',
  }),
  // Grow into the space left over. A zero-width first item gives even the first optional count a row to
  // wrap off when it cannot fit. Otherwise flex puts it on the first row and clips its leading digits.
  earlier: css.class({
    display: 'flex',
    flexDirection: 'row-reverse',
    flexWrap: 'wrap',
    contain: 'inline-size',
    flex: '1 1 0',
    minWidth: 0,
    '&::before': { content: '""', height: '20px', width: 0 },
  }),
  count: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    height: '20px',
    flex: 'none',
    whiteSpace: 'nowrap',
    '&[data-separator]::after': { content: '"·"', marginInline: 0.75, color: 'fg-subtle' },
  }),
  // Beside a turn at work a narrow line has room for one count: the queue.
  countWide: css.class({ paneNarrow: { display: 'none' }, phone: { display: 'none' } }),
  chevron: css.class({ flex: 'none', color: 'fg-subtle', '[aria-expanded="true"] > &': { transform: 'rotate(90deg)' } }),
}

/** The page's delay before a read that follows a change: several things move at once when a turn ends, and one read answers them. */
const settleFirst = (threadId: string, version: string, round: number) => (lineViews.read(threadId) || version !== '' || round > 0 ? '250 millis' : 0)

/**
 * One read of the bands. A read that fails, or a server without it, changes nothing: the line is never an error. The
 * bands are asked on their own (`part`), so the cards' read is never in its way.
 */
const readBands = (asked: Asked) => {
  const [threadId, version, round] = asked
  return Stream.concat(
    Stream.make(ThreadLineMessage.Began({ asked })),
    Stream.fromEffect(
      Effect.sleep(settleFirst(threadId, version, round)).pipe(
        Effect.andThen(
          KernelClient.use(client =>
            Effect.map(client.invoke(uiThreadBands, { threadId, part: 'bands' }), views =>
              client.watch === undefined ? ThreadLineMessage.Read({ threadId, views }) : ThreadLineMessage.Ended({ threadId }),
            ),
          ),
        ),
        Effect.timeout('15 seconds'),
        Effect.orElseSucceed(() => ThreadLineMessage.Ended({ threadId })),
      ),
    ),
  )
}

/** One read of the context cards that need the person; a card that has not answered by the cut-off is a quiet fact, see `ThreadBands`. */
const readCards = (asked: Asked) => {
  const [threadId, version, round] = asked
  return Stream.concat(
    Stream.make(ThreadLineMessage.CardsBegan({ asked })),
    Stream.fromEffect(
      Effect.sleep(settleFirst(threadId, version, round)).pipe(
        Effect.andThen(
          KernelClient.use(client =>
            Effect.map(client.invoke(uiThreadBands, { threadId, part: 'cards' }), views =>
              client.watch === undefined ? ThreadLineMessage.CardsRead({ threadId, views }) : ThreadLineMessage.CardsEnded({ threadId }),
            ),
          ),
        ),
        Effect.timeout('15 seconds'),
        Effect.orElseSucceed(() => ThreadLineMessage.CardsEnded({ threadId })),
      ),
    ),
  )
}

const bandsJson = Codecs.json(uiThreadBands.output)

/** The answers of one part as every view of the page draws them: the last answer, with each answer just pressed on top. */
const drawnPart = (threadId: string, part: 'bands' | 'cards') =>
  Stream.unwrap(
    KernelClient.use(client =>
      Effect.succeed(client.watch?.(uiThreadBands.id, Schema.encodeSync(Codecs.json(uiThreadBands.input))({ threadId, part })) ?? Stream.empty),
    ),
  ).pipe(
    Stream.flatMap(answer => (answer === undefined ? Stream.empty : Stream.fromIterable(Option.toArray(Schema.decodeUnknownOption(bandsJson)(answer))))),
    Stream.map(views => (part === 'bands' ? ThreadLineMessage.Drawn({ threadId, views }) : ThreadLineMessage.CardsDrawn({ threadId, views }))),
  )

/** The changes the bands watch, once they pause for half a second, and at least every two while they keep coming. */
const watched = (threadId: string) =>
  changeEvents({ watch: [watchOf(uiThreadBandsChanges, { input: { threadId } })], reloads: true }).pipe(
    settled({ quiet: '500 millis', atMost: '2 seconds' }),
    Stream.map(() => ThreadLineMessage.BandsChanged()),
  )

/** What changed elsewhere and no band watches (a trigger another page armed). */
const every30s = PageVisibility.rereads('30 seconds').pipe(Stream.map(() => ThreadLineMessage.Refresh()))

/**
 * A card still reading keeps the answer it gave before, when it had one: the quiet fact only stands for a card with none.
 */
const keepEarlier = (threadId: string, now: ReadonlyArray<ThreadBandView>): ReadonlyArray<ThreadBandView> => {
  // The thread's cards answered before: a card missing from that answer had no need then, so a busy moment keeps it so.
  const earlier = lineCards.read(threadId) ? lineCards.of(threadId).current() : undefined
  return now.flatMap(view => {
    if (earlier === undefined || !ThreadBands.isStillReading(view)) return [view]
    const before = earlier.find(each => each.id === view.id)
    if (before === undefined) return []
    return [ThreadBands.isStillReading(before) ? view : before]
  })
}

/**
 * An answer just pressed takes its band away, and a refused one brings it back: only what stays empty is told. Told again
 * while it lasts, since a list the line says nothing of (subagents that all finished) can keep the bands open for longer.
 */
const emptied = () =>
  Stream.tick('1 second').pipe(
    Stream.drop(1),
    Stream.map(() => ThreadLineMessage.Emptied()),
  )

/** Whether a question is docked on this tab's message box; two tabs of a thread each ask their own. */
const dockedIn = (panel: string) =>
  composerAnswers.of(panel).changes.pipe(
    Stream.map(answer => answer.docked !== ''),
    Stream.changes,
    Stream.map(docked => ThreadLineMessage.Docked({ docked })),
  )

export const ThreadLine = Html.component({
  name: 'ThreadLine',
  props: ThreadLineProps,
  model: ThreadLineModel,
  message: ThreadLineMessage,
  events: ThreadLineEvents,
}).make({
  init: $ =>
    $.set({
      views: lineViews.of($.props.threadId).current(),
      viewsOf: $.props.threadId,
      cards: lineCards.of($.props.threadId).current(),
      cardsOf: $.props.threadId,
      reading: null,
      cardsReading: null,
      round: 0,
      cardsRound: 0,
      docked: composerAnswers.of($.props.panel ?? '').current().docked !== '',
    }),
  subscriptions: $ => [
    // A newer change never cuts a read short: on a busy server each change came before the last read's answer, and the
    // line went on saying what was true minutes ago.
    Subscription.make('read', $.model.reading?.[0] === $.props.threadId ? $.model.reading : [$.props.threadId, $.props.version, $.model.round], readBands),
    Subscription.make(
      'readCards',
      $.model.cardsReading?.[0] === $.props.threadId ? $.model.cardsReading : [$.props.threadId, $.props.version, $.model.cardsRound],
      readCards,
    ),
    Subscription.make('drawn', $.props.threadId, threadId => drawnPart(threadId, 'bands')),
    Subscription.make('drawnCards', $.props.threadId, threadId => drawnPart(threadId, 'cards')),
    Subscription.make('watched', $.props.threadId, watched),
    Subscription.make('every', every30s),
    Subscription.make('docked', $.props.panel ?? '', dockedIn),
    ...($.props.open &&
    withOwn($.model.views, $.props.own).length === 0 &&
    !$.model.cards.some(card => !ThreadBands.isStillReading(card)) &&
    $.props.working === undefined
      ? [Subscription.make('emptied', $.props.threadId, emptied)]
      : []),
  ],
  update: {
    Began: ($, { asked }) => $.evolve({ reading: asked }),
    Read: ($, { threadId, views }) => {
      lineViews.of(threadId).publish(views)
      return threadId === $.props.threadId ? $.evolve({ views, viewsOf: threadId, reading: null }) : $
    },
    Ended: ($, { threadId }) => (threadId === $.props.threadId ? $.evolve({ reading: null }) : $),
    Drawn: ($, { threadId, views }) => {
      lineViews.of(threadId).publish(views)
      return threadId === $.props.threadId ? $.evolve({ views, viewsOf: threadId }) : $
    },
    CardsBegan: ($, { asked }) => $.evolve({ cardsReading: asked }),
    CardsRead: ($, { threadId, views }) => {
      const kept = keepEarlier(threadId, views)
      lineCards.of(threadId).publish(kept)
      return threadId === $.props.threadId ? $.evolve({ cards: kept, cardsOf: threadId, cardsReading: null }) : $
    },
    CardsEnded: ($, { threadId }) => (threadId === $.props.threadId ? $.evolve({ cardsReading: null }) : $),
    CardsDrawn: ($, { threadId, views }) => {
      const kept = keepEarlier(threadId, views)
      lineCards.of(threadId).publish(kept)
      return threadId === $.props.threadId ? $.evolve({ cards: kept, cardsOf: threadId }) : $
    },
    Docked: ($, { docked }) => $.evolve({ docked }),
    Refresh: $ => $.evolve({ round: $.model.round + 1, cardsRound: $.model.cardsRound + 1 }),
    BandsChanged: $ => $.evolve({ round: $.model.round + 1 }),
    Pressed: $ => $.emit(ThreadLineEvents.Pressed()),
    Left: $ => $.emit(ThreadLineEvents.Left()),
    Emptied: $ => $.emit(ThreadLineEvents.Emptied()),
  },
  view: (h, model) => {
    const { open, id, controls } = h.props
    // A thread's parts are its own: a thread left draws the answer it kept, never the one before it.
    const bandsNow = model.viewsOf === h.props.threadId ? model.views : lineViews.of(h.props.threadId).current()
    const cardsNow = model.cardsOf === h.props.threadId ? model.cards : lineCards.of(h.props.threadId).current()
    // A question sits right under this line (owner 2026-12-24): what runs steps aside, what needs the person and the counts stay.
    const asks = (h.props.asks === true || model.docked) && !open
    const working = asks ? undefined : h.props.working
    const known = withOwn(bandsNow, h.props.own)
    const omitted = (list: ReadonlyArray<ThreadBandView>) => (h.props.omit === undefined ? list : list.filter(view => !h.props.omit?.includes(view.id)))
    const spoken = asks ? omitted(known).filter(view => view.state !== 'live') : omitted(known)
    // Open, a band whose own row carries its number says it there.
    const views = open ? spoken.filter(view => view.foldedOnly !== true) : spoken
    // One list, so a need from a card leads the line in its own colour like a band's need does. A card still reading is the first
    // count: the counts are drawn from the end of the list, so it is the first to wrap out of a narrow line and the queue stays (RM-3).
    const cards = omitted(cardsNow)
    const reading = cards.filter(view => ThreadBands.isStillReading(view))
    const saying = cards.filter(view => !ThreadBands.isStillReading(view))
    const every = [...reading, ...views, ...saying]
    // A band that stands as its own button in the jump row says nothing here while it stands there.
    const configured = h.props.edgeBands ?? []
    const standing = spoken.filter(view => view.state === 'live' && view.edge !== undefined && configured.includes(view.id)).map(view => view.id)
    // Nothing to say, no line, its bands open or not: they fold once no row is left either (`Emptied`), and opened from the message box's
    // Status button they say that nothing runs, and that button folds them.
    // A card still reading says nothing of its own: it shows only beside a line drawn for another reason, so it never opens one.
    const silent = (left: ReadonlyArray<ThreadBandView>) => working === undefined && left.every(view => standing.includes(view.id))
    if (silent([...spoken, ...saying])) return h.span.attr('hidden', '')
    const urgent = every.filter(view => view.state === 'failed' || view.state === 'needs')
    /** The turn at work: one fact among the others, after what needs the person. A narrow line drops its thought. */
    const turn = (alone: boolean, narrow: boolean) =>
      working === undefined
        ? []
        : [
            h.span
              .key('working')
              .class(styles.working)
              .attr('data-part', 'line-working')
              .children(
                h.span.class(styles.mark).attr('data-state', 'live').attr('aria-hidden', 'true'),
                h.span.class(styles.workingWord).children(h.span.class(textShimmer).attr('data-shimmer', '').children('Working')),
                working.clock !== '' &&
                  h.span
                    .class(styles.clock)
                    .attr('data-part', 'working-clock')
                    .children(...(alone ? [h.span.attr('data-part', 'working-for').children('for '), working.clock] : [working.clock])),
                working.tool !== '' && (alone || !narrow) && h.span.class(truncate).attr('data-part', 'working-tool').children(working.tool),
                working.thought !== '' && !narrow && h.span.class(classes(styles.thought, truncate)).children(working.thought),
              ),
          ]
    const facts = (room: number, place: string) => {
      const narrow = room === 1
      // One need and the turn at work fill a narrow line: what else runs is in the bands, a press away.
      const line = ThreadBands.pick(narrow && working !== undefined ? urgent : every, room, standing)
      const drawn = line.facts.map(fact =>
        h.span
          .key(fact.id)
          .class(styles.fact)
          .attr('data-band', fact.id)
          .attr('data-state', fact.state)
          .children(h.span.class(styles.mark).attr('data-state', fact.state).attr('aria-hidden', 'true'), h.span.class(truncate).children(fact.text)),
      )
      // `pick` puts what failed or needs the person first; the turn at work comes right after it.
      const leading = Math.min(urgent.length, drawn.length)
      return h.span
        .key(`facts:${String(room)}`)
        .class(place)
        .attr('data-facts', String(room))
        .children(
          ...drawn.slice(0, leading),
          ...turn(leading === 0, narrow),
          ...drawn.slice(leading),
          line.more !== null && h.span.key('more').class(styles.more).attr('data-part', 'line-more').children(line.more),
        )
    }
    const all = ThreadBands.pick(every, every.length, standing)
    // A card title can be arbitrarily long. Even when there are no other counts it must yield to the leading fact.
    const counts = all.counts.toReversed()
    const reserved = counts[0] !== undefined && !ThreadBands.isStillReading(counts[0]) ? 1 : 0
    const items = counts.map((view, index) =>
      h.span
        .key(view.id)
        .class(classes(styles.count, working !== undefined && index > 0 && styles.countWide))
        .attr('data-band', view.id)
        .attr('data-separator', index > 0 ? '' : undefined)
        .children(view.text),
    )
    const said = (views: ReadonlyArray<ThreadBandView>) => views.map(view => view.text)
    const turnWords = working === undefined ? [] : [working.clock === '' ? 'Working' : `Working for ${working.clock}`]
    const words = [...said(urgent), ...turnWords, ...said(all.facts.filter(view => view.state === 'live')), ...said(all.counts)]
    return (
      h.button
        .attr('type', 'button')
        .attr('id', id)
        .class(styles.line)
        .attr('data-part', 'thread-line')
        .attr('aria-expanded', open ? 'true' : 'false')
        .attr('aria-controls', controls)
        // The whole of it, whatever the width leaves out.
        .attr('aria-label', ['Status', ...words].join(', '))
        .on('click', ThreadLineMessage.Pressed())
        .on('keydown', ({ key }) => (key === 'Escape' && open ? ThreadLineMessage.Left() : undefined))
        .children(
          !asks && h.span.key('chevron').class(classes(iconMasks.chevron, styles.chevron)).attr('aria-hidden', 'true'),
          // Every word it had stands in the open bands: it is still what folds them.
          silent([...views, ...saying]) && h.span.key('fold').attr('data-part', 'line-fold').children('Hide status'),
          facts(2, styles.wide),
          facts(1, styles.narrow),
          h.span
            .key('counts')
            .class(styles.counts)
            .attr('data-part', 'line-counts')
            .children(
              ...items.slice(0, reserved),
              h.span
                .key('earlier')
                .class(styles.earlier)
                .children(...items.slice(reserved)),
            ),
        )
    )
  },
})
