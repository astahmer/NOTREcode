import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { InlineMarkdown } from '@notrecode/web-plugin/markdown'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { Effect, Schema, Stream } from 'effect'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { tabStrip } from '@notrecode/web-plugin/tab-strip'
import { NavigateListRows } from '@notrecode/web-plugin/list-keys'
import { Link } from '@notrecode/web-plugin/link'
import { KernelClient } from '@notrecode/web-plugin/client'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import { Identity } from '@notrecode/web-plugin/identity'
import { describeError } from '@notrecode/web-plugin/errors'
import { inboxAct, InboxActions, InboxItem, inboxList, RepeatedAsks } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { unreadInbox } from './inbox-feed.ts'
import { revealOf } from './row-anchor.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { type Person, ProfilePictures } from '@notrecode/web-plugin/profile-pictures'

/** The panel's two tabs (owner, 2026-12-16): every unread row, or only the asks waiting on the person, as the bell's sheet. */
const PanelView = Schema.Literals(['all', 'needs-action'])
type PanelView = typeof PanelView.Type

export const InboxMessage = UiSchema.TaggedEnum({
  Changed: {},
  /** A tab pressed: the rows of that view, read again. */
  Viewed: { view: PanelView },
  Loaded: { items: Schema.Array(InboxItem) },
  LoadFailed: { message: Schema.String },
  Chose: { item: Schema.String, action: Schema.String },
  /** One of the answers a row waiting on a tool declares (`answers`), by its place in the row. */
  Answered: { item: Schema.String, index: Schema.Int },
  /** One choice of a question one choice answers (`choices`), answered in place. */
  ChoseAnswer: { item: Schema.String, index: Schema.Int },
  /** The row's title: opens the thread it waits in (`page.thread.open`, the command Open runs). */
  OpenedThread: { item: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  Decided: { notice: Schema.String },
  Refused: { message: Schema.String },
  /** The pictures of the people the mention and reply rows name, by `ProfilePictures.keyOf`: each read's whole answer (M37). */
  Faces: { pictures: Schema.Record(Schema.String, Schema.String) },
})

/**
 * Whose picture a row shows (multiplayer M37): the person who wrote what a mention or a reply is about, by id and the
 * installation they came from; an agent keeps the row's dot, and a row recorded before the writer was kept has none.
 */
const writerOf = (item: InboxItem): Person | undefined =>
  (item.kind === 'mentioned' || item.kind === 'replied') && item.from !== undefined && item.from.kind !== 'agent'
    ? { id: item.from.id, installation: item.from.installation }
    : undefined

/** The people the rows name, once each, in the rows' order. */
const writersOf = (items: ReadonlyArray<InboxItem>): ReadonlyArray<Person> => [
  ...new Map(items.flatMap(item => writerOf(item) ?? []).map(person => [ProfilePictures.keyOf(person), person] as const)).values(),
]

export class Load extends Command.Service<Load>()('notification-inbox/Load', { args: { view: PanelView }, success: InboxMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ view }) =>
          client.invoke(inboxList, view === 'all' ? { limit: 50 } : { limit: 50, view: 'needs-action' }).pipe(
            Effect.match({
              onSuccess: result => InboxMessage.Loaded({ items: result.items }),
              onFailure: error => InboxMessage.LoadFailed({ message: describeError(error) }),
            }),
          ),
    ),
  )
}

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
        client.invokeById(input.operation, input.input).pipe(
          Effect.match({
            onSuccess: () => InboxMessage.Decided({ notice: input.notice }),
            onFailure: error => InboxMessage.Refused({ message: describeError(error) }),
          }),
        ),
    ),
  )
}

/** The panel's tabs, in the bell's words. */
const viewTabs: ReadonlyArray<readonly [PanelView, string]> = [
  ['all', 'All'],
  ['needs-action', 'Needs action'],
]

