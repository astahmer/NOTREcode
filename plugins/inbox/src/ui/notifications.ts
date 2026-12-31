import { KeepListPlace, phoneListOrder, phoneRows } from '@notrecode/web-plugin/phone-list'
import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { InlineMarkdown } from '@notrecode/web-plugin/markdown'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { Effect, Option, Schema, Stream } from 'effect'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { NavigateListRows } from '@notrecode/web-plugin/list-keys'
import { Link } from '@notrecode/web-plugin/link'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { PanelDrawn } from '@notrecode/web-plugin/panel-drawn'
import { KernelClient } from '@notrecode/web-plugin/client'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import { Identity } from '@notrecode/web-plugin/identity'
import { describeError } from '@notrecode/web-plugin/errors'
import { runsApprove, runsReject } from '@notrecode/runs/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { inboxAct, InboxActions, inboxCounts, InboxItem, inboxList } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { inboxChanged } from './inbox-feed.ts'
import { revealOf } from './row-anchor.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { countOf, emptyNotes, InboxFilter, InboxRows, InboxWrite, RepeatedRows, TabCounts, twoLines } from './inbox-rows.ts'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'

const noCounts: TabCounts = { unread: 0, forYou: 0, needsAction: 0, agents: 0, badge: 0, badgeTabs: [] }

/** The answered requests Needs action lists under its open rows: the newest, enough to see who answered today's. */
const answeredShown = 20

export const InboxMessage = UiSchema.TaggedEnum({
  ListOrder: { bottom: Schema.Boolean },
  /** Retry pressed after a failed read. */
  Retried: {},
  /** Whether the panel is on screen: behind another tab or folded away it reads nothing. */
  Drawn: { drawn: Schema.Boolean },
  /** A tab pressed: the rows of that view, read again. */
  Viewed: { view: InboxFilter },
  /**
   * `titles`: each row's thread title, by thread; `counts`: the tabs' counts, read with the rows; `answered`: Needs
   * action's closed requests that say who answered them (M68), drawn under the open rows.
   */
  Loaded: {
    items: Schema.Array(InboxItem),
    titles: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    counts: Schema.optionalKey(TabCounts),
    answered: Schema.optionalKey(Schema.Array(InboxItem)),
  },
  LoadFailed: { message: Schema.String },
  Chose: { item: Schema.String, action: Schema.String },
  /** One of the answers a row waiting on a tool declares (`answers`), by its place in the row. */
  Answered: { item: Schema.String, index: Schema.Int },
  /** One choice of a question one choice answers (`choices`), answered in place. */
  ChoseAnswer: { item: Schema.String, index: Schema.Int },
  /** Approve or Reject pressed on a row whose tool declares no answers of its own. */
  DecidedCall: { item: Schema.String, approval: Schema.String, request: Schema.String, approve: Schema.Boolean },
  /** The row's title: opens the thread it waits in (`page.thread.open`, the command Open runs; a visual review opens over that thread, `page.agentloop.review.open`). */
  OpenedThread: { item: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  OpenedRun: { runId: Schema.String },
  /** A long body drawn whole, or clamped again. */
  Expanded: { item: Schema.String },
  /** A folded row's runs listed under it, or folded again. */
  Unfolded: { item: Schema.String },
  PressedRead: { ids: Schema.Array(Schema.String) },
  PressedArchive: { ids: Schema.Array(Schema.String) },
  PressedReadAll: {},
  Written: {},
  Decided: { notice: Schema.String },
  Refused: { message: Schema.String },
  /** The pictures of the people the mention and reply rows name, by `ProfilePictures.keyOf`: each read's whole answer (M37). */
  Faces: { pictures: Schema.Record(Schema.String, Schema.String) },
})

export const panelDrawn = PanelDrawn({}).pipe(Mount.map(drawn => InboxMessage.Drawn({ drawn })))

/** One view's rows with their tabs' counts and thread titles, read again as the inbox changes. */
const rowsRead = (view: InboxFilter) =>
  LiveRead.follow({
    changes: inboxChanged,
    read: Effect.gen(function* () {
      const client = yield* KernelClient
      // The tab counts are a nicety beside the rows: a kernel that cannot count still lists. So are the answered
      // requests under Needs action (M68): an older inbox without that view still lists what waits.
      const [page, counts, answered] = yield* Effect.all([
        client.invoke(inboxList, { status: 'all', view, limit: 100 }),
        Effect.option(client.invoke(inboxCounts, {}, { maxAge: 5_000 })),
        view === 'needs-action'
          ? Effect.orElseSucceed(
              Effect.map(client.invoke(inboxList, { status: 'all', view: 'answered', limit: answeredShown }), found => found.items),
              () => [],
            )
          : Effect.succeed([]),
      ])
      const untitled = [...page.items, ...answered].flatMap(item => (item.thread === null || item.threadTitle !== undefined ? [] : [item.thread]))
      const titles = yield* Effect.forEach(
        [...new Set(untitled)],
        thread =>
          client.invoke(threadsGet, { thread }).pipe(
            Effect.map(found => (found.title === null ? [] : [[thread, found.title] as const])),
            Effect.orElseSucceed(() => []),
          ),
        { concurrency: 4 },
      )

      return InboxMessage.Loaded({
        items: page.items,
        answered,
        titles: Object.fromEntries(titles.flat()),
        ...Option.match(counts, {
          onNone: () => ({}),
          onSome: found => ({
            counts: {
              unread: found.unread,
              forYou: found.forYou,
              needsAction: found.needsAction,
              agents: found.agents,
              badge: found.badge,
              badgeTabs: found.badgeTabs,
            },
          }),
        }),
      })
    }),
    failed: error => InboxMessage.LoadFailed({ message: describeError(error) }),
  })

export class Decide extends Command.Service<Decide>()('notification-inbox/Decide', {
  args: { id: Schema.String, eventId: Schema.String, action: Schema.String, notice: Schema.String },
  success: InboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => input =>
        client.invoke(inboxAct, { id: input.id, eventId: input.eventId, action: input.action }).pipe(
          Effect.match({
            onSuccess: () => InboxMessage.Decided({ notice: input.notice }),
            onFailure: error => InboxMessage.Refused({ message: describeError(error) }),
          }),
        ),
    ),
  )
}

