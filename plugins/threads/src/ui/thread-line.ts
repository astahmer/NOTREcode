import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { ThreadBands, ThreadBandView, uiThreadBands, uiThreadBandsChanges } from '@notrecode/runtime-contracts/thread-bands'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Schema, Stream } from 'effect'

/**
 * What the bands above the composer say while they are folded, in one line at the end of the messages (owner 2026-12-22,
 * plans/work/web-thread-ux.md RM-2, RM-3): at the left what failed, needs the person or runs, at the right the counts of
 * what is quiet ("1 goal paused · 2 automations · 3 queued"). A press shows the bands again. Every word comes from the
 * bands' own data (`ThreadBand`), so a plugin the line never heard of is said as the built-in ones are.
 */

const ThreadLineProps = Schema.Struct({
  threadId: Schema.NonEmptyString,
  /** Changes with what this page itself knows moved (a message queued, a tool that ended, the turn): the bands are read again. */
  version: Schema.String,
  /** The bands are shown. */
  open: Schema.Boolean,
  /** The button's id, where the focus returns, and the id of the bands it shows. */
  id: Schema.String,
  controls: Schema.String,
})

const ThreadLineModel = Schema.Struct({
  views: Schema.Array(ThreadBandView),
  /** Reads asked by a watch or by the clock, beside the version's own. */
  round: Schema.Number,
})

export const ThreadLineMessage = UiSchema.TaggedEnum({
  Read: { threadId: Schema.String, views: Schema.Array(ThreadBandView) },
  Refresh: {},
  Pressed: {},
  Left: {},
})

export const ThreadLineEvents = UiSchema.TaggedEnum({
  /** The line was pressed: the bands show, or fold again. */
  Pressed: {},
  /** Escape on the line: the bands fold. */
  Left: {},
})

const styles = {
  line: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minWidth: 0,
    height: '32px',
    margin: 0,
    paddingBlock: 0,
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'xs',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    phone: { height: '44px' },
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
  fact: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, minWidth: 0 }),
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
  // One line high, filled from its end: a count with no room wraps under it, out of sight. The queue comes first in the
  // DOM, so the goal is the first to go and the queue stays (RM-3).
  counts: css.class({
    display: 'flex',
    flexDirection: 'row-reverse',
    flexWrap: 'wrap',
    flex: '1 1 0',
    minWidth: '5rem',
    height: '20px',
    lineHeight: 1.667,
    overflow: 'hidden',
    fontVariantNumeric: 'tabular-nums',
  }),
  count: css.class({ flex: 'none', whiteSpace: 'nowrap', '&:not(:first-child)::after': { content: '"·"', marginInline: 0.75, color: 'fg-subtle' } }),
  chevron: css.class({ flex: 'none', color: 'fg-subtle', transform: 'rotate(-90deg)', '[aria-expanded="true"] > &': { transform: 'rotate(90deg)' } }),
}

/**
 * The last answer of each thread this page showed: a thread opened again draws its line on the first frame, and a
 * reconnect keeps it while the next read runs.
 */
const remembered = new Map<string, ReadonlyArray<ThreadBandView>>()
const rememberedMax = 50

const remember = (threadId: string, views: ReadonlyArray<ThreadBandView>) => {
  remembered.delete(threadId)
  remembered.set(threadId, views)
  const oldest = remembered.keys().next()
  if (remembered.size > rememberedMax && oldest.done !== true) remembered.delete(oldest.value)
}

/** One read of the bands. A read that fails, or a server without it, changes nothing: the line is never an error. */
const read = ([threadId, version, round]: readonly [string, string, number]) =>
  Stream.fromEffect(
    // Several things move at once when a turn ends (the run, the queue, the last tool): one read answers them all.
    Effect.sleep(remembered.has(threadId) || version !== '' || round > 0 ? '250 millis' : 0).pipe(
      Effect.andThen(KernelClient.use(client => client.invoke(uiThreadBands, { threadId }))),
      Effect.timeout('15 seconds'),
      Effect.map(views => ThreadLineMessage.Read({ threadId, views })),
    ),
  ).pipe(Stream.catch(() => Stream.empty))

/** A change a band watches, at most every half second. */
const watched = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(uiThreadBandsChanges, { threadId })))).pipe(
    Stream.debounce('500 millis'),
    Stream.map(() => ThreadLineMessage.Refresh()),
    Stream.catch(() => Stream.empty),
  )

/** What changed elsewhere and no band watches (an automation another page armed). */
const every30s = Stream.tick('30 seconds').pipe(
  Stream.drop(1),
  Stream.map(() => ThreadLineMessage.Refresh()),
)

export const ThreadLine = Html.component({
  name: 'ThreadLine',
  props: ThreadLineProps,
  model: ThreadLineModel,
  message: ThreadLineMessage,
  events: ThreadLineEvents,
}).make({
  init: $ => $.set({ views: remembered.get($.props.threadId) ?? [], round: 0 }),
  subscriptions: $ => [
    Subscription.make('read', [$.props.threadId, $.props.version, $.model.round] as const, read),
    Subscription.make('watched', $.props.threadId, watched),
    Subscription.make('every', every30s),
  ],
  update: {
    Read: ($, { threadId, views }) => {
      remember(threadId, views)
      return threadId === $.props.threadId ? $.evolve({ views }) : $.evolve({})
    },
    Refresh: $ => $.evolve({ round: $.model.round + 1 }),
    Pressed: $ => $.emit(ThreadLineEvents.Pressed()),
    Left: $ => $.emit(ThreadLineEvents.Left()),
  },
  view: (h, model) => {
    const { threadId: _thread, version: _version, open, id, controls } = h.props
    // Nothing to say, no line; it stays while its bands are open, so the way to fold them does not vanish.
    if (model.views.length === 0 && !open) return h.span.attr('hidden', '')
    const facts = (room: number, place: string) => {
      const line = ThreadBands.pick(model.views, room)
      return h.span
        .key(`facts:${String(room)}`)
        .class(place)
        .attr('data-facts', String(room))
        .children(
          ...line.facts.map(fact =>
            h.span
              .key(fact.id)
              .class(styles.fact)
              .attr('data-band', fact.id)
              .children(h.span.class(styles.mark).attr('data-state', fact.state).attr('aria-hidden', 'true'), h.span.class(truncate).children(fact.text)),
          ),
          line.more !== null && h.span.key('more').class(styles.more).attr('data-part', 'line-more').children(line.more),
        )
    }
    const all = ThreadBands.pick(model.views, model.views.length)
    const words = [...all.facts, ...all.counts].map(view => view.text)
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
          facts(2, styles.wide),
          facts(1, styles.narrow),
          h.span
            .key('counts')
            .class(styles.counts)
            .attr('data-part', 'line-counts')
            .children(...all.counts.toReversed().map(view => h.span.key(view.id).class(styles.count).attr('data-band', view.id).children(view.text))),
          h.span.key('chevron').class(classes(iconMasks.chevron, styles.chevron)).attr('aria-hidden', 'true'),
        )
    )
  },
})
