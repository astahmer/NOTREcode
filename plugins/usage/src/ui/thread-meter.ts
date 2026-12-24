import { threadChanged } from '@notrecode/threads/latest-messages'
import { Command, Component, Subscription, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Combobox, Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { ScrollToTurn } from '@notrecode/web-plugin/scroll-to-turn'
import { TurnRef, turnList, turnName } from '@notrecode/web-plugin/turn-list'
import { Effect, Schema, Stream } from 'effect'
import { ThreadTiming, ThreadUsage, usageThread, usageThreadTiming } from '../usage-contracts.ts'

/**
 * dshfiles' composer statistics (`@dshfiles/chat` `StatsPills`, MIT), on the meter line under the composer card
 * (`thread.composer.meter`): "298 turns · 5327 steps" opens Thread statistics (LLM time, tool time, time to first token,
 * tokens per second, and a jump list of the thread's turns) and "3005M tok · Cache hit 97% · ≈$1,177" opens Token usage
 * (the four buckets and the cost). Each figure is an operation's answer (`usage.thread`, and `usage.threadTiming` read
 * when its popover opens); a figure no operation measured is left out, never drawn as a zero. The jump list lists the
 * turns the thread panel's rail counts (`turnList`), the way Slack's and Linear's jump-to and VS Code's go-to-symbol
 * list what their own navigation already knows.
 */

export type MeterPopover = 'stats' | 'tokens'

export const ThreadMeterMessage = UiSchema.TaggedEnum({
  /**
   * The thread (the region's input) and its totals: `null` for a read this page
   * may not make, or a server without the usage plugin, and the line draws nothing.
   */
  Loaded: { thread: Schema.String, usage: Schema.NullOr(ThreadUsage) },
  TimingLoaded: { timing: ThreadTiming },
  TimingFailed: {},
  Opened: { popover: Schema.Literals(['stats', 'tokens']) },
  Closed: { popover: Schema.Literals(['stats', 'tokens']) },
  /** A new answer in the thread: the totals moved. */
  Refreshed: {},
  /** The thread's turns, as its rail counts them (`turnList`): the jump list's rows, read when Thread statistics opens. */
  TurnsRead: { turns: Schema.Array(TurnRef) },
  /** The jump list's field was typed in: its rows filter on these words. */
  JumpTyped: { value: Schema.String },
  /** A turn picked in the jump list: the thread scrolls to its message, and the popover closes. */
  JumpPicked: { elementId: Schema.String },
  /** The thread scrolled to that turn (`ScrollToTurn`). */
  Jumped: {},
})
export type ThreadMeterMessage = typeof ThreadMeterMessage.Type

/** `usage.thread`: at mount and after each answer. */
export class LoadUsage extends Command.Service<LoadUsage>()('thread-meter/LoadUsage', { args: {}, success: ThreadMeterMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      const thread = params.threadId ?? ''
      return () =>
        thread === ''
          ? Effect.succeed(ThreadMeterMessage.Loaded({ thread, usage: null }))
          : client.invoke(usageThread, { threadId: thread }).pipe(
              Effect.match({
                onSuccess: usage => ThreadMeterMessage.Loaded({ thread, usage }),
                onFailure: () => ThreadMeterMessage.Loaded({ thread, usage: null }),
              }),
            )
    }),
  )
}

/** `usage.threadTiming`: it walks every turn's journal, so only when Thread statistics opens. */
export class LoadTiming extends Command.Service<LoadTiming>()('thread-meter/LoadTiming', { args: {}, success: ThreadMeterMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        client
          .invoke(usageThreadTiming, { threadId })
          .pipe(Effect.match({ onSuccess: timing => ThreadMeterMessage.TimingLoaded({ timing }), onFailure: () => ThreadMeterMessage.TimingFailed() }))
    }),
  )
}