/**
 * A declared answer that runs an operation (Skip's `runs.approve`), by id: what it runs is the plugin's data, decoded by
 * that operation on the server. A page command (`page.panel.open`) goes to the page instead, as an island event.
 */
export class RunAnswer extends Command.Service<RunAnswer>()('notification-inbox/RunAnswer', {
  args: { operation: Schema.String, input: Schema.Record(Schema.String, Schema.Json), notice: Schema.String },
  success: InboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => input =>
        client.invokeById(input.operation, input.input, input.operation === 'questions.answer' ? { invalidates: ['questions.*', 'inbox.*'] } : undefined).pipe(
          Effect.match({
            onSuccess: () => InboxMessage.Decided({ notice: input.notice }),
            onFailure: error => InboxMessage.Refused({ message: describeError(error) }),
          }),
        ),
    ),
  )
}

/** The run checks the key and digest the person saw, even when the next call has the same words. */
export class DecideCall extends Command.Service<DecideCall>()('notification-inbox/DecideCall', {
  args: { runId: Schema.String, approval: Schema.String, request: Schema.String, approve: Schema.Boolean },
  success: InboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ approve, ...bound }) =>
          (approve ? client.invoke(runsApprove, bound) : client.invoke(runsReject, bound)).pipe(
            Effect.match({
              onSuccess: () => InboxMessage.Decided({ notice: '' }),
              onFailure: error => InboxMessage.Refused({ message: describeError(error) }),
            }),
          ),
    ),
  )
}

/** Mark read, Archive and Mark all read: the bell's writes, answered once; the watch redraws the rest. */
export class Write extends Command.Service<Write>()('notification-inbox/Write', {
  args: { write: InboxWrite, ids: Schema.Array(Schema.String), view: Schema.optionalKey(InboxFilter) },
  success: InboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => input =>
        InboxRows.write(input).pipe(
          Effect.provideService(KernelClient, client),
          Effect.as(InboxMessage.Written()),
          Effect.catch(error => Effect.succeed(InboxMessage.Refused({ message: `${describeError(error)} Try again.` }))),
        ),
    ),
  )
}

/** A body past two lines is clamped until Show more: a failure's error is evidence, not the row. */
const isLong = (body: string) => body.length > 160 || body.includes('\n')

const canDecide = (item: InboxItem) =>
  item.decision !== undefined &&
  item.participant.kind === 'human' &&
  item.kind === 'needsApproval' &&
  item.resolvedAt === null &&
  item.waitingOn !== undefined &&
  item.reason === undefined &&
  item.notification === null &&
  !isLong(item.body) &&
  !isLong(item.decision.details) &&
  (item.answers?.length ?? 0) === 0