const styles = {
  row: css.class({
    display: 'grid',
    gap: 1,
    paddingBlock: 1.5,
    paddingInline: 2,
    overflowWrap: 'anywhere',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  /**
   * Two lines: the mark and the title, then what the row asks of a person and how old it is. The mark has a column of its
   * own, so the line below starts where the title does (Linear's inbox rows).
   */
  head: css.class({ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', alignItems: 'center', columnGap: 1, rowGap: 0.25 }),
  title: css.class({ fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  /** A title that opens its thread: the row's own words, no link colour, underlined on hover (Linear's inbox rows). */
  titleLink: css.class({
    padding: 0,
    border: 'none',
    background: 'transparent',
    color: 'fg',
    textAlign: 'start',
    font: 'inherit',
    fontWeight: 'medium',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
    phone: { minHeight: '44px' },
  }),
  /** An ask's lead: the unread dot, then who asks, as one column the title and the line below start after. */
  lead: css.class({ display: 'inline-flex', alignItems: 'center', gap: 1 }),
  /** Who asks, at the identity tiles' 20 px. */
  avatar: css.class({ flex: 'none', width: '20px', height: '20px' }),
  /** One dot leads an ask: unread, or still waiting on the person, in the waiting colour (Linear's inbox status dot). */
  waiting: css.class({ backgroundColor: 'warning' }),
  /** The title and its count of asks, on one line that wraps under a long title. */
  titleLine: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, rowGap: 0.25, minWidth: 0 }),
  /** A question asked again in the same thread: one row, a small count beside the question (GitHub's and Linear's counters). */
  repeats: css.class({
    flex: 'none',
    paddingInline: 0.75,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: '2xs',
    fontWeight: 'medium',
    lineHeight: 'normal',
    fontVariantNumeric: 'tabular-nums',
  }),
  /** The row's own record once answered here: where its chips were, muted, as the transcript records it. */
  settled: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  settledCheck: css.class({ color: 'success-ink' }),
  /** The read row keeps the dot's place, so the avatar never moves when a row is read. */
  read: css.class({ visibility: 'hidden' }),
  meta: css.class({ gridColumn: '2', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, color: 'fg-muted', fontSize: '2xs' }),
  mark: css.class({ flex: '0 0 auto', inlineSize: '6px', blockSize: '6px', borderRadius: 'round' }),
  separator: css.class({ color: 'fg-subtle' }),
  // A question's choices, answered in place: small labelled buttons under the title, where the body would be.
  choices: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 1 }),
  /**
   * Skip follows the last chip (Slack's actions block): the run card's quiet outlined button beside the choices, not at the
   * row's far edge. Over the ghost recipe's transparent border, whichever atom the stylesheet writes last: `:is()` adds the
   * weight.
   */
  skip: css.class({ alignSelf: 'center', flexShrink: 0, color: 'fg-muted', '&:is(:enabled, :disabled)': { borderColor: 'border' } }),
  age: css.class({ color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  /** Who asks ("codex asked you"): a fact in the meta line, muted like the rest of it, never a link's colour. */
  reason: css.class({ color: 'fg-muted' }),
  /**
   * The evidence a row carries: it wraps inside the row, and past a few lines it scrolls in its own block, never with
   * the page (`apps/web/DESIGN.md`, "Phone" 4). `overscroll-behavior: contain` is what keeps `End` and `Home` inside it.
   *
   * A block that overflows is a scroll region the browser hands a tab stop to — and one that fits is skipped, which is
   * exactly the rule this row wants: a short row adds nothing to tab order but its decisions. A stop is only usable when
   * it is named, so the well is a `group` labelled by its row's title (`partId` and the view below): a reader hears which
   * notification they are in before they scroll it. The reading keys move the evidence alone; no key decides anything,
   * because the two buttons the row carries stay the only way to answer it.
   */
  evidence: css.class({
    margin: 0,
    color: 'fg-muted',
    fontSize: 'sm',
    maxHeight: '128px',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    overflowWrap: 'anywhere',
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  touch: css.class({ phone: { minHeight: '44px', minWidth: '44px' } }),
}

/**
 * The one id a row's parts share: an inbox id is data (it may hold anything a producer chose), so it is folded into the
 * characters an HTML id allows before the well can name the title it belongs to.
 */
const partId = (item: InboxItem, part: string) => `inbox-${part}-${item.id.replace(/[^\w-]/gu, '-')}`

/**
 * What a row asks of the person reading it: one word, taken from the kind, never from `needsYou` — a failed run needs
 * them too, and calling it "Needs you" would lose the one thing they must know about it.
 */
const stateLabels = {
  needsApproval: 'Needs you',
  failed: 'Failed',
  mentioned: 'Mentioned you',
  replied: 'Replied',
  finished: 'Finished',
  notification: 'Notification',
} satisfies Record<InboxItem['kind'], string>

/**
 * Who asks, avatar-sized (the identity tiles' 20 px): their maker's mark when they have one, else their identity tile.
 */
const askerMark = <M>(h: Html.H<M>, actor: string) => {
  const brand = BrandMarks.of({ agent: actor })
  if (brand !== null) return h.span.class(BrandMarks.classes[brand], styles.avatar).attr('aria-hidden', 'true').attr('data-maker', brand)
  const identity = Identity.of(actor)
  return h.span.class(identity.className).attr('aria-hidden', 'true').children(actor.slice(0, 1))
}

/** The mark's colour, one per state: the accent for what waits on a person, the status inks for an outcome. */
const marks = {
  needsApproval: css.class({ backgroundColor: 'accent' }),
  failed: css.class({ backgroundColor: 'danger' }),
  mentioned: css.class({ backgroundColor: 'accent' }),
  replied: css.class({ backgroundColor: 'accent' }),
  finished: css.class({ backgroundColor: 'success' }),
  notification: css.class({ backgroundColor: 'fg-subtle' }),
} satisfies Record<InboxItem['kind'], string>

/** The button each declared style draws with: the producer's intent, never the surface's guess. */
const decisionButtons = {
  primary: buttonClasses.primarySm,
  secondary: buttonClasses.secondarySm,
  danger: buttonClasses.danger,
} satisfies Record<'primary' | 'secondary' | 'danger', string>

/** The word's ink: the state's colour, so the two cues agree. */
const stateTones = {
  needsApproval: css.class({ color: 'accent-ink', fontWeight: 'medium' }),
  failed: css.class({ color: 'danger-ink', fontWeight: 'medium' }),
  mentioned: css.class({ color: 'accent-ink', fontWeight: 'medium' }),
  replied: css.class({ color: 'accent-ink', fontWeight: 'medium' }),
  finished: css.class({ color: 'success-ink', fontWeight: 'medium' }),
  notification: css.class({ color: 'fg-muted', fontWeight: 'medium' }),
} satisfies Record<InboxItem['kind'], string>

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
   * `error` is a read that failed and `refusal` a decision the kernel refused: only the first replaces the inbox,
   * because a refused decision still leaves rows to decide.
   */
  model: Schema.Struct({
    items: Schema.Array(InboxItem),
    busy: Schema.Boolean,
    loaded: Schema.Boolean,
    notice: Schema.String,
    refusal: Schema.String,
    error: Schema.String,
    /** The asks answered or skipped here: each keeps its row, its status in place of its chips, until the page closes. */
    settled: Schema.Array(Schema.Struct({ item: Schema.String, status: Schema.String })),
    view: PanelView,
    /** The rows' writers' pictures from the last read, by `ProfilePictures.keyOf`; a row without one keeps its dot. */
    faces: Schema.Record(Schema.String, Schema.String),
  }),
  message: InboxMessage,
  events: IslandEvents,
})

export const NotificationInboxNoDeps = Definition.make({
  init: $ =>
    $.set({ items: [], busy: false, loaded: false, notice: '', refusal: '', error: '', settled: [], view: 'all', faces: {} }).run(Load.make({ view: 'all' })),
  update: {
    Changed: $ => $.run(Load.make({ view: $.model.view })),
    Viewed: ($, { view }) => ($.model.view === view ? $ : $.evolve({ view, items: [], loaded: false, error: '' }).run(Load.make({ view }))),
    Loaded: ($, { items }) => $.evolve({ items: keepSettled({ previous: $.model.items, next: items, settled: $.model.settled }), loaded: true, error: '' }),
    LoadFailed: ($, { message }) => $.evolve({ loaded: true, error: message }),
    Chose: ($, { item, action }) => {
      if ($.model.busy) return $.evolve({})
      const selected = $.model.items.find(candidate => candidate.id === item)
      const call = selected === undefined ? undefined : InboxActions.call(selected, action, WallClock.currentTimeMillis())
      if (call === undefined) return $.run(Load.make({ view: $.model.view }))
      const notice = action === 'approve' ? 'Approved.' : action === 'deny' ? 'Denied.' : 'Action complete.'
      return $.evolve({ busy: true, notice: '', refusal: '' }).run(Decide.make({ ...call, notice }))
    },
    Answered: ($, { item, index }) => {
      if ($.model.busy) return $.evolve({})
      const answer = $.model.items.find(candidate => candidate.id === item)?.answers?.[index]
      if (answer === undefined) return $.run(Load.make({ view: $.model.view }))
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
    OpenedThread: ($, { item, intent }) => {
      const row = $.model.items.find(candidate => candidate.id === item)
      if (row === undefined || row.thread === null) return $.evolve({})
      const where = intent ?? 'current'
      const opened = IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId: row.thread } }, where))
      // A comment's row opens at its discussion; the reveal names the focused thread's row, so only this tab reveals.
      return where === 'current' ? $.emit(opened, ...revealOf(row.anchor)) : $.emit(opened)
    },
    ChoseAnswer: ($, { item, index }) => {
      if ($.model.busy) return $.evolve({})
      const choice = $.model.items.find(candidate => candidate.id === item)?.choices?.[index]
      if (choice === undefined) return $.run(Load.make({ view: $.model.view }))
      return $.evolve({ busy: true, notice: '', refusal: '', settled: [...$.model.settled, { item, status: `Answered · ${choice.label}` }] }).run(
        RunAnswer.make({ operation: choice.command, input: choice.input, notice: '' }),
      )
    },
    Decided: ($, { notice }) => $.evolve({ notice, busy: false }).run(Load.make({ view: $.model.view })),
    // The answer in flight did not land: its row asks again (one decision runs at a time, so it is the last settled).
    Refused: ($, { message }) => $.evolve({ refusal: message, busy: false, settled: $.model.settled.slice(0, -1) }).run(Load.make({ view: $.model.view })),
    // Each read is the whole answer for the people shown: a picture removed since the last one goes.
    Faces: ($, { pictures }) => $.evolve({ faces: pictures }),
  },
  subscriptions: ({ model }) => [
    Subscription.make('notification-inbox', 'unread', () =>
      unreadInbox.pipe(
        Stream.map(() => InboxMessage.Changed()),
        Stream.catch(error => Stream.succeed(InboxMessage.LoadFailed({ message: describeError(error) }))),
      ),
    ),
    // The writers' faces, read again when the rows name other people or a picture may have changed (M37).
    writersOf(model.items).length !== 0 && ProfilePictures.watch(writersOf(model.items), pictures => InboxMessage.Faces({ pictures })),
  ],
  view: (h, model) => {
    const now = WallClock.currentTimeMillis()
    const drawn = RepeatedAsks.fold(model.items)
    const statusOf = (item: InboxItem) => model.settled.find(each => each.item === item.id)?.status
    /** The read that broke and the one way back: the inbox is unread, never empty. */
    const failedRead = () =>
      model.error === ''
        ? undefined
        : [
            PanelParts.error(h, { message: model.error }),
            h.div.class(styles.actions).children(
              Button(h, { props: { type: 'button' }, onPress: InboxMessage.Changed() })
                .attr('data-part', 'retry')
                .class(buttonClasses.secondarySm, styles.touch)
                .children('Retry'),
            ),
          ]

    /** The read still in flight: what the panel has to show is that it is waiting. */
    const waitingForRows = () =>
      model.error !== '' || model.loaded ? undefined : h.div.attr('data-part', 'loading').children(PanelParts.loading(h, { label: 'Loading…', rows: 3 }))

    /** Every row read, and nothing in it. Loading, a failed read and an empty inbox are exclusive. */
    const noRows = () =>
      model.error !== '' || !model.loaded || model.items.length > 0
        ? undefined
        : h.div
            .attr('id', 'inbox-empty')
            .children(
              PanelParts.empty(
                h,
                model.view === 'needs-action'
                  ? { icon: panelIcons.inbox, title: 'Nothing needs you.', text: 'Approvals and questions that wait on you land here.' }
                  : { icon: panelIcons.inbox, title: 'No unread notifications.', text: 'Approvals, failures and mentions that wait for you land here.' },
              ),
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

    /** One row: what it asks of a person, the evidence it carries, and the decisions its producer declared. */
    const rows = () =>
      h.ul
        .class(panelClasses.list)
        .onMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
        .children(
          drawn.map(({ item, repeats, firstAt }) => {
            const status = statusOf(item)
            const actions = status === undefined ? InboxActions.oneClick(item, now) : []
            const answers = status === undefined ? (item.answers ?? []) : []
            const waits = status === undefined && item.kind === 'needsApproval' && item.resolvedAt === null
            const writer = writerOf(item)
            const picture = writer === undefined ? undefined : model.faces[ProfilePictures.keyOf(writer)]
            return h.li
              .key(item.id)
              .attr('data-inbox-item', item.id)
              .attr('tabindex', item.thread === null ? '0' : undefined)
              .attr('data-inbox-row-focus', item.thread === null ? '' : undefined)
              .attr('data-inbox-state', item.kind)
              .class(styles.row)
              .children(
                h.div
                  .attr('data-part', 'head')
                  .class(styles.head)
                  .children(
                    item.actor === undefined && picture === undefined
                      ? h.span.attr('data-part', 'mark').attr('aria-hidden', 'true').class(styles.mark).class(marks[item.kind])
                      : // An ask leads with the unread dot and who asks (Linear's inbox, GitHub's notification rows); a
                        // mention or a reply with who wrote it, once their picture is read (M37).
                        h.span
                          .attr('data-part', 'lead')
                          .class(styles.lead)
                          .children(
                            h.span
                              .attr('data-part', 'unread')
                              .attr('data-dot', waits ? 'waiting' : item.status === 'unread' && status === undefined ? 'unread' : 'read')
                              .attr('aria-hidden', 'true')
                              .class(
                                styles.mark,
                                waits ? styles.waiting : marks[item.kind],
                                (item.status === 'unread' && status === undefined) || waits ? false : styles.read,
                              ),
                            item.actor === undefined
                              ? ProfilePictures.face(h, picture)
                              : askerMark(h, item.actor).attr('data-part', 'avatar').attr('data-actor', item.actor),
                          ),
                    h.span.class(styles.titleLine).children(
                      item.thread === null
                        ? h.span
                            .attr('id', partId(item, 'title'))
                            .attr('data-part', 'title')
                            .class(styles.title)
                            .children(...InlineMarkdown(h, item.title))
                        : Link.on(h.button.attr('type', 'button'), {
                            as: 'button',
                            activate: intent => InboxMessage.OpenedThread({ item: item.id, intent }),
                          })
                            .attr('id', partId(item, 'title'))
                            .attr('data-part', 'title')
                            .attr('data-inbox-row-focus', '')
                            .attr('data-tip', item.threadTitle === undefined ? 'Open the thread' : `Open ${item.threadTitle}`)
                            .class(styles.title, styles.titleLink)
                            .children(...InlineMarkdown(h, item.title)),
                      repeats === 1
                        ? []
                        : h.span
                            .attr('data-part', 'repeats')
                            .attr('data-tip', `Asked ${repeats} times, first ${TextKit.age({ now, at: firstAt, style: 'row' })} ago`)
                            .attr('aria-label', `Asked ${repeats} times`)
                            .class(styles.repeats)
                            .children(`${repeats} asks`),
                    ),
                    h.div
                      .attr('data-part', 'meta')
                      .class(styles.meta)
                      .children(
                        // An ask names where it waits, then who asks: "Docs style · codex asked you · 2m".
                        item.threadTitle === undefined ? [] : [h.span.attr('data-part', 'thread').children(item.threadTitle), separator(h)],
                        item.reason === undefined
                          ? h.span.attr('data-part', 'state').class(stateTones[item.kind]).children(stateLabels[item.kind])
                          : h.span.attr('data-part', 'reason').class(styles.reason).children(item.reason),
                        item.reason === undefined ? [] : [separator(h)],
                        h.span
                          .attr('data-part', 'age')
                          .class(styles.age)
                          .attr('data-tip', TextKit.timestamp({ at: item.createdAt }))
                          .children(TextKit.age({ now, at: item.createdAt, style: 'row' })),
                      ),
                  ),
                // An ask's row is its question: the body under it would say the question again and list its choices as text,
                // so the row draws the choices one press answers, or nothing.
                item.reason !== undefined
                  ? status !== undefined
                    ? h.p
                        .attr('data-part', 'settled')
                        .attr('role', 'status')
                        .class(styles.settled)
                        .children(h.span.attr('aria-hidden', 'true').class(styles.settledCheck).children('✓ '), status)
                    : (item.choices ?? []).length === 0
                      ? []
                      : h.div
                          .attr('data-part', 'choices')
                          .attr('role', 'group')
                          .attr('aria-label', 'Answer')
                          .class(styles.choices)
                          .children(
                            (item.choices ?? []).map((choice, index) =>
                              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: InboxMessage.ChoseAnswer({ item: item.id, index }) })
                                .key(`choice-${index}`)
                                .attr('data-choice', choice.label)
                                // The chip names its answer: no tooltip to repeat it (it hid the next row); a reader hears the verb.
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
                            // The quiet answers (Skip) end the chip row, never on a line of their own.
                            answers.map((answer, index) => answerButton(item, answer, index)),
                          )
                  : // The evidence is a scroll well of its own, named by the row it belongs to: a reader tabbing through a
                    // phone's inbox hears which notification they are reading before they scroll it.
                    h.p
                      .attr('data-part', 'evidence')
                      .attr('role', 'group')
                      .attr('aria-labelledby', partId(item, 'title'))
                      .class(styles.evidence)
                      .children(bodyFor(item, [...actions, ...answers])),
                // Only the decisions the row carries as data: a surface never invents an answer for it.
                actions.length === 0
                  ? []
                  : h.div
                      .attr('data-part', 'actions')
                      .class(styles.actions)
                      .children(
                        actions.map(action =>
                          Button(h, {
                            props: { type: 'button', disabled: model.busy },
                            onPress: InboxMessage.Chose({ item: item.id, action: action.id }),
                          })
                            .key(action.id)
                            .attr('data-decision', action.id)
                            .attr('data-decision-style', action.style)
                            .class(decisionButtons[action.style], styles.touch)
                            .children(action.label),
                        ),
                      ),
                // The answers the tool the run waits on declares (Open, Skip), in place of a decision: each a bordered button, so a
                // quiet one never reads as plain text.
                answers.length === 0 || (item.reason !== undefined && (item.choices ?? []).length > 0)
                  ? []
                  : h.div
                      .attr('data-part', 'answers')
                      .class(styles.actions)
                      .children(answers.map((answer, index) => answerButton(item, answer, index))),
              )
          }),
        )
    return h.section
      .attr('id', 'notification-inbox')
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Notifications',
          count: model.loaded && model.error === '' ? drawn.filter(row => statusOf(row.item) === undefined).length : undefined,
        }),
        // The bell's two views a phone needs (its bar's Inbox opens this panel): every unread row, or the asks alone.
        h.div
          .class(tabStrip.list)
          .attr('role', 'tablist')
          .attr('aria-label', 'Show')
          .children(
            ...viewTabs.map(([view, label]) =>
              h.button
                .key(view)
                .attr('type', 'button')
                .attr('role', 'tab')
                .attr('aria-selected', String(model.view === view))
                .attr('data-inbox-view', view)
                .class(tabStrip.tab)
                .on('click', InboxMessage.Viewed({ view }))
                .children(label),
            ),
          ),
        model.notice === '' ? [] : h.p.attr('role', 'status').class(panelClasses.notice).children(model.notice),
        // A decision the kernel refused leaves the rows in place: it is not a read that failed.
        model.refusal === '' ? [] : PanelParts.error(h, { message: model.refusal }),
        failedRead() ?? waitingForRows() ?? noRows() ?? rows(),
      )
  },
})

/** Notifications on Effect UI: its Commands read the inbox, decide one row and run a row's declared answer through the page's connection. */
export const NotificationInbox = NotificationInboxNoDeps.pipe(Component.provide([Load.layer, Decide.layer, RunAnswer.layer]))

export const NotificationInboxEvents = IslandEvents

export default { component: NotificationInbox, events: NotificationInboxEvents } satisfies IslandModule