/**
 * The turns the thread panel's rail counts, read when Thread statistics opens: the rail publishes its own list on every
 * draw (`turnList`), so the jump list never counts the messages a second time.
 */
export class LoadTurns extends Command.Service<LoadTurns>()('thread-meter/LoadTurns', { args: {}, success: ThreadMeterMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const thread = (yield* IslandParams).threadId ?? ''

      return () => Effect.succeed(ThreadMeterMessage.TurnsRead({ turns: turnList.of(thread) }))
    }),
  )
}

const grouping = new Intl.NumberFormat('en-US')

const exact = (count: number) => `${grouping.format(count)} tok`

const plural = (count: number, one: string) => `${count} ${count === 1 ? one : `${one}s`}`

/** A speed below 10 keeps its decimal, so a slow answer never reads 0 tok/s. */
const tokenSpeed = (speed: number) => `${speed < 10 ? speed : Math.round(speed)} tok/s`

/** One part of a pill's reading; `phone: false` is a part a 390 px line leaves to the popover (dshfiles' compact mode). */
interface Segment {
  readonly text: string
  readonly phone: boolean
}

/** What each pill reads, plain: its label, its accessible name and the tooltip shown while an ellipsis cuts it. */
export const MeterReadings = {
  stats: (usage: ThreadUsage): ReadonlyArray<Segment> => [
    ...(usage.turns === null
      ? [{ text: plural(usage.steps, 'step'), phone: true }]
      : [
          { text: plural(usage.turns, 'turn'), phone: true },
          { text: plural(usage.steps, 'step'), phone: false },
        ]),
    // The last turn's speed (dshfiles shows its session's while an answer streams); not measured, it is left out.
    ...(usage.tokensPerSecond === null ? [] : [{ text: tokenSpeed(usage.tokensPerSecond), phone: true }]),
  ],
  tokens: (usage: ThreadUsage): ReadonlyArray<Segment> => [
    { text: TextKit.tokens(usage.tokens), phone: true },
    // A zero cache hit says nothing worth a place on the line (dshfiles b:gyk7); the popover still lists it.
    ...(usage.cacheHit === null || usage.cacheHit === 0 ? [] : [{ text: `Cache hit ${usage.cacheHit.toFixed(2)}%`, phone: false }]),
    ...(usage.costMicros === 0 ? [] : [{ text: TextKit.dollars({ micros: usage.costMicros, cents: false }), phone: true }]),
  ],
  text: (segments: ReadonlyArray<Segment>) => segments.map(segment => segment.text).join(' · '),
  /** Thread statistics' rows, each only when something measured it (dshfiles drops a row at zero). */
  timing: (timing: ThreadTiming): ReadonlyArray<readonly [string, string]> => [
    ...(timing.llmMs === null || timing.llmMs === 0 ? [] : [['LLM time', TextKit.duration({ millis: timing.llmMs })] as const]),
    ...(timing.toolMs === null || timing.toolMs === 0 ? [] : [['Tool time', TextKit.duration({ millis: timing.toolMs })] as const]),
    ...(timing.activeMs === null || timing.activeMs === 0 ? [] : [['Active time', TextKit.duration({ millis: timing.activeMs })] as const]),
    ...(timing.turnMs === null || timing.turnMs <= (timing.activeMs ?? 0)
      ? []
      : [['Waiting time', TextKit.duration({ millis: timing.turnMs - (timing.activeMs ?? 0) })] as const]),
    ...(timing.ttftMs === null ? [] : [['Avg time to first token (TTFT)', TextKit.duration({ millis: timing.ttftMs })] as const]),
    ...(timing.tokensPerSecond === null ? [] : [['Tokens per second (TPS)', tokenSpeed(timing.tokensPerSecond)] as const]),
  ],
  /** Token usage's rows: cache hit, then the buckets; a cache that was never written drops its row. */
  usage: (usage: ThreadUsage): ReadonlyArray<readonly [string, string]> => [
    ...(usage.cacheHit === null ? [] : [['Cache hit', `${usage.cacheHit.toFixed(2)}%`] as const]),
    ['Uncached input', exact(usage.uncachedInputTokens)],
    ['Cached input', exact(usage.cachedInputTokens)],
    ...(usage.cacheWriteTokens === 0 ? [] : [['Cache write', exact(usage.cacheWriteTokens)] as const]),
    ['Output', exact(usage.outputTokens)],
    ...(usage.costMicros === 0 ? [] : [['Cost', TextKit.dollars({ micros: usage.costMicros, cents: true })] as const]),
  ],
}