const styles = {
  /** The bell's row at full width: hover tint, quiet corners, the hover actions at its end (Linear's inbox list). */
  row: css.class({
    display: 'grid',
    gap: 0.75,
    paddingBlock: 1,
    paddingInline: 1,
    borderRadius: 'sm',
    overflowWrap: 'anywhere',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-within': { backgroundColor: 'bg-hover' },
  }),
  /** The lead, the title line and the hover actions; the meta line below starts where the title does. */
  head: css.class({ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', columnGap: 1, rowGap: 0.25 }),
  title: css.class({ fontSize: 'sm', color: 'fg-muted', overflowWrap: 'anywhere', '&[data-unread="true"]': { color: 'fg', fontWeight: 'medium' } }),
  /** A title that opens its thread: the row's own words, no link colour, underlined on hover (Linear's inbox rows). */
  titleLink: css.class({
    padding: 0,
    border: 'none',
    background: 'transparent',
    textAlign: 'start',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
    phone: { minHeight: 'tap' },
  }),
  /** The unread dot, then the kind's mark or who asks, as one column the title and the line below start after. */
  lead: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5 }),
  /** Who asks, at the kind mark's 22 px. */
  avatar: css.class({ flex: 'none', width: '22px', height: '22px' }),
  dot: css.class({ flex: 'none', inlineSize: '6px', blockSize: '6px', borderRadius: 'round', backgroundColor: 'accent' }),
  /** Still waiting on the person: the waiting colour, read or not (Linear's inbox status dot). */
  waiting: css.class({ backgroundColor: 'warning' }),
  /** The read row keeps the dot's place, so the mark never moves when a row is read. */
  read: css.class({ visibility: 'hidden' }),
  titleLine: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, rowGap: 0.25, minWidth: 0 }),
  /** How many rows this one stands for (GitHub's and Linear's counters); a failure's count lists its runs. */
  repeats: css.class({
    flex: 'none',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: '2xs',
    fontWeight: 'medium',
    lineHeight: 'normal',
    fontVariantNumeric: 'tabular-nums',
    '&:is(button)': { cursor: 'pointer', _hover: { color: 'fg' } },
  }),
  settled: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  settledCheck: css.class({ color: 'success-ink' }),
  meta: css.class({
    gridColumn: '2',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    color: 'fg-muted',
    fontSize: '2xs',
    // One line on a phone, where the thread's name shortens: wrapped, a `·` hung at the end of the first line.
    // It runs under the row's buttons too, which are 88 px wide there.
    phoneLayout: {
      gridColumn: '2 / -1',
      flexWrap: 'nowrap',
      whiteSpace: 'nowrap',
      '& > *': { flex: 'none' },
      '& > :is([data-part="thread"], [data-part="reason"])': { flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
      '&[data-request]': { flexWrap: 'wrap' },
      '&[data-request] > [data-part="thread"]': { flex: '0 0 100%', whiteSpace: 'normal', overflowWrap: 'anywhere' },
      '&[data-request] > [data-part="thread"] + *': { display: 'none' },
    },
  }),
  separator: css.class({ color: 'fg-subtle' }),
  /** The row's run: its id, mono, opening the Runs panel on it. */
  run: css.class({
    padding: 0,
    border: 0,
    background: 'transparent',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: '2xs',
    cursor: 'pointer',
    _hover: { color: 'fg', textDecoration: 'underline' },
    phone: { minWidth: 'tap', minHeight: 'tap' },
    phoneLayout: { minHeight: 'tap', $raw: { marginBlock: '-8px' } },
  }),
  /** The row's body, indented under the title; flush left in the phone layout and once its pane is as narrow as a phone, whatever the window. */
  body: css.class({
    display: 'grid',
    gap: 0.5,
    minWidth: 0,
    paddingLeft: 5,
    phoneLayout: { paddingLeft: 0 },
    '@container (inline-size < 48rem)': { paddingLeft: 0 },
  }),
  /** A notice's few words stay under their title on a phone too: nothing in them needs the row's whole width. */
  words: css.class({ display: 'grid', gap: 0.5, minWidth: 0, paddingLeft: 5 }),
  choices: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 1 }),
  skip: css.class({ alignSelf: 'center', flexShrink: 0, color: 'fg-muted', '&:is(:enabled, :disabled)': { borderColor: 'border' } }),
  age: css.class({ color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  reason: css.class({ color: 'fg-muted' }),
  /**
   * The evidence a row carries: two lines until Show more, then the whole of it, wrapping inside the row and past a few
   * lines scrolling in its own block, never with the page (`apps/web/DESIGN.md`, "Phone" 4). `overscroll-behavior:
   * contain` keeps `End` and `Home` inside it. A block that overflows is a scroll region the browser hands a tab stop to,
   * so the well is a `group` labelled by its row's title: a reader hears which notification they are in.
   */
  complete: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }),
  evidence: css.class({
    margin: 0,
    color: 'fg-muted',
    fontSize: 'sm',
    maxHeight: '128px',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-line',
  }),
  expand: css.class({ justifySelf: 'start' }),
  occurrences: css.class({ display: 'grid', gap: 0.25, margin: 0, padding: 0, listStyle: 'none', fontSize: 'xs', color: 'fg-muted' }),
  occurrence: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  occurrenceThread: css.class({
    padding: 0,
    border: 0,
    background: 'transparent',
    color: 'fg',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, marginTop: 0.5 }),
  touch: css.class({ phone: { minHeight: 'tap', minWidth: 'tap' } }),
  days: css.class({ display: 'grid', gap: 0.25, phoneLayout: { display: 'flex', flexDirection: 'column' } }),
  /** A day's heading and its rows: one block on a phone, so the heading stays over its rows while the days run upward. */
  day: css.class({ display: 'contents', phoneLayout: { display: 'block', flex: 'none' } }),
  list: css.class({ phoneLayout: { display: 'flex', flexDirection: 'column', borderBottomWidth: 0, '& > li': { flex: 'none' } } }),
  page: css.class({ phoneLayout: { height: '100%', minHeight: 0, gap: 0, paddingBottom: 0 } }),
  /** On a phone the rows grow up from the tabs, the newest nearest the thumb; a state with no rows sits in the middle. */
  content: css.class({
    display: 'contents',
    phoneLayout: {
      display: 'flex',
      flexDirection: 'column',
      flex: '1 1 0',
      minHeight: 0,
      overflowY: 'auto',
      overscrollBehaviorY: 'contain',
      '&[data-bottom] > :first-child': { marginTop: 'auto' },
      '& > *': { flex: 'none' },
      '&:not([data-rows]) > *': { marginBlock: 'auto' },
    },
  }),
  /** The tabs: under the title, or on a phone right over the app bar, clear of New where it floats. */
  bar: css.class({
    display: 'contents',
    phoneLayout: {
      order: 1,
      display: 'flex',
      alignItems: 'center',
      flex: 'none',
      boxSizing: 'border-box',
      height: '60px',
      marginInline: -1.5,
      paddingInline: 1.5,
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
      '& > [role="tablist"]': { flex: '1 1 0', minWidth: 0, borderBottomWidth: 0 },
      'body:has(#phone-nav:not([data-phone-dock]) #phone-nav-new:not([data-phone-nav-item])) &': {
        height: '88px',
        $raw: { paddingInlineEnd: '80px' },
      },
    },
  }),
}

/**
 * The one id a row's parts share: an inbox id is data (it may hold anything a producer chose), so it is folded into the
 * characters an HTML id allows before the well can name the title it belongs to.
 */
const partId = (item: InboxItem, part: string) => `inbox-${part}-${item.id.replace(/[^\w-]/gu, '-')}`

/**
 * What a row asks of the person reading it: one word, taken from the kind, never from `needsYou` — a failed run is not a
 * decision, and calling it "Needs you" would hide what it is.
 */
const stateLabels = {
  needsApproval: 'Needs you',
  failed: 'Failed',
  mentioned: 'Mentioned you',
  replied: 'Replied',
  finished: 'Finished',
} satisfies Record<Exclude<InboxItem['kind'], 'notification'>, string>

/**
 * Who asks, avatar-sized (the identity tiles' 20 px): their maker's mark when they have one, else their identity tile.
 */
const askerMark = <M>(h: Html.H<M>, actor: string) => {
  const brand = BrandMarks.of({ agent: actor })
  if (brand !== null) return h.span.class(BrandMarks.classes[brand], styles.avatar).attr('aria-hidden', 'true').attr('data-maker', brand)
  const identity = Identity.of(actor)
  return h.span.class(identity.className).attr('aria-hidden', 'true').children(actor.slice(0, 1))
}

/** The button each declared style draws with: the producer's intent, never the surface's guess. */
const decisionButtons = {
  primary: buttonClasses.primarySm,
  secondary: buttonClasses.secondarySm,
  danger: buttonClasses.danger,
} satisfies Record<'primary' | 'secondary' | 'danger', string>

/** An answered request's word: done, so the quiet ink, never the waiting colour. */
const answeredTone = css.class({ color: 'fg-muted', fontWeight: 'medium' })

/** The word's ink: the state's colour, so the two cues agree. */
const stateTones = {
  needsApproval: css.class({ color: 'accent-ink', fontWeight: 'medium' }),
  failed: css.class({ color: 'danger-ink', fontWeight: 'medium' }),
  mentioned: css.class({ color: 'accent-ink', fontWeight: 'medium' }),
  replied: css.class({ color: 'accent-ink', fontWeight: 'medium' }),
  finished: css.class({ color: 'success-ink', fontWeight: 'medium' }),
} satisfies Record<Exclude<InboxItem['kind'], 'notification'>, string>

/** A notice's word: quiet, unless the notice says it is pressing. */
const noticeTone = css.class({
  color: 'fg-muted',
  fontWeight: 'medium',
  '&[data-tone="warning"]': { color: 'warning-ink' },
  '&[data-tone="danger"]': { color: 'danger-ink' },
})

/**
 * What the row says to the person holding its buttons: the body carries the terminal's fallback for the same decision,
 * a backticked command, which belongs to the log and the CLI, not beside the Approve and Deny buttons they replace
 * (QA 2026-11-28 item 6). A row with no one-click action keeps its body as written: there, the command is the way to
 * decide it.
 */
const bodyFor = (item: InboxItem, actions: ReadonlyArray<unknown>): string =>
  actions.length === 0
    ? item.body
    : item.body
        .split('\n')
        .map(line =>
          line
            .split(/(?<=\.)\s+/u)
            .filter(sentence => !sentence.includes('`'))
            .join(' '),
        )
        .filter(line => line !== '')
        .join('\n')

/** An ask's row: a question, answered with its chips (`choices`) in place of a body. */
const isAsk = (item: InboxItem | undefined) => item !== undefined && item.reason !== undefined && (item.choices ?? []).length > 0

/**
 * The next read, with each row answered here that it no longer carries put back where it was: the row says what was
 * decided in place, rather than leaving the list (an answer cannot be undone, so Linear's leave-with-undo does not fit).
 */
const keepSettled = (options: {
  readonly previous: ReadonlyArray<InboxItem>
  readonly next: ReadonlyArray<InboxItem>
  readonly settled: ReadonlyArray<{ readonly item: string }>
}): ReadonlyArray<InboxItem> => {
  const items = [...options.next]
  for (const { item } of options.settled) {
    const at = options.previous.findIndex(candidate => candidate.id === item)
    const kept = options.previous[at]
    if (kept !== undefined && !items.some(candidate => candidate.id === item)) items.splice(Math.min(at, items.length), 0, kept)
  }
  return items
}

const separator = <M>(h: Html.H<M>) => h.span.attr('aria-hidden', 'true').class(styles.separator).children('·')

const Definition = Html.component({
  name: 'NotificationInbox',
  /**
   * `error` is a read that failed and `refusal` a decision or write the kernel refused: both leave the rows already read
   * in place.
   */
  model: Schema.Struct({
    bottom: Schema.Boolean,
    items: Schema.Array(InboxItem),
    titles: Schema.Record(Schema.String, Schema.String),
    counts: TabCounts,
    busy: Schema.Boolean,
    loaded: Schema.Boolean,
    notice: Schema.String,
    refusal: Schema.String,
    error: Schema.String,
    /** The asks answered or skipped here: each keeps its row, its status in place of its chips, until the page closes. */
    settled: Schema.Array(Schema.Struct({ item: Schema.String, status: Schema.String, approval: Schema.optionalKey(Schema.String) })),
    /** Rows whose long body is drawn whole. */
    expanded: Schema.Array(Schema.String),
    /** Folded rows whose runs are listed. */
    unfolded: Schema.Array(Schema.String),
    view: InboxFilter,
    /** Whether the tab shown is settled: the first read may still turn to Needs action, a tab the person pressed stays. */
    placed: Schema.Boolean,
    /** Whether the panel is on screen. */
    drawn: Schema.Boolean,
    /** Counted up to read at once: the rows' read is keyed by it. */
    asked: Schema.Number,
    /** The rows' writers' pictures from the last read, by `ProfilePictures.keyOf`; a row without one keeps its mark. */
    faces: Schema.Record(Schema.String, Schema.String),
    /** Under Needs action, the requests someone already answered, each titled with who did (M68, D162). */
    answered: Schema.Array(InboxItem),
  }),
  message: InboxMessage,
  events: IslandEvents,
})

const toggled = (list: ReadonlyArray<string>, id: string) => (list.includes(id) ? list.filter(each => each !== id) : [...list, id])

/** Reads shown before the server answers, as the bell's: the rows and the tab counts flip at the press. */
const readNow = (model: { items: ReadonlyArray<InboxItem>; counts: TabCounts }, ids: ReadonlyArray<string>) => {
  const reads = (item: InboxItem) => item.status === 'unread' && ids.includes(item.id)
  const items = model.items.map(item => (reads(item) ? { ...item, status: 'read' as const } : item))
  return { items, counts: InboxRows.countsAfterReading({ counts: model.counts, read: model.items.filter(reads) }) }
}

/** Reads the rows at once, for a person's own action: the read in flight may be older than it. */
const readAgain = (model: { readonly asked: number }) => ({ asked: model.asked + 1 })