const styles = {
  line: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 0.5, minWidth: 0, marginLeft: 'auto' }),
  anchor: css.class({ display: 'inline-flex', minWidth: 0 }),
  // dshfiles' quiet pill: 20 px, a hover fill only; a phone's finger gets 44 px from the hit area around it.
  pill: css.class({
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    boxSizing: 'border-box',
    maxWidth: '100%',
    minWidth: 0,
    height: '20px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    fontFamily: 'sans',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg-muted' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-hover', color: 'fg-muted' },
    touch: { '&::after': { content: '""', position: 'absolute', insetInline: 0, insetBlock: '-12px' } },
  }),
  icon: css.class({ width: '14px', height: '14px' }),
  segment: css.class({ display: 'inline' }),
  // A part the phone's line leaves to the popover; a reading never starts with its separator there (the first part stays).
  wideSegment: css.class({ phone: { display: 'none' } }),
  floating: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  // dshfiles' stat dialog: sized to its widest row, 16 px in, a title over a rule, two columns of quiet figures.
  popover: css.class({
    boxSizing: 'border-box',
    width: 'max-content',
    minWidth: 'min(300px, calc(100vw - 24px))',
    maxWidth: 'min(440px, calc(100vw - 24px))',
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg-muted',
    fontSize: 'xs',
    lineHeight: 'normal',
    outline: 'none',
  }),
  title: css.class({
    display: 'flex',
    justifyContent: 'space-between',
    gap: 2,
    margin: 0,
    paddingBottom: 1,
    marginBottom: 1.25,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg',
    fontWeight: 'medium',
    fontVariantNumeric: 'tabular-nums',
  }),
  titleLabel: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75 }),
  rows: css.class({ display: 'grid', gridTemplateColumns: 'minmax(76px, auto) minmax(0, 1fr)', columnGap: 2, rowGap: 0.75, margin: 0 }),
  term: css.class({ margin: 0, color: 'fg-subtle' }),
  value: css.class({ margin: 0, color: 'fg-muted', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }),
  note: css.class({ margin: 0, color: 'fg-subtle' }),
  // The jump list under the figures (Slack's and Linear's jump-to, VS Code's go-to-symbol): a field over the turns the
  // rail already counts, newest first, a rule above it so the popover reads as two parts. A zero width with a 100 %
  // minimum keeps the popover sized to its figures: a long turn's name wraps to the popover's width instead of widening
  // it to the 440 px cap.
  jump: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    width: 0,
    minWidth: '100%',
    marginTop: 1.5,
    paddingTop: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  jumpBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  jumpField: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '26px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    outline: 'none',
    _focusVisible: { borderColor: 'focus' },
    phone: { height: '44px', fontSize: 'sm' },
    touch: { height: '44px' },
  }),
  // Eight rows at most, then scrolled: a long thread never makes the statistics popover taller than the page.
  jumpList: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', minHeight: 0, maxHeight: '9rem', overflowY: 'auto' }),
  jumpRow: css.class({
    display: 'flex',
    alignItems: 'baseline',
    gap: 1,
    boxSizing: 'border-box',
    minWidth: 0,
    minHeight: '24px',
    paddingInline: 1,
    borderRadius: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  jumpKind: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs' }),
  jumpName: css.class({ flex: 1, minWidth: 0, color: 'fg-muted', fontSize: 'xs' }),
}

const ThreadMeterModel = Schema.Struct({
  thread: Schema.String,
  usage: Schema.NullOr(ThreadUsage),
  /** `null` until Thread statistics opened once; `failed` keeps the reason it could not be read apart from "reading". */
  timing: Schema.NullOr(ThreadTiming),
  timingFailed: Schema.Boolean,
  open: Schema.NullOr(Schema.Literals(['stats', 'tokens'])),
  /** The turns the thread's rail counts, oldest first, read when Thread statistics opens (the jump list). */
  turns: Schema.Array(TurnRef),
  /** The jump list's field's text. */
  jumpQuery: Schema.String,
})
type ThreadMeterModel = typeof ThreadMeterModel.Type

const Def = Html.component({ name: 'ThreadMeter', model: ThreadMeterModel, message: ThreadMeterMessage, events: IslandEvents })
type H = Html.H<ThreadMeterMessage>

const ids = (thread: string, popover: MeterPopover) => ({ trigger: `meter-${popover}-${thread}`, layer: `meter-${popover}-layer-${thread}` })

const pill = (
  h: H,
  model: ThreadMeterModel,
  options: {
    readonly popover: MeterPopover
    readonly segments: ReadonlyArray<Segment>
    readonly icon: string
    readonly title: string
    readonly titleValue: string | null
    readonly body: ReadonlyArray<View.Content<ThreadMeterMessage>>
  },
) => {
  const id = ids(model.thread, options.popover)
  const text = MeterReadings.text(options.segments)
  const placed = {
    open: model.open === options.popover,
    id: id.layer,
    triggerId: id.trigger,
    // Anchored to its own chip, opening upward from the chip's edge (a menu bar's dropdown, Linear's footer counts), and
    // shifted back inside the page near an edge.
    side: 'top',
    align: 'start',
    sideOffset: 6,
    collisionPadding: 12,
    // As the context ring's sheet: never wider than a phone's page for the frame before the popup has its width.
    positionMethod: 'fixed',
  } as const
  return Popover(h, {
    key: `meter-${options.popover}`,
    props: placed,
    onEmit: {
      RequestedOpen: () => ThreadMeterMessage.Opened({ popover: options.popover }),
      RequestedClose: () => ThreadMeterMessage.Closed({ popover: options.popover }),
      Settled: () => undefined,
    },
    view: parts => {
      const portal = parts.portal(h.dialog.class(styles.floating))
      return h.span.class(styles.anchor).children(
        parts.trigger({
          element: h.button
            .attr('type', 'button')
            .attr('id', id.trigger)
            .attr('data-meter', options.popover)
            .attr('aria-haspopup', 'dialog')
            .attr('aria-label', text)
            .attr('data-tip', text)
            .attr('data-tip-when', 'cut')
            .class(styles.pill)
            .children(
              h.span.class(classes(iconMasks[options.icon === 'gauge' ? 'gauge' : 'database'], styles.icon)).attr('aria-hidden', 'true'),
              h.span
                .class(truncate)
                .children(
                  ...options.segments.map((segment, index) =>
                    h.span.class(segment.phone ? styles.segment : styles.wideSegment).children(index === 0 ? segment.text : ` · ${segment.text}`),
                  ),
                ),
            ),
        }),
        ...(portal === undefined
          ? []
          : [
              portal.children(
                parts.positioner(h.div.class(styles.floating)).children(
                  parts
                    .popup(h.div)
                    .attr('data-meter-popover', options.popover)
                    .attr('aria-label', options.title)
                    .class(styles.popover)
                    .children(
                      h.p
                        .class(styles.title)
                        .children(
                          h.span
                            .class(styles.titleLabel)
                            .children(
                              h.span.class(classes(iconMasks[options.icon === 'gauge' ? 'gauge' : 'database'], styles.icon)).attr('aria-hidden', 'true'),
                              options.title,
                            ),
                          options.titleValue !== null && h.span.children(options.titleValue),
                        ),
                      ...options.body,
                    ),
                ),
              ),
            ]),
      )
    },
  })
}

const rows = (h: H, entries: ReadonlyArray<readonly [string, string]>, part: string) =>
  h.dl
    .class(styles.rows)
    .attr('data-meter-rows', part)
    .children(...entries.flatMap(([term, value]) => [h.dt.class(styles.term).children(term), h.dd.class(styles.value).children(value)]))

const timingRows = (h: H, model: ThreadMeterModel): ReadonlyArray<View.Content<ThreadMeterMessage>> => {
  if (model.timingFailed) return [h.p.class(styles.note).attr('role', 'alert').children('The timing could not be read. Open it again to retry.')]
  if (model.timing === null) return [h.p.class(styles.note).attr('aria-busy', 'true').children('Reading the timing…')]
  const entries = MeterReadings.timing(model.timing)
  return entries.length === 0 ? [h.p.class(styles.note).children('No call reported its timing yet.')] : [rows(h, entries, 'stats')]
}

const statsBody = (h: H, model: ThreadMeterModel) => {
  const figures = timingRows(h, model)
  return model.turns.length === 0 ? figures : [...figures, jumpSection(h, model)]
}

/**
 * The jump list: the thread's turns, the last one taken first (Slack's and Linear's jump-to open on the newest), each row
 * the rail's own name for the turn, filtered as it is typed. A pick runs the rail's scroll-to-turn (golden rule 12) and
 * closes the popover.
 */
const jumpSection = (h: H, model: ThreadMeterModel) => {
  const turns = [...model.turns].reverse()
  const byElement = new Map(turns.map(turn => [turn.elementId, turn] as const))
  const id = `meter-jump-${model.thread}`
  return h.div
    .class(styles.jump)
    .attr('data-meter-jump', model.thread)
    .children(
      Combobox(h, {
        key: `meter-jump:${model.thread}`,
        props: {
          // Inline, as in a command palette: the list draws inside the popover that hosts it. A popup of its own would sit
          // outside this popover, whose own outside-press close would then swallow every press on it.
          open: true,
          inline: true,
          inputValue: model.jumpQuery,
          items: turns.map(turn => ({ value: turn.elementId, label: turnName(turn) })),
          autoHighlight: true,
          id,
        },
        onEmit: {
          RequestedOpen: () => undefined,
          // Escape and the clear button belong to the popover that hosts the field, which closes as its own dismissable.
          RequestedClose: () => undefined,
          Picked: ({ value }) => (typeof value === 'string' ? ThreadMeterMessage.JumpPicked({ elementId: value }) : undefined),
          // Only typing filters: a pick writes its label back, which would leave the field naming one turn.
          RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? ThreadMeterMessage.JumpTyped({ value: inputValue }) : undefined),
          Highlighted: () => undefined,
          Settled: () => undefined,
        },
        view: combobox =>
          h.div.class(styles.jumpBody).children(
            combobox
              .input(h.input)
              .attr('data-meter-jump-field', '')
              .attr('aria-label', 'Jump to a turn')
              .attr('placeholder', 'Jump to a turn…')
              .attr('autocomplete', 'off')
              .attr('spellcheck', 'false')
              .class(styles.jumpField),
            combobox.list(h.div.class(styles.jumpList).attr('data-meter-turns', '')).children(
              ...combobox.items.map(item => {
                const turn = byElement.get(item.value)
                return combobox
                  .item({ element: h.div, value: item.value })
                  .attr('data-meter-turn', item.value)
                  .class(styles.jumpRow)
                  .children(h.span.class(styles.jumpKind).children(turn?.kind ?? ''), h.span.class(classes(truncate, styles.jumpName)).children(item.label))
              }),
            ),
            combobox.empty(h.div.class(styles.note).attr('data-meter-jump-empty', '').children(`No turn matches “${model.jumpQuery}”.`)),
          ),
      }),
    )
}

export const ThreadMeterNoDeps = Def.make({
  init: $ => $.set({ thread: '', usage: null, timing: null, timingFailed: false, open: null, turns: [], jumpQuery: '' }).run(LoadUsage.make()),
  subscriptions: ({ model }) => [
    model.thread === ''
      ? false
      : Subscription.make('answers', model.thread, (thread: string) =>
          threadChanged({
            thread,
            // An external agent's usage is recorded after its answer is posted.
            late: true,
            // A fast first answer can land between the empty usage read and the watch. It is then in the snapshot, never a delta.
            changes: event =>
              event._tag === 'Delta'
                ? event.message.author.kind !== 'human'
                : model.usage?.steps === 0 && event.messages.some(message => message.author.kind !== 'human'),
          }).pipe(
            Stream.map(() => ThreadMeterMessage.Refreshed()),
            Stream.catchCause(() => Stream.empty),
          ),
        ),
  ],
  update: {
    Loaded: ($, { thread, usage }) => $.evolve(usage === null ? { thread, usage, open: null } : { thread, usage }),
    TimingLoaded: ($, { timing }) => $.evolve({ timing, timingFailed: false }),
    TimingFailed: $ => $.evolve({ timingFailed: true }),
    // Statistics read again on each open: the turns just taken count, and the jump list lists them.
    Opened: ($, { popover }) =>
      popover === 'stats'
        ? $.evolve({ open: popover, timingFailed: false, jumpQuery: '' }).run(LoadTiming.make()).run(LoadTurns.make())
        : $.evolve({ open: popover }),
    Closed: ($, { popover }) => ($.model.open === popover ? $.evolve({ open: null, jumpQuery: '' }) : $),
    // A new answer moves the totals and adds a turn the jump list lists.
    Refreshed: $ => ($.model.open === 'stats' ? $.run(LoadUsage.make()).run(LoadTiming.make()).run(LoadTurns.make()) : $.run(LoadUsage.make())),
    TurnsRead: ($, { turns }) => $.evolve({ turns }),
    JumpTyped: ($, { value }) => $.evolve({ jumpQuery: value }),
    // The rail's own scroll-to-turn, run from a jump list row: the thread moves, and the popover makes way for it.
    JumpPicked: ($, { elementId }) =>
      $.evolve({ open: null, jumpQuery: '' }).run(Command.map(ScrollToTurn.make({ elementId }), () => ThreadMeterMessage.Jumped())),
    Jumped: $ => $,
  },
  view: (h, model) => {
    const usage = model.usage
    // Nothing ran yet, or the read is not allowed here: the line keeps its room and draws no pill.
    if (usage === null || usage.steps === 0) return h.span.class(styles.line).attr('data-part', 'thread-meter')
    const tokens = usage.uncachedInputTokens + usage.cachedInputTokens + usage.cacheWriteTokens + usage.outputTokens
    return h.span
      .class(styles.line)
      .attr('data-part', 'thread-meter')
      .children(
        pill(h, model, {
          popover: 'stats',
          segments: MeterReadings.stats(usage),
          icon: 'gauge',
          title: 'Thread statistics',
          titleValue: null,
          body: statsBody(h, model),
        }),
        tokens !== 0 &&
          pill(h, model, {
            popover: 'tokens',
            segments: MeterReadings.tokens(usage),
            icon: 'database',
            title: 'Token usage',
            titleValue: exact(tokens),
            body: [rows(h, MeterReadings.usage(usage), 'tokens')],
          }),
      )
  },
})

export const ThreadMeter = ThreadMeterNoDeps.pipe(Component.provide([LoadUsage.layer, LoadTiming.layer, LoadTurns.layer], { local: true }))

export default { component: ThreadMeter, events: IslandEvents } satisfies IslandModule