export const NotificationInboxNoDeps = Definition.make({
  init: $ =>
    $.set({
      bottom: false,
      items: [],
      titles: {},
      counts: noCounts,
      busy: false,
      loaded: false,
      notice: '',
      refusal: '',
      error: '',
      settled: [],
      expanded: [],
      unfolded: [],
      view: 'for-you',
      placed: false,
      drawn: true,
      asked: 0,
      faces: {},
      answered: [],
    }),
  update: {
    ListOrder: ($, { bottom }) => $.evolve({ bottom }),
    Retried: $ => $.evolve(readAgain($.model)),
    Drawn: ($, { drawn }) => $.evolve({ drawn }),
    Viewed: ($, { view }) =>
      $.model.view === view ? $.evolve({ placed: true }) : $.evolve({ view, placed: true, items: [], answered: [], loaded: false, error: '' }),
    Loaded: ($, { items, titles, counts, answered }) => {
      // Opened with nothing for the person but a request that waits: the panel shows that request, not "all caught up".
      if (!$.model.placed && $.model.view === 'for-you' && items.length === 0 && (counts?.needsAction ?? 0) > 0)
        return $.evolve({ view: 'needs-action', placed: true, counts: counts ?? $.model.counts, error: '' })
      // A run can ask again on the same row. Its last answer belongs to the old wait alone.
      const settled = $.model.settled.filter(answer => {
        if (answer.approval === undefined) return true
        const current = items.find(row => row.id === answer.item)
        return current === undefined || current.decision?.approval === answer.approval
      })
      return $.evolve({
        settled,
        placed: true,
        items: keepSettled({ previous: $.model.items, next: items, settled }),
        answered: answered ?? [],
        titles: { ...$.model.titles, ...titles },
        counts: counts ?? $.model.counts,
        loaded: true,
        error: '',
      })
    },
    LoadFailed: ($, { message }) => $.evolve({ error: message }),
    Chose: ($, { item, action }) => {
      if ($.model.busy) return $.evolve({})
      const selected = $.model.items.find(candidate => candidate.id === item)
      const call = selected === undefined ? undefined : InboxActions.call(selected, action, WallClock.currentTimeMillis())
      if (call === undefined) return $.evolve(readAgain($.model))
      const notice = action === 'approve' ? 'Approved.' : action === 'deny' ? 'Denied.' : 'Action complete.'
      return $.evolve({ busy: true, notice: '', refusal: '' }).run(Decide.make({ ...call, notice }))
    },
    Answered: ($, { item, index }) => {
      if ($.model.busy) return $.evolve({})
      const answer = $.model.items.find(candidate => candidate.id === item)?.answers?.[index]
      if (answer === undefined) return $.evolve(readAgain($.model))
      if (answer.command.startsWith('page.')) return $.emit(IslandEvents.RunCommand({ command: answer.command.slice('page.'.length), input: answer.input }))
      // An ask's Skip settles its row in place, as a chip does.
      if (answer.quiet && isAsk($.model.items.find(candidate => candidate.id === item)))
        return $.evolve({ busy: true, notice: '', refusal: '', settled: [...$.model.settled, { item, status: 'Skipped' }] }).run(
          RunAnswer.make({ operation: answer.command, input: answer.input, notice: '' }),
        )
      return $.evolve({ busy: true, notice: '', refusal: '' }).run(
        RunAnswer.make({ operation: answer.command, input: answer.input, notice: `${answer.label}: done.` }),
      )
    },
    DecidedCall: ($, { item, approval, request, approve }) => {
      const row = $.model.items.find(candidate => candidate.id === item)
      if ($.model.busy || row?.decision?.approval !== approval || row.decision.request !== request || row.runId === null || !canDecide(row)) return $.evolve({})
      return $.evolve({
        busy: true,
        notice: '',
        refusal: '',
        settled: [...$.model.settled, { item, approval, status: approve ? 'Approved' : 'Rejected' }],
      }).run(DecideCall.make({ runId: row.runId, approval, request, approve }))
    },
    OpenedThread: ($, { item, intent }) => {
      const row = $.model.items.find(candidate => candidate.id === item)
      if (row === undefined || row.thread === null) return $.evolve({})
      const where = intent ?? 'current'
      const opened = IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId: row.thread } }, where))
      // A comment's row opens at its discussion; the reveal names the focused thread's row, so only this tab reveals.
      return where === 'current' ? $.emit(opened, ...revealOf(row.anchor)) : $.emit(opened)
    },
    OpenedRun: ($, { runId }) => $.emit(IslandEvents.OpenPanel({ kind: 'runs', params: { runId } })),
    Expanded: ($, { item }) => $.evolve({ expanded: toggled($.model.expanded, item) }),
    Unfolded: ($, { item }) => $.evolve({ unfolded: toggled($.model.unfolded, item) }),
    PressedRead: ($, { ids }) => $.evolve(readNow($.model, ids)).run(Write.make({ write: 'read', ids })),
    PressedArchive: ($, { ids }) => {
      const archived = $.model.items.filter(item => ids.includes(item.id))
      return $.evolve({
        items: $.model.items.filter(item => !ids.includes(item.id)),
        counts: InboxRows.countsAfterReading({ counts: $.model.counts, read: archived.filter(item => item.status === 'unread') }),
      }).run(Write.make({ write: 'archive', ids }))
    },
    PressedReadAll: $ => {
      const unread = $.model.items.filter(item => item.status === 'unread')
      const items = $.model.items.map(item => (item.status === 'unread' ? { ...item, status: 'read' as const } : item))
      return $.evolve({
        items,
        counts: InboxRows.countsAfterReading({ counts: $.model.counts, read: unread }),
      }).run(Write.make({ write: 'readAll', ids: [], view: $.model.view }))
    },
    Written: $ => $,
    ChoseAnswer: ($, { item, index }) => {
      if ($.model.busy) return $.evolve({})
      const choice = $.model.items.find(candidate => candidate.id === item)?.choices?.[index]
      if (choice === undefined) return $.evolve(readAgain($.model))
      return $.evolve({ busy: true, notice: '', refusal: '', settled: [...$.model.settled, { item, status: `Answered · ${choice.label}` }] }).run(
        RunAnswer.make({ operation: choice.command, input: choice.input, notice: '' }),
      )
    },
    Decided: ($, { notice }) => $.evolve({ notice, busy: false, ...readAgain($.model) }),
    // The answer in flight did not land: its row asks again (one decision runs at a time, so it is the last settled).
    Refused: ($, { message }) => $.evolve({ refusal: message, busy: false, settled: $.model.settled.slice(0, -1), ...readAgain($.model) }),
    // Each read is the whole answer for the people shown: a picture removed since the last one goes.
    Faces: ($, { pictures }) => $.evolve({ faces: pictures }),
  },
  subscriptions: ({ model }) => [
    model.drawn && Subscription.make('phoneListOrder', phoneListOrder.pipe(Stream.map(bottom => InboxMessage.ListOrder({ bottom })))),
    model.drawn && Subscription.make('notification-inbox', [model.view, model.asked], ([view]) => rowsRead(view)),
    // The writers' faces, read again when the rows name other people or a picture may have changed (M37).
    InboxRows.writersOf(model.items).length !== 0 && ProfilePictures.watch(InboxRows.writersOf(model.items), pictures => InboxMessage.Faces({ pictures })),
  ],
  view: (h, model) => {
    const now = WallClock.currentTimeMillis()
    const drawn = RepeatedRows.fold(model.items)
    const statusOf = (item: InboxItem) => model.settled.find(each => each.item === item.id)?.status
    const threadTitleOf = (item: InboxItem) => item.threadTitle ?? (item.thread === null ? undefined : model.titles[item.thread])
    const unreadOf = (members: ReadonlyArray<InboxItem>) => members.filter(member => member.status === 'unread').map(member => member.id)
    /** The read that broke and the one way back, above the rows of the last read that answered. */
    const failedRead = () =>
      model.error === '' ? undefined : InboxRows.failedRead(h, { reason: model.error, stale: model.items.length > 0, retry: InboxMessage.Retried() })

    /** The read still in flight: what the panel has to show is that it is waiting. */
    const waitingForRows = () =>
      model.error !== '' || model.loaded
        ? undefined
        : h.div
            .key('loading')
            .attr('data-part', 'loading')
            .children(PanelParts.loading(h, { label: 'Loading…', rows: 3 }))

    /** Every row read, and nothing in it. Loading, a failed read and an empty inbox are exclusive. */
    const noRows = () =>
      model.error !== '' || !model.loaded || model.items.length > 0
        ? undefined
        : h.div
            .key('empty')
            .attr('id', 'inbox-empty')
            .children(
              PanelParts.empty(h, {
                icon: panelIcons.inbox,
                title: model.view === 'for-you' && model.counts.needsAction > 0 ? 'No mentions or replies.' : emptyNotes[model.view],
              }),
            )

    /**
     * A declared answer (Open, Skip): the main one a bordered button, a quiet one (Skip) a ghost one right after the last
     * choice, so it never reads as a choice; what it leads to is its tooltip.
     */
    const answerButton = (item: InboxItem, answer: NonNullable<InboxItem['answers']>[number], index: number) =>
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: InboxMessage.Answered({ item: item.id, index }) })
        .key(`answer-${index}`)
        .attr('data-answer', answer.label)
        .attr('data-answer-style', answer.quiet ? 'ghost' : answer.primary ? 'primary' : 'secondary')
        .attr('data-tip', answer.hint)
        .attr('aria-description', answer.hint)
        .class(
          answer.quiet ? buttonClasses.ghost : answer.primary ? buttonClasses.primarySm : buttonClasses.secondarySm,
          styles.touch,
          answer.quiet && styles.skip,
        )
        .children(answer.label)

    const runLink = (runId: string | null) =>
      runId === null
        ? []
        : [
            h.button
              .attr('type', 'button')
              .attr('data-part', 'run')
              .attr('aria-label', `Open run ${runId}`)
              .attr('data-tip', 'Open the run')
              .class(styles.run)
              .on('click', InboxMessage.OpenedRun({ runId }))
              .children('Open run'),
            separator(h),
          ]

    /** A folded row's count: an ask's says how often it was asked; a failure's lists its runs under the row. */
    const repeatsOf = (item: InboxItem, members: ReadonlyArray<InboxItem>, firstAt: number) => {
      if (members.length === 1) return []
      const first = TextKit.age({ now, at: firstAt, style: 'row' })
      if (item.kind !== 'failed')
        return h.span
          .attr('data-part', 'repeats')
          .attr('data-tip', `Asked ${members.length} times, first ${first} ago`)
          .attr('aria-label', `Asked ${members.length} times`)
          .class(styles.repeats)
          .children(`${members.length} asks`)
      return h.button
        .attr('type', 'button')
        .attr('data-part', 'repeats')
        .attr('aria-expanded', String(model.unfolded.includes(item.id)))
        .attr('data-tip', `Failed ${members.length} times, first ${first} ago`)
        .class(styles.repeats)
        .on('click', InboxMessage.Unfolded({ item: item.id }))
        .children(`${members.length} runs`)
    }

    /** Each run a folded failure stands for: its thread, its run and its age, each one press away. */
    const occurrences = (members: ReadonlyArray<InboxItem>) =>
      h.ul
        .attr('data-part', 'occurrences')
        .class(styles.occurrences)
        .children(
          members.map(member =>
            h.li
              .key(member.id)
              .attr('data-occurrence', member.id)
              .class(styles.occurrence)
              .children(
                member.thread === null
                  ? []
                  : [
                      Link.on(h.button.attr('type', 'button'), { as: 'button', activate: intent => InboxMessage.OpenedThread({ item: member.id, intent }) })
                        .attr('data-part', 'thread')
                        .class(styles.occurrenceThread)
                        .children(threadTitleOf(member) ?? member.thread.slice(0, 8)),
                      separator(h),
                    ],
                ...runLink(member.runId),
                h.span
                  .class(styles.age)
                  .attr('data-tip', TextKit.timestamp({ at: member.createdAt }))
                  .children(TextKit.age({ now, at: member.createdAt, style: 'row' })),
              ),
          ),
        )

    /** One row: what it asks of a person, the evidence it carries, and the decisions its producer declared. */
    const row = ({ item, members, firstAt }: (typeof drawn)[number]) => {
      const status = statusOf(item)
      const actions = status === undefined ? InboxActions.oneClick(item, now) : []
      const answers = status === undefined ? (item.answers ?? []) : []
      // A tool that declares no answers of its own is approved or rejected here, as its card in the thread does.
      const plainCall = item.kind === 'needsApproval' && item.waitingOn !== undefined && item.runId !== null && item.resolvedAt === null
      const decision = plainCall && status === undefined && actions.length === 0 && members.length === 1 && canDecide(item) ? item.decision : undefined
      const waits = status === undefined && item.kind === 'needsApproval' && item.resolvedAt === null
      // An answered request (M68) is history: no dot and no Mark read, whatever its read state.
      const closed = item.resolvedAt !== null
      const unread = item.status === 'unread' && status === undefined && !closed
      const unreadIds = unreadOf(members)
      const threadTitle = threadTitleOf(item)
      const body = bodyFor(item, [...actions, ...answers])
      const long = isLong(body)
      const open = model.expanded.includes(item.id)
      const choices = item.reason === undefined ? [] : (item.choices ?? [])
      const writer = InboxRows.writerOf(item)
      const picture = writer === undefined ? undefined : model.faces[ProfilePictures.keyOf(writer)]
      return h.li
        .key(item.id)
        .attr('data-inbox-item', item.id)
        .attr('tabindex', item.thread === null ? '0' : undefined)
        .attr('data-inbox-row-focus', item.thread === null ? '' : undefined)
        .attr('data-inbox-state', item.kind)
        .class('group', styles.row)
        .children(
          h.div
            .attr('data-part', 'head')
            .class(styles.head)
            .children(
              h.span
                .attr('data-part', 'lead')
                .class(styles.lead)
                .children(
                  h.span
                    .attr('data-part', 'unread')
                    .attr('data-dot', waits ? 'waiting' : unread ? 'unread' : 'read')
                    .attr('aria-label', unread ? 'Unread' : undefined)
                    .class(styles.dot, waits && styles.waiting, !(unread || waits) && styles.read),
                  // An ask leads with who asks (Linear's inbox, GitHub's notification rows); a mention or a reply with
                  // who wrote it once their picture is read (M37), else its kind's mark.
                  item.actor !== undefined
                    ? askerMark(h, item.actor).attr('data-part', 'avatar').attr('data-actor', item.actor)
                    : picture !== undefined
                      ? ProfilePictures.face(h, picture)
                      : InboxRows.kindMark(h, item),
                ),
              h.span.class(styles.titleLine).children(
                item.thread === null
                  ? h.span
                      .attr('id', partId(item, 'title'))
                      .attr('data-part', 'title')
                      .attr('data-unread', String(unread || waits))
                      .class(styles.title)
                      .children(...InlineMarkdown(h, item.title))
                  : Link.on(h.button.attr('type', 'button'), {
                      as: 'button',
                      activate: intent => InboxMessage.OpenedThread({ item: item.id, intent }),
                    })
                      .attr('id', partId(item, 'title'))
                      .attr('data-part', 'title')
                      .attr('data-inbox-row-focus', '')
                      .attr('data-unread', String(unread || waits))
                      .attr('data-tip', threadTitle === undefined ? 'Open the thread' : `Open ${threadTitle}`)
                      .class(styles.title, styles.titleLink)
                      .children(...InlineMarkdown(h, item.title)),
                repeatsOf(item, members, firstAt),
              ),
              InboxRows.rowActions(h, {
                id: item.id,
                title: item.title,
                unread: unreadIds.length > 0 && status === undefined && !closed,
                read: InboxMessage.PressedRead({ ids: unreadIds }),
                archive: InboxMessage.PressedArchive({ ids: members.map(member => member.id) }),
              }),
              h.div
                .attr('data-part', 'meta')
                .attr('data-request', waits ? '' : undefined)
                .class(styles.meta)
                .children(
                  // Where it happened, then what it asks or who asks, then its run and age: "Docs style · codex asked you · 2m".
                  threadTitle === undefined ? [] : [h.span.attr('data-part', 'thread').children(threadTitle), separator(h)],
                  closed || (plainCall && status !== undefined && item.reason === undefined)
                    ? h.span.attr('data-part', 'state').class(answeredTone).children('Answered')
                    : item.reason === undefined
                      ? item.kind === 'notification'
                        ? h.span.attr('data-part', 'state').attr('data-tone', InboxRows.toneOf(item)).class(noticeTone).children(InboxRows.labelOf(item))
                        : h.span.attr('data-part', 'state').class(stateTones[item.kind]).children(stateLabels[item.kind])
                      : h.span.attr('data-part', 'reason').class(styles.reason).children(item.reason),
                  separator(h),
                  ...runLink(item.runId),
                  h.span
                    .attr('data-part', 'age')
                    .class(styles.age)
                    .attr('data-tip', TextKit.timestamp({ at: item.createdAt }))
                    .children(TextKit.age({ now, at: item.createdAt, style: 'row' })),
                ),
            ),
          h.div
            .attr('data-part', 'body')
            .class(item.kind === 'notification' ? styles.words : styles.body)
            .children(
              // An ask's row is its question: the chips one press answers, or what was decided here.
              item.reason !== undefined
                ? status !== undefined
                  ? h.p
                      .attr('data-part', 'settled')
                      .attr('role', 'status')
                      .class(styles.settled)
                      .children(h.span.attr('aria-hidden', 'true').class(styles.settledCheck).children('✓ '), status)
                  : choices.length === 0
                    ? []
                    : h.div
                        .attr('data-part', 'choices')
                        .attr('role', 'group')
                        .attr('aria-label', 'Answer')
                        .class(styles.choices)
                        .children(
                          choices.map((choice, index) =>
                            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: InboxMessage.ChoseAnswer({ item: item.id, index }) })
                              .key(`choice-${index}`)
                              .attr('data-choice', choice.label)
                              .attr(
                                'aria-label',
                                choice.hint === undefined || choice.hint === '' ? `Answer: ${choice.label}` : `Answer: ${choice.label}, ${choice.hint}`,
                              )
                              .class(buttonClasses.choice)
                              .children(
                                h.span.attr('data-part', 'choice-label').children(choice.label),
                                choice.hint === undefined || choice.hint === ''
                                  ? []
                                  : h.span.attr('data-part', 'choice-hint').class(buttonClasses.choiceHint).children(choice.hint),
                              ),
                          ),
                          answers.map((answer, index) => answerButton(item, answer, index)),
                        )
                : [
                    h.p
                      .attr('data-part', 'evidence')
                      .attr('data-clamped', String(long && !open))
                      .attr('role', 'group')
                      .attr('aria-labelledby', partId(item, 'title'))
                      .class(decision === undefined ? styles.evidence : styles.complete, long && !open && twoLines)
                      .children(decision === undefined ? body : `${decision.details}\n${body}`),
                    long &&
                      h.button
                        .attr('type', 'button')
                        .attr('data-part', 'expand')
                        .attr('aria-expanded', String(open))
                        .class(buttonClasses.ghostXs, styles.expand)
                        .on('click', InboxMessage.Expanded({ item: item.id }))
                        .children(open ? 'Show less' : 'Show more'),
                  ],
              model.unfolded.includes(item.id) && members.length > 1 ? occurrences(members) : [],
              plainCall && status !== undefined && item.reason === undefined
                ? h.p
                    .attr('data-part', 'settled')
                    .attr('role', 'status')
                    .class(styles.settled)
                    .children(h.span.attr('aria-hidden', 'true').class(styles.settledCheck).children('✓ '), status)
                : [],
              decision !== undefined
                ? h.div
                    .attr('data-part', 'decide')
                    .class(styles.actions)
                    .children(
                      ([true, false] as const).map(approve =>
                        Button(h, {
                          props: { type: 'button', disabled: model.busy },
                          onPress: InboxMessage.DecidedCall({ item: item.id, approval: decision.approval, request: decision.request, approve }),
                        })
                          .key(approve ? 'approve' : 'reject')
                          .attr('data-decide', approve ? 'approve' : 'reject')
                          .class(approve ? buttonClasses.primarySm : buttonClasses.secondarySm, styles.touch)
                          .children(approve ? 'Approve' : 'Reject'),
                      ),
                    )
                : waits && item.thread !== null && actions.length === 0 && answers.length === 0 && choices.length === 0
                  ? h.div.class(styles.actions).children(
                      Button(h, { props: { type: 'button' }, onPress: InboxMessage.OpenedThread({ item: item.id }) })
                        .attr('data-part', 'open-request')
                        .class(buttonClasses.secondarySm, styles.touch)
                        .children('Open to decide'),
                    )
                  : [],
              // Otherwise only the decisions the row carries as data: a surface never invents an answer for it.
              actions.length === 0
                ? []
                : h.div
                    .attr('data-part', 'actions')
                    .class(styles.actions)
                    .children(
                      actions.map(action =>
                        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: InboxMessage.Chose({ item: item.id, action: action.id }) })
                          .key(action.id)
                          .attr('data-decision', action.id)
                          .attr('data-decision-style', action.style)
                          .class(decisionButtons[action.style], styles.touch)
                          .children(action.label),
                      ),
                    ),
              answers.length === 0 || choices.length > 0
                ? []
                : h.div
                    .attr('data-part', 'answers')
                    .class(styles.actions)
                    .children(answers.map((answer, index) => answerButton(item, answer, index))),
            ),
        )
    }

    /** The rows under their day, as the bell lists them; a day's Mark read reads its unread rows. */
    const rows = () =>
      h.div
        // Keyed, so an error that appears above keeps the list, and the focus in it, in place.
        .key('waiting-rows')
        .class(styles.days)
        .onMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
        .children(
          phoneRows(InboxRows.byDay(drawn, { at: each => each.item.updatedAt, now }), model.bottom).map(([label, group]) => {
            const unread = group.flatMap(each => (statusOf(each.item) === undefined ? unreadOf(each.members) : []))
            return h.div
              .key(`group:${label}`)
              .class(styles.day)
              .children(
                InboxRows.dayHeading(h, { label, unread: unread.length > 0, read: InboxMessage.PressedRead({ ids: unread }) }),
                h.ul.key(`rows:${label}`).class(panelClasses.list, styles.list).children(phoneRows(group, model.bottom).map(row)),
              )
          }),
        )
    /** Needs action's answered requests, under their own heading below what still waits: read, never decided again. */
    const answered = () =>
      model.answered.length === 0 || !model.loaded
        ? []
        : h.div
            .key('answered-rows')
            .attr('data-part', 'answered')
            .class(styles.days)
            .onMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
            .children(
              h.div.class(styles.day).children(
                InboxRows.dayHeading(h, { label: 'Answered', unread: false, read: InboxMessage.PressedRead({ ids: [] }) }),
                h.ul
                  .key('rows:answered')
                  .class(panelClasses.list, styles.list)
                  .children(phoneRows(model.answered, model.bottom).map(item => row({ item, members: [item], firstAt: item.createdAt }))),
              ),
            )
    const anyUnread = countOf(model.counts, model.view) > 0 || model.items.some(item => item.status === 'unread')
    // Rows with their newest at the bottom keep the row being read in place; rows in reading order need no help.
    const content = h.div.class(styles.content).attr('data-bottom', model.bottom ? '' : undefined)
    return h.section
      .attr('id', 'notification-inbox')
      .attr('data-panel-page', '')
      .onMount(panelDrawn)
      .class(panelClasses.pageLane, styles.page)
      .children(
        PanelParts.header(h, {
          // A phone's dock calls this page Inbox: the page it opens says the same.
          title: globalThis.matchMedia?.('(max-width: 767px)').matches === true ? 'Inbox' : 'Notifications',
          count: model.loaded
            ? drawn.filter(each => statusOf(each.item) === undefined && each.members.some(member => member.status === 'unread')).length
            : undefined,
          actions: anyUnread
            ? [
                h.button
                  .attr('type', 'button')
                  .attr('data-inbox-read-all', '')
                  .class(buttonClasses.ghostXs)
                  .on('click', InboxMessage.PressedReadAll())
                  .children('Mark all read'),
              ]
            : [],
        }),
        h.div
          .class(styles.bar)
          .children(
            InboxRows.tabList(h, { active: model.view, counts: model.counts, marker: 'data-inbox-view', onPick: view => InboxMessage.Viewed({ view }) }),
          ),
        (model.bottom ? content.onMount(KeepListPlace({ attribute: 'data-inbox-item', scope: model.view })) : content)
          .attr('data-rows', waitingForRows() !== undefined || model.items.length > 0 || model.answered.length > 0 ? '' : undefined)
          .children(
            model.notice === '' ? [] : h.p.attr('role', 'status').class(panelClasses.notice).children(model.notice),
            // A decision the kernel refused leaves the rows in place: it is not a read that failed.
            model.refusal === '' ? [] : PanelParts.error(h, { message: model.refusal }),
            failedRead() ?? [],
            waitingForRows() ?? noRows() ?? (model.items.length === 0 ? [] : rows()),
            answered(),
          ),
      )
  },
})

/** Notifications on Effect UI: it reads the inbox, and its Commands decide or write rows and run a row's declared answer through the page's connection. */
export const NotificationInbox = NotificationInboxNoDeps.pipe(Component.provide([Decide.layer, DecideCall.layer, RunAnswer.layer, Write.layer]))

export const NotificationInboxEvents = IslandEvents

export default { component: NotificationInbox, events: NotificationInboxEvents } satisfies IslandModule
