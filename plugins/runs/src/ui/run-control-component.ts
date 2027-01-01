import { Component, Mount, Subscription, UiSchema, View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { RunWaits } from '../contracts.ts'
import { RunReason } from '../run-control.ts'
import { Clock, Effect, Schedule, Schema, Stream } from 'effect'
import { classes, inlineError, srOnly } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { fleetHostOf } from '@notrecode/web-plugin/fleet-link'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { askCard, askChoice, AskNumbers } from '@notrecode/web-plugin/ask-card'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { compactAge } from '@notrecode/web-plugin/compact-age'
import { ApprovalQuestions, approvalButtons } from '@notrecode/runtime-contracts/approval-buttons'
import { pageApprovalViews } from '@notrecode/web-plugin/approval-views'
import { type PreviewLine, ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { pageSlots, pageToolViews } from '@notrecode/web-plugin/page-sources'
import { registryVersions } from '@notrecode/web-plugin/slot-items'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { RunControlFacts, runControlChannels, type WaitingQuestion } from '@notrecode/web-plugin/run-control'
import { composerAnswers } from '@notrecode/web-plugin/composer-answers'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { longValue, shortFirst } from './long-value.ts'
import { PageLooks } from '@notrecode/web-plugin/page-looks'

/** What the run control part calls only once the card is drawn: a held run's buttons, and the name on a receipt. */
export { CardCalls } from './card-calls.ts'

/**
 * The run control's card as an Effect UI component (`plans/30-effect-ui.md`, 3b.4): the approval a run is
 * parked on, with Reject and Approve, and the line a failed run leaves. The thread panel keeps the run's state and
 * publishes it on the tab's own channel (`run-control-facts.ts`); the card draws it and reports the answer chosen.
 */

const RunControlProps = Schema.Struct({
  /** The layout's panel id: the channel the thread panel publishes this tab's run on. */
  panel: Schema.String,
})

/** The words before the name: a lost race says so, everyone else reads the receipt. */
const decidedWords = {
  approve: { race: 'Already approved', receipt: 'Approved' },
  reject: { race: 'Already rejected', receipt: 'Rejected' },
  answer: { race: 'Already answered', receipt: 'Answered' },
  skip: { race: 'Already skipped', receipt: 'Skipped' },
} as const

export const RunControlMessage = UiSchema.TaggedEnum({
  Received: { facts: RunControlFacts },
  /** The tab's answer channel moved (`composerAnswers`). */
  ComposerAnswered: { custom: Schema.String, sent: Schema.Number, typing: Schema.Boolean },
  ClickedApprove: {},
  ClickedApproveForThread: {},
  ClickedReject: {},
  /** The reason field under Reject: what the agent reads when the call is turned down. */
  TypedReason: { value: Schema.String },
  ClickedRetry: {},
  ClickedAction: {},
  ClickedRetryNow: {},
  ClickedStop: {},
  ClickedCopyHeld: {},
  ClickedTrustHeld: {},
  /** One of the answers the waiting tool declares (`ApprovalView`), by its place in `declared`. */
  ClickedDeclared: { index: Schema.Int },
  /** A choice of the question the run waits on: a single choice answers at once, a multi-select one toggles. */
  ClickedChoice: { label: Schema.String },
  /** A number key: the choice in that place, from 0. */
  PressedNumber: { index: Schema.Number },
  /** A number key on the stacked answers (`approval-list` look): the answer in that place, the primary one first, from 0. */
  PressedAnswer: { index: Schema.Number },
  /** Send: the picked choices answer the question. */
  ClickedSend: {},
  /** A second passed while a wait counts down: the line says the new time left. */
  Ticked: { now: Schema.Number },
  /** A plugin registered UI: a `ToolView` loaded after the card drew rereads the waiting call. */
  RegistryChanged: { version: Schema.Number },
})

/**
 * The answer the person chose (the thread panel sends it with the approval key it holds), Retry on a failed run, or
 * Retry now and Stop on a run waiting out a rate limit.
 */
export const RunControlEvents = UiSchema.TaggedEnum({
  Approve: {},
  ApproveForThread: {},
  /** `reason`: the person's words for the agent, `''` when they typed none. */
  Reject: { reason: Schema.String },
  Retry: {},
  RunAction: {},
  RetryNow: {},
  Stop: {},
  /** Copy command on a held run: the page's host writes the clipboard. */
  CopyHeld: {},
  /** Trust project on a held run: the page's host asks the person first, in the page dialog. */
  TrustHeld: {},
  /** A declared answer pressed: the host runs its command with its input. */
  Declared: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  /** The question the run waits on, answered in the card (`questions.answer`). */
  AnsweredQuestion: { selected: Schema.Array(Schema.String), custom: Schema.String },
})

/** The facts the thread panel publishes and the clock a countdown reads. */
/**
 * One answer the plugin that parks a run on its tool declared (`ApprovalView`), drawn in place of Approve and Reject:
 * its words, how it sits in the row, and what the press runs (`page.*` or an operation id) with the run filled in.
 */
const DeclaredAnswer = Schema.Struct({
  label: Schema.String,
  command: Schema.String,
  input: Schema.Record(Schema.String, Schema.Json),
  primary: Schema.Boolean,
  quiet: Schema.Boolean,
  /** What the press leads to, as the button's tooltip ("The agent continues without an answer"). */
  hint: Schema.String,
  /** The label beside an in-place question (a secondary link); empty keeps `label`. */
  formLabel: Schema.String,
})
type DeclaredAnswer = typeof DeclaredAnswer.Type

const RunControlModel = Schema.Struct({
  ...RunControlFacts.fields,
  /** The answers the waiting tool's `ApprovalView` declares, filled from the run; null keeps Approve and Reject. */
  declared: Schema.NullOr(Schema.Array(DeclaredAnswer)),
  now: Schema.Number,
  /** The choices picked for the question the run waits on: this card's own draft. */
  picked: Schema.Array(Schema.String),
  /** The answer this card sent for the question ("Concise"), drawn pressed and as "Answered · Concise"; `''` before. */
  sent: Schema.String,
  /** The composer's last send as the answer this card took (`composerAnswers`): a later one answers with the picks. */
  answerSent: Schema.Number,
  /** The composer's field holds words while it answers: a send answers with them, so the choices step back. */
  composerTyping: Schema.Boolean,
  /** The page registry version the approval reading used (`ToolView.approval`). */
  registry: Schema.Number,
  /** Why the person turns the call down, typed under the answers: Reject sends it to the agent (Orca's deny with words). */
  rejectReason: Schema.String,
  /** The reason field is open: under the `approval-list` look it waits for a first Reject, the other looks always show it. */
  reasonOpen: Schema.Boolean,
  /** The page wears the `approval-list` look (`web.looks`): the answers stack primary first with keys, the reason waits. */
  listed: Schema.Boolean,
})

/** Explained and counting down: the wait the card ticks once a second for (`RunWaits.line`). */
/** The answers the waiting tool declares, filled with this run and its thread; null when it declares none. */
const declaredOf = (facts: RunControlFacts): ReadonlyArray<DeclaredAnswer> | null =>
  facts.pendingApproval === null
    ? null
    : (approvalButtons({ views: pageApprovalViews.views(), tool: facts.pendingApproval.request?.tool, runId: facts.runId, threadId: facts.threadId })?.map(
        button => ({
          label: button.label,
          command: button.command,
          input: button.input,
          primary: button.primary,
          quiet: button.quiet,
          hint: button.hint ?? '',
          formLabel: button.formLabel ?? '',
        }),
      ) ?? null)

/** The why of an ask that opens as the title does ("codex wants to run shell — …"); `null` for any other reason, which is shown whole. */
const afterAsk = (reason: string): string | null => {
  const dash = reason.indexOf(' — ')
  return dash !== -1 && reason.slice(0, dash).includes(' wants to run ') ? reason.slice(dash + 3) : null
}

/**
 * The command a CLI's ask names in the sentence it parked with (`codex wants to run shell — $ ls · in /work` → `ls`), or
 * `null` when the sentence names none: the wait never stores the call's arguments.
 */
const commandOfReason = (reason: string): string | null => {
  const asked = afterAsk(reason)
  if (asked === null || !asked.startsWith('$ ')) return null
  const rest = asked.slice(2)
  const where = rest.lastIndexOf(' · in ')
  return where === -1 ? rest : rest.slice(0, where)
}

const countingDown = (facts: typeof RunControlModel.Type): boolean =>
  facts.state === 'waiting' && facts.pendingWait?.reason !== undefined && facts.pendingWait.until !== null

const ticks = Stream.fromSchedule(Schedule.spaced('1 second')).pipe(
  Stream.mapEffect(() => Clock.currentTimeMillis),
  Stream.map(now => RunControlMessage.Ticked({ now })),
)

const minuteTicks = Stream.fromSchedule(Schedule.spaced('1 minute')).pipe(
  Stream.mapEffect(() => Clock.currentTimeMillis),
  Stream.map(now => RunControlMessage.Ticked({ now })),
)

// YumCSS only folds private constants. The phone test extracts this module rather than importing its styles.
const answersRow = {
  display: 'flex',
  flexDirection: 'row',
  justifyContent: 'flex-end',
  gap: 1,
  marginTop: 0.5,
  // On a phone Reject and Allow once share the first row, each half the card, as Orca's phone approval does (owner,
  // 2026-12-16): two halves of a 356 px card are wide targets, not the two small buttons a thumb confused, and the
  // decision sits under one thumb without a reach down the card. Allow for this thread, the rarer and wider grant, takes
  // the row under them.
  phone: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    '& > [id$="approve-thread"]': { gridColumn: '1 / -1', order: 1 },
  },
} as const
/** The phone seat of one answer: the shared button recipe lifts every size to 44 px, and the finger needs it here too. */
const answerSeat = { phone: { minHeight: 'tap', minWidth: 'tap', width: '100%' } } as const

/**
 * A question wait's answers (Answer or Open in Questions, then Skip): no write to guard, so on a phone they share one
 * row, the main one first, each half the card and 44 px tall, as GitHub's and Slack's mobile prompts put them.
 */
const declaredRow = { display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 1, marginTop: 0.5 } as const
const declaredSeat = { phone: { flex: '1 1 0', minHeight: 'tap', minWidth: 'tap' } } as const
/** A held run's ways out on a phone: the main one takes a row of its own, the others share the one under it. */
const heldMainSeat = { phone: { flex: '1 1 100%', minHeight: 'tap', minWidth: 'tap' } } as const

const detailsFold = (h: Html.H<typeof RunControlMessage.Type>, ...content: ReadonlyArray<View.Content<typeof RunControlMessage.Type>>) =>
  h.details
    .class(styles.more)
    .attr('data-part', 'run-details')
    .children(h.summary.class(styles.moreToggle).children('Details'), ...content)

const styles = {
  // A failed run's line is the last thing above the composer: it keeps its own row and its own space under it, so it
  // cannot read as colliding with the composer's plan-mode bar (QA 2026-11-28 item 4).
  runControl: css.class({ marginTop: 1.5, marginBottom: 1.5, _empty: { display: 'none' }, phone: { marginBottom: 2 } }),
  // Claude Code's and DSH's approval: one quiet card, the action first, then what changes, then the answers. No tone
  // stripe: the timeline row above already says it waits, and the risk phrase carries the one warning colour.
  // A decision card keeps its answers in sight (DESIGN.md, "A sheet holds the scroll"; Vercel's and GitHub's dialogs put
  // a scrolling body over a fixed footer, and our own clean-up dialog does the same): the copy takes the room the card
  // allows (`approvalOne`, `approvalSeveral`), the answers the row under it. A card that fits is shorter than that room
  // and reads as before.
  approval: css.class({
    boxSizing: 'border-box',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    minWidth: 0,
    maxWidth: '100%',
    overflowWrap: 'anywhere',
    gap: 1,
    overflow: 'hidden',
    paddingBlock: 1.5,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
  }),
  // Several calls behind one answer: the title and what the calls do stay above the scroller, with the answers below it.
  // An approval takes 52 % of the window, and on a phone 65 % of the visible height (`--app-height` while the keyboard is
  // up), so a long command's sentence shows whole; a question keeps the 40 % of the request box (`askCard`). On a short
  // phone the header, the message box and the tab bar keep 15rem first, so the message box stays whole under the card.
  approvalOne: css.class({
    maxHeight: '52dvh',
    phone: { maxHeight: 'min(calc(var(--app-height, 100dvh) * 0.65), calc(var(--app-height, 100dvh) - 15rem))' },
    gridTemplateRows: 'minmax(0, 1fr) auto auto',
  }),
  approvalSeveral: css.class({
    maxHeight: '52dvh',
    phone: { maxHeight: 'min(calc(var(--app-height, 100dvh) * 0.65), calc(var(--app-height, 100dvh) - 15rem))' },
    gridTemplateRows: 'auto minmax(0, 1fr) auto auto',
  }),
  /** The title and the effects share a line while both fit it. */
  severalHead: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    columnGap: 1,
    rowGap: 0.25,
    minWidth: 0,
  }),
  effects: css.class({ margin: 0, fontSize: 'xs', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  /**
   * What a card says, which scrolls inside it: the row above the answers is the only part that gives way. A Tab stop of
   * its own, since a browser does not make a scroller one (Safari never does): a keyboard reaches what the card cannot
   * show, and the card's ⌘/Ctrl+Enter still answers from there. The ring is drawn inside, where the card's own edge does
   * not cut it.
   */
  approvalBody: css.class({
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    $raw: { containerType: 'scroll-state' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  /** The card's copy at the spacing it had as the card's own children: the body is not a second box, only its scroller. */
  approvalCopy: css.class({ display: 'grid', gap: 1, minWidth: 0 }),
  // The cue follows the body and disappears at the last line.
  approvalCut: css.class({
    position: 'sticky',
    bottom: '0px',
    zIndex: 1,
    height: '0px',
    pointerEvents: 'none',
    visibility: 'hidden',
    '&::before': {
      content: '"Scroll for more ↓"',
      position: 'absolute',
      insetInline: 0,
      bottom: '0px',
      textAlign: 'center',
      color: 'fg-muted',
      fontSize: 'xs',
      backgroundColor: 'bg-raised',
    },
    '@supports (container-type: scroll-state)': { visibility: 'visible' },
    '@container not scroll-state(scrollable: bottom)': { visibility: 'hidden' },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  title: css.class({ flex: '1 1 auto', minWidth: 0, margin: 0, fontWeight: 'medium', overflowWrap: 'anywhere' }),
  // The block under the title reads the call whole (the command, the arguments, the patch) and scrolls with the rest, so
  // the title keeps to two lines there: with the card capped, a long command in the title alone filled all of a phone's
  // visible part and hid the block. A card with no such block keeps its title whole.
  titleCut: css.class({ display: '-webkit-box', overflow: 'hidden', $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' } }),
  // The target keeps the title's line: a mono run of the file or command, wrapping anywhere on a phone.
  target: css.class({ fontFamily: 'mono', fontSize: 'sm', fontWeight: 'normal', overflowWrap: 'anywhere' }),
  risk: css.class({ flex: 'none', fontSize: 'xs', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  // The warning colour marks what one call does beyond the others of its kind; what they all do reads quiet.
  warns: css.class({ color: 'warning-ink' }),
  quiet: css.class({ color: 'fg-muted' }),
  where: css.class({
    margin: 0,
    color: 'fg-muted',
    fontSize: 'xs',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  // Whole, over as many lines as it takes: what a yes changes is never cut.
  whereWhole: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  reaches: css.class({ margin: 0, fontSize: 'xs', overflowWrap: 'anywhere' }),
  preview: css.class({
    margin: 0,
    paddingBlock: 0.75,
    borderRadius: 'sm',
    backgroundColor: 'bg-code',
    fontFamily: 'mono',
    fontSize: 'xs',
    overflowX: 'auto',
  }),
  line: css.class({ display: 'flex', gap: 1, paddingInline: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  added: css.class({ backgroundColor: 'success-subtle' }),
  removed: css.class({ backgroundColor: 'danger-subtle' }),
  sign: css.class({ flex: 'none', width: '1ch', color: 'fg-muted', userSelect: 'none' }),
  args: css.class({
    justifySelf: 'start',
    maxWidth: '100%',
    paddingBlock: 0.25,
    paddingInline: 1,
    borderRadius: 'sm',
    backgroundColor: 'bg-code',
    fontFamily: 'mono',
    fontSize: 'sm',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  // GitHub's and Terraform's before/after: one row per thing that changes, both sides beside each other. What it becomes gets
  // the wider side, since that is what a yes decides. On a phone a row reads as one line, now → after, under its label.
  change: css.class({
    display: 'grid',
    columnGap: 2,
    rowGap: 0.75,
    fontSize: 'sm',
  }),
  changeBoth: css.class({
    gridTemplateColumns: 'fit-content(9rem) minmax(0, 2fr) minmax(0, 3fr)',
    phone: { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  // A new or removed preset has nothing on one side: one column less, and the head says so once.
  changeOneSide: css.class({ gridTemplateColumns: 'fit-content(11rem) minmax(0, 1fr)', phone: { gridTemplateColumns: 'minmax(0, 1fr)' } }),
  changeRow: css.class({ display: 'contents', phone: { display: 'block' } }),
  changeHeads: css.class({ display: 'contents', phone: { display: 'none' } }),
  changeHead: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  changeLabel: css.class({ color: 'fg-muted', phone: { display: 'block', fontSize: 'xs' } }),
  changeSide: css.class({ minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', phone: { display: 'inline' } }),
  changeNow: css.class({ color: 'fg-muted', phone: { '&:not(:last-child)::after': { content: '" → "' } } }),
  asker: css.class({ color: 'fg', fontWeight: 'medium' }),
  changeAfter: css.class({ fontWeight: 'medium' }),
  notes: css.class({ display: 'grid', gap: 0.25, margin: 0, padding: 0, listStyle: 'none', color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  // Several calls behind one answer: rows apart by a hairline, never a box each.
  calls: css.class({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', margin: 0, padding: 0, listStyle: 'none' }),
  oneCall: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    alignItems: 'baseline',
    columnGap: 1,
    paddingBlock: 0.75,
    '&:not(:first-child)': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  // The call that needs the closest look stays at the foot of the list until its own place scrolls in, under its own number.
  pinnedCall: css.class({ position: 'sticky', bottom: '0px', zIndex: 2, backgroundColor: 'bg-raised' }),
  callNumber: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  callSaid: css.class({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 0.5, minWidth: 0 }),
  // What the call does goes under a command that fills the line.
  callHead: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 1, rowGap: 0.25, minWidth: 0 }),
  callLines: css.class({ whiteSpace: 'pre-wrap' }),
  more: css.class({ justifySelf: 'start', maxWidth: '100%', width: '100%' }),
  moreToggle: css.class({ color: 'fg-muted', cursor: 'pointer', fontSize: 'xs' }),
  reason: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', whiteSpace: 'pre-line' }),
  // Claude Code's and Codex's retry line: what stopped the turn and the time left, the two ways out at its end.
  // One column no wider than the card, as `failureText`: a long command would push the buttons out of sight.
  wait: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gap: 0.25,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
  }),
  // On a phone the line and its reason read first, then the buttons at their own width: Stop never fills the card.
  waitHead: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, phone: { display: 'contents' } }),
  waitLine: css.class({
    flex: '1',
    minWidth: 0,
    margin: 0,
    display: 'flex',
    alignItems: 'baseline',
    gap: 1,
    fontVariantNumeric: 'tabular-nums',
  }),
  // On the first line of a wait that runs over two, not between them.
  waitDot: css.class({ flex: 'none', width: '7px', height: '7px', borderRadius: 'round', backgroundColor: 'warning', $raw: { translate: '0 -1px' } }),
  waitActions: css.class({ display: 'flex', gap: 1, phone: { order: 1, marginTop: 0.5 } }),
  waitDetail: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  // DSH and Linear put the way out next to the failure: the line, then Retry at its end, on its first line.
  failure: css.class({ display: 'flex', alignItems: 'baseline', gap: 1.5, phone: { flexDirection: 'column', alignItems: 'stretch' } }),
  // One column no wider than the card: a long unbroken reason (a whole CLI command line) wraps instead of widening it.
  failureText: css.class({ flex: '1', minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 0.25, overflowWrap: 'anywhere' }),
  failureGlyph: css.class({ display: 'inline-block', width: '14px', height: '14px', marginRight: 0.75, verticalAlign: '-2px', color: 'danger-ink' }),
  actions: css.class(answersRow),
  // On the message box the card scrolls inside its room: a change taller than that keeps its answers at the
  // foot of what shows. The rows fade out above them while more follow; at the end the fade lies on the empty margin.
  changeActions: css.class(answersRow, {
    position: 'sticky',
    bottom: 0,
    zIndex: 1,
    marginTop: 2,
    paddingBlock: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'bg-raised',
    '&::before': {
      content: '""',
      position: 'absolute',
      insetInline: 0,
      bottom: 'calc(100% + 1px)',
      height: '24px',
      pointerEvents: 'none',
      $raw: { backgroundImage: 'linear-gradient(to top, var(--notre-color-bg-raised), transparent)' },
    },
  }),
  rejectReason: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    height: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { height: 'tap', fontSize: 'field' },
  }),
  answer: css.class(answerSeat),
  waitAnswer: css.class({ phone: { minHeight: 'tap', minWidth: 'tap' } }),
  declaredActions: css.class(declaredRow),
  declaredAnswer: css.class(declaredSeat),
  heldMain: css.class(heldMainSeat),
  // Quieter than its neighbours by its missing edge, never by grey words: those read as a disabled button.
  heldQuiet: css.class({ phone: { ...declaredSeat.phone, '&:is(:enabled, :disabled)': { borderColor: 'border' } } }),
  // Why it waits and where: what a person decides on, so in the text colour, not in the grey of an aside.
  heldText: css.class({ margin: 0, fontSize: 'sm', overflowWrap: 'anywhere' }),
  // Beside Trust the command is the second way, and Copy takes it whole: one line, so it does not outweigh the reason.
  heldCommandLine: css.class({
    marginTop: 0.5,
    maxWidth: '100%',
    paddingBlock: 0.25,
    paddingInline: 1,
    borderRadius: 'sm',
    backgroundColor: 'bg-code',
    fontFamily: 'mono',
    fontSize: 'xs',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  // Who asked, with the agent's mark: the sidebar group and the tab dot already say it waits on the person.
  asking: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  // The answer a lost race leaves where the buttons were (Slack replaces approval buttons with "Approved by @x"): the
  // action row's height and alignment, the muted tone, no new colour.
  // A question's record reads as a line of the transcript, left-aligned like the messages around it.
  // It lands with a brief success tint that fades back (GitHub's highlighted new comment); reduced motion keeps it still.
  // A decision row (GitHub's review event): the result glyph in its own column, the question and the answer beside it,
  // and a quiet hairline on the left that keeps it findable once the tint is gone.
  record: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    columnGap: 1,
    rowGap: 0.25,
    alignItems: 'baseline',
    marginTop: 0.5,
    paddingBlock: 0.75,
    paddingInline: 1.25,
    // The physical side: the extractor still writes a logical side's colour as the bare word, not the token's variable.
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    borderRadius: 'sm',
    fontSize: 'sm',
    minWidth: 0,
    animation: 'settled 1.6s ease-out',
    '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
  }),
  recordAsked: css.class({ gridColumn: '2', margin: 0, color: 'fg-muted', overflowWrap: 'anywhere' }),
  recordLine: css.class({
    gridColumn: '2',
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.75,
    margin: 0,
    minHeight: '1.5rem',
    color: 'fg-muted',
  }),
  // The check sits on the "You answered · now" line, as in the side panel; the auto-placed column puts it after the question.
  recordGlyph: css.class({ gridColumn: '1', alignSelf: 'center', display: 'inline-flex', flex: 'none', color: 'fg-muted' }),
  recordAnswered: css.class({ color: 'success-ink' }),
  recordSep: css.class({ color: 'fg-subtle' }),
  recordAnswer: css.class({ gridColumn: '2', margin: 0, color: 'fg', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  recordAge: css.class({ color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  decided: css.class({
    display: 'flex',
    justifyContent: 'flex-end',
    alignItems: 'center',
    minHeight: '2rem',
    marginTop: 0.5,
    color: 'fg-muted',
    fontSize: 'sm',
  }),
}

/** A held run's buttons, from the main one to the quietest. */
const heldSeats = {
  main: `${buttonClasses.primarySm} ${styles.heldMain}`,
  second: `${buttonClasses.secondarySm} ${styles.declaredAnswer}`,
  quiet: `${buttonClasses.ghostSm} ${styles.heldQuiet}`,
}

/**
 * A question wait's record in the transcript once it is answered or skipped (GitHub's "approved these changes"): the
 * question muted above, "✓ You answered · now", then the answer whole on its own line. Null for an approval's receipt, which keeps its words.
 */
const questionRecord = (decided: NonNullable<(typeof RunControlModel.Type)['decided']>, now: number) => {
  if (decided.question === undefined || (decided.kind !== 'answer' && decided.kind !== 'skip')) return null
  const verb = decided.kind === 'answer' ? 'answered' : 'skipped'
  const who = decided.name === '' ? `${verb[0]?.toUpperCase()}${verb.slice(1)}` : `${decided.name} ${verb}`
  const asked =
    decided.question === '' || decided.asker === undefined || decided.asker === '' ? decided.question : `${decided.asker} asked: ${decided.question}`
  return { question: asked, who, answer: decided.answer ?? '', age: compactAge(decided.at, now) }
}

/** How one declared answer is drawn: its words, its button style and its tooltip. */
interface DeclaredLook {
  readonly label: string
  readonly style: string
  readonly tip: string | undefined
}

/** The row's order: the primary answer first, so a phone's row reads Answer then Skip, and the keyboard walks the same. */
const declaredOrder = (declared: ReadonlyArray<DeclaredAnswer>) =>
  declared.map((answer, index) => ({ answer, index })).toSorted((left, right) => Number(right.answer.primary) - Number(left.answer.primary))

/** Every registration on the page registry: a tool view that loads after the card drew redraws it. */
const registryChanges = registryVersions.pipe(Stream.map(version => RunControlMessage.RegistryChanged({ version })))

const RunControlDef = Html.component({
  name: 'RunControl',
  props: RunControlProps,
  model: RunControlModel,
  message: RunControlMessage,
  events: RunControlEvents,
})

/** An answer whose files are on their way, or failed, stays with the person: sending it would leave them behind. */
const answerWaits = (model: { readonly answerWaits?: string }) => (model.answerWaits ?? '') !== ''

/** One choice is the answer (Slack's and Linear's one-tap replies); several are picked, then sent. */
const choose = <S extends { emit(event: typeof RunControlEvents.Type): S }>(
  $: { readonly model: typeof RunControlModel.Type; set(model: typeof RunControlModel.Type): S },
  label: string,
): S => {
  const { question, picked } = $.model
  if (
    question === null ||
    !$.model.mayDecide ||
    answerWaits($.model) ||
    $.model.answering ||
    $.model.sent !== '' ||
    !question.options.some(option => option.label === label)
  )
    return $.set($.model)
  if (!question.multiSelect) return $.set({ ...$.model, sent: label }).emit(RunControlEvents.AnsweredQuestion({ selected: [label], custom: '' }))
  return $.set({ ...$.model, picked: picked.includes(label) ? picked.filter(each => each !== label) : [...picked, label] })
}

/** Puts the caret in the reason field the first Reject opened (`approval-list`), as soon as it draws. */
export const FocusRejectReason = Mount.make('FocusRejectReason', { args: {} }, (node: Element) =>
  Effect.sync(() => {
    if (node instanceof HTMLInputElement) node.focus()
    return Component.noop
  }),
)

/** One call (no batch) that may be allowed for the rest of the thread: the stacked answers offer that row too. */
const offersThreadOf = (model: typeof RunControlModel.Type) => model.pendingApproval?.request?.once !== true

/**
 * Reject with the words typed. Under the `approval-list` look the first Reject with nothing typed opens the field
 * instead, so a no can say why without the field sitting under every approval; the next Reject sends.
 */
const reject = <S extends { emit(event: typeof RunControlEvents.Type): S }>($: {
  readonly model: typeof RunControlModel.Type
  set(model: typeof RunControlModel.Type): S
}): S => {
  if ($.model.pendingApproval === null || $.model.answering) return $.set($.model)
  if ($.model.listed && !$.model.reasonOpen && $.model.rejectReason.trim() === '') return $.set({ ...$.model, reasonOpen: true })
  return $.set($.model).emit(RunControlEvents.Reject({ reason: $.model.rejectReason.trim() }))
}

export const RunControl = RunControlDef.make({
  init: $ => {
    const facts = runControlChannels.of($.props.panel).current()
    const answer = composerAnswers.of($.props.panel).current()
    return $.set({
      ...facts,
      declared: declaredOf(facts),
      now: WallClock.currentTimeMillis(),
      picked: [],
      sent: '',
      answerSent: answer.sent,
      composerTyping: answer.typing,
      registry: pageSlots.version(),
      rejectReason: '',
      reasonOpen: false,
      listed: PageLooks.wears('approval-list'),
    })
  },
  subscriptions: $ => [
    Subscription.make('facts', runControlChannels.of($.props.panel).changes.pipe(Stream.map(facts => RunControlMessage.Received({ facts })))),
    Subscription.make(
      'answer',
      composerAnswers
        .of($.props.panel)
        .changes.pipe(Stream.map(answer => RunControlMessage.ComposerAnswered({ custom: answer.custom, sent: answer.sent, typing: answer.typing }))),
    ),
    ...($.model.pendingApproval === null ? [] : [Subscription.make('registry', registryChanges)]),
    ...(countingDown($.model) ? [Subscription.make('tick', ticks)] : []),
    // A question's record says its age ("now", "4m"): it moves once a minute, never per second.
    ...($.model.decided?.at === undefined ? [] : [Subscription.make('age', minuteTicks)]),
  ],
  update: {
    // Another question (or none) starts a fresh draft; the same question keeps what the person picked.
    Received: ($, { facts }) =>
      $.set({
        ...facts,
        declared: declaredOf(facts),
        now: WallClock.currentTimeMillis(),
        picked: facts.question?.id === $.model.question?.id ? $.model.picked : [],
        // A failed answer takes its receipt back, so the choices can be pressed again.
        sent: facts.question?.id === $.model.question?.id && facts.error === '' ? $.model.sent : '',
        answerSent: $.model.answerSent,
        composerTyping: $.model.composerTyping,
        registry: $.model.registry,
        // Another approval starts with an empty reason; the same one keeps the words being typed.
        rejectReason: facts.pendingApproval?.key === $.model.pendingApproval?.key ? $.model.rejectReason : '',
        reasonOpen: facts.pendingApproval?.key === $.model.pendingApproval?.key && $.model.reasonOpen,
        listed: PageLooks.wears('approval-list'),
      }),
    RegistryChanged: ($, { version }) => $.set({ ...$.model, registry: version }),
    Ticked: ($, { now }) => $.set({ ...$.model, now }),
    ClickedAction: $ => ($.model.action === null || $.model.state !== 'failed' || $.model.answering ? $ : $.emit(RunControlEvents.RunAction())),
    ClickedRetryNow: $ => ($.model.pendingWait?.reason?.retryNow === null || $.model.answering ? $ : $.emit(RunControlEvents.RetryNow())),
    ClickedStop: $ => (($.model.pendingWait === null && $.model.held === null) || $.model.answering ? $ : $.emit(RunControlEvents.Stop())),
    ClickedCopyHeld: $ => ($.model.held === null ? $ : $.emit(RunControlEvents.CopyHeld())),
    ClickedTrustHeld: $ => ($.model.held === null || $.model.answering ? $ : $.emit(RunControlEvents.TrustHeld())),
    ClickedApprove: $ => ($.model.pendingApproval === null || $.model.answering ? $ : $.emit(RunControlEvents.Approve())),
    ClickedApproveForThread: $ => ($.model.pendingApproval === null || $.model.answering ? $ : $.emit(RunControlEvents.ApproveForThread())),
    ClickedReject: $ => reject($),
    TypedReason: ($, { value }) => $.set({ ...$.model, rejectReason: value }),
    ClickedRetry: $ => ($.model.state !== 'failed' || $.model.answering ? $ : $.emit(RunControlEvents.Retry())),
    ClickedDeclared: ($, { index }) => {
      const pressed = $.model.declared?.[index]
      return $.model.pendingApproval === null || $.model.answering || pressed === undefined
        ? $
        : $.emit(RunControlEvents.Declared({ command: pressed.command, input: pressed.input }))
    },
    ClickedChoice: ($, { label }) => choose($, label),
    PressedNumber: ($, { index }) => choose($, $.model.question?.options[index]?.label ?? ''),
    // The stacked answers read primary first: Allow, Allow for this thread when offered, then Reject.
    PressedAnswer: ($, { index }) => {
      if (!$.model.listed || $.model.pendingApproval === null || $.model.answering) return $
      const order = ['approve', ...(offersThreadOf($.model) ? ['thread'] : []), 'reject'] as const
      const picked = order[index]
      if (picked === 'approve') return $.emit(RunControlEvents.Approve())
      if (picked === 'thread') return $.emit(RunControlEvents.ApproveForThread())
      return picked === 'reject' ? reject($) : $
    },
    // One text input while a question waits: a send under the composer's Answering chip is the own words of this answer.
    ComposerAnswered: ($, { custom, sent, typing }) => {
      if (sent === $.model.answerSent) return typing === $.model.composerTyping ? $ : $.set({ ...$.model, composerTyping: typing })
      const next = { ...$.model, answerSent: sent, composerTyping: typing }
      if ($.model.question === null || answerWaits($.model) || $.model.answering || $.model.sent !== '') return $.set(next)
      return $.set({ ...next, sent: [...$.model.picked, custom.trim()].join(', ') }).emit(
        RunControlEvents.AnsweredQuestion({ selected: $.model.picked, custom }),
      )
    },
    ClickedSend: $ =>
      $.model.question === null || answerWaits($.model) || $.model.answering || $.model.sent !== '' || $.model.picked.length === 0
        ? $
        : $.set({ ...$.model, sent: $.model.picked.join(', ') }).emit(RunControlEvents.AnsweredQuestion({ selected: $.model.picked, custom: '' })),
  },
  view: (h, facts) => {
    const id = (base: string) => (facts.scope === '' ? base : `${base}--${facts.scope}`)
    // What went wrong in words, the way out under it; the error's name, the raw line and a command to run by hand fold
    // under Details (owner 2026-12-11: a red wall with `ExternalAgentFailure:` and a whole `env -u … claude -p …` in it).
    const parsed = RunReason.parse(facts.reason)
    const failure =
      facts.state === 'failed' && facts.reason !== ''
        ? [
            h.div
              .attr('id', id('run-failure'))
              .class(styles.failure)
              .children(
                h.div.class(styles.failureText).children(
                  h.p
                    .attr('id', id('run-reason'))
                    .class(inlineError)
                    .attr('role', 'alert')
                    .children(
                      h.span.class(classes(iconMasks.alert, styles.failureGlyph)).attr('aria-hidden', 'true'),
                      parsed.detail === '' ? facts.reason : parsed.detail,
                    ),
                  parsed.hint !== '' && h.p.attr('id', id('run-hint')).class(styles.waitDetail).children(parsed.hint),
                  !(parsed.name === '' && parsed.byHand.length === 0) &&
                    detailsFold(
                      h,
                      ...parsed.byHand.map((command, index) =>
                        h.code
                          .attr('id', id(index === 0 ? 'run-by-hand' : `run-by-hand-${index}`))
                          .class(styles.args)
                          .children(command),
                      ),
                      h.p.attr('id', id('run-raw')).class(styles.waitDetail).children(facts.reason),
                    ),
                ),
                h.button
                  .attr('type', 'button')
                  .attr('id', id('retry'))
                  .disabled(facts.answering)
                  .attr('aria-busy', facts.answering ? 'true' : undefined)
                  .class(`${buttonClasses.secondarySm} ${styles.answer}`)
                  .on('click', RunControlMessage.ClickedRetry())
                  .children('Retry'),
                // The failing plugin's own next step (`RunFailureAction`), beside Retry: one press calls its operation.
                ...(facts.action === null
                  ? []
                  : [
                      h.button
                        .attr('type', 'button')
                        .attr('id', id('run-action'))
                        .disabled(facts.answering)
                        .attr('aria-busy', facts.answering ? 'true' : undefined)
                        .class(`${buttonClasses.secondarySm} ${styles.answer}`)
                        .on('click', RunControlMessage.ClickedAction())
                        .children(facts.action.label),
                    ]),
              ),
          ]
        : []
    const error = facts.error === '' ? [] : [h.p.attr('id', id('run-error')).class(inlineError).attr('role', 'alert').children(facts.error)]
    // A rate limit or an outage the run waits out (owner round 52): the countdown, then Retry now and Stop.
    const reason = facts.state === 'waiting' ? facts.pendingWait?.reason : undefined
    const until = facts.pendingWait?.until ?? null
    const waitButton = (
      label: string,
      buttonId: string,
      message: typeof RunControlMessage.Type,
      seat = classes(buttonClasses.secondarySm, styles.waitAnswer),
    ) =>
      h.button
        .attr('type', 'button')
        .attr('id', id(buttonId))
        .disabled(facts.answering)
        .attr('aria-busy', facts.answering ? 'true' : undefined)
        .class(seat)
        .on('click', message)
        .children(label)
    const waitText = reason === undefined ? [] : [reason.detail, reason.hint].filter((text): text is string => text !== null && text !== '')
    const waiting =
      reason === undefined
        ? []
        : [
            h.div
              .attr('id', id('run-wait'))
              .class(styles.wait)
              .attr('data-until', until === null ? 'parked' : String(until))
              .children(
                h.div.class(styles.waitHead).children(
                  h.p
                    .attr('id', id('run-wait-line'))
                    .class(styles.waitLine)
                    .attr('role', 'status')
                    .children(h.span.class(styles.waitDot).attr('aria-hidden', 'true'), RunWaits.line({ reason, until, now: facts.now })),
                  h.div
                    .class(styles.waitActions)
                    .children(
                      ...(reason.retryNow === null ? [] : [waitButton('Retry now', 'run-retry-now', RunControlMessage.ClickedRetryNow())]),
                      waitButton('Stop turn', 'run-stop', RunControlMessage.ClickedStop()),
                    ),
                ),
                ...(waitText.length === 0
                  ? []
                  : [detailsFold(h, ...waitText.map(text => h.p.class(styles.waitDetail).children(...PanelParts.inlineCode(h, text, styles.args))))]),
              ),
          ]
    // Held back for its project's own settings: a command in that project runs it, so the card carries the command. While
    // the check is made again by itself, it asks nothing of anyone.
    const heldRun = facts.held
    const mayTrust = heldRun !== null && heldRun.needsYou && heldRun.untrusted && heldRun.project !== null && facts.mayDecide
    const held =
      heldRun === null
        ? []
        : [
            h.div
              .attr('id', id('run-held'))
              .class(styles.wait)
              .attr('data-held', heldRun.needsYou ? 'person' : 'check')
              .children(
                h.p
                  .attr('id', id('run-held-line'))
                  .class(styles.waitLine)
                  .attr('role', 'status')
                  .children(
                    h.span.class(styles.waitDot).attr('aria-hidden', 'true'),
                    !heldRun.needsYou
                      ? "Waiting: its project's settings are checked again by itself"
                      : heldRun.untrusted
                        ? 'Waits for you: project not trusted'
                        : 'Waits for you: run it in its project',
                  ),
                h.p
                  .class(styles.heldText)
                  .children(
                    !heldRun.needsYou
                      ? heldRun.why
                      : mayTrust
                        ? `${heldRun.why} Trust the project to start it here, or run the command in its folder.`
                        : `${heldRun.why} Run the command in the project folder.`,
                  ),
                ...(heldRun.project === null ? [] : [h.p.attr('id', id('run-held-project')).class(styles.heldText).children(heldRun.project)]),
                ...(heldRun.needsYou
                  ? [
                      h.pre
                        .attr('id', id('run-held-command'))
                        .attr('data-tip', mayTrust ? heldRun.command : undefined)
                        .attr('tabindex', '0')
                        .attr('aria-label', 'Command')
                        .class(mayTrust ? styles.heldCommandLine : styles.args)
                        .children(heldRun.command),
                    ]
                  : []),
                h.div.class(styles.declaredActions).children(
                  // Asks first, in the page dialog a person alone may answer: nothing is trusted by this press.
                  ...(mayTrust ? [waitButton('Trust project…', 'run-held-trust', RunControlMessage.ClickedTrustHeld(), heldSeats.main)] : []),
                  ...(heldRun.needsYou
                    ? [
                        waitButton(
                          facts.copied ? 'Copied' : 'Copy command',
                          'run-held-copy',
                          RunControlMessage.ClickedCopyHeld(),
                          mayTrust ? heldSeats.second : heldSeats.main,
                        ),
                      ]
                    : []),
                  waitButton('Stop', 'run-stop', RunControlMessage.ClickedStop(), heldSeats.quiet),
                ),
              ),
          ]
    const record = facts.decided === null ? null : questionRecord(facts.decided, facts.now)
    const decided =
      facts.decided === null
        ? []
        : record !== null
          ? [
              h.div
                .attr('id', id('run-decided'))
                .class(styles.record)
                .attr('role', 'status')
                .attr('data-decided', facts.decided.kind)
                .children(
                  ...(record.question === '' ? [] : [h.p.class(styles.recordAsked).attr('data-part', 'asked').children(record.question)]),
                  h.span
                    .class(classes(styles.recordGlyph, facts.decided.kind === 'answer' ? styles.recordAnswered : false))
                    .attr('aria-hidden', 'true')
                    .attr('data-part', 'glyph')
                    .children(h.span.class(facts.decided.kind === 'answer' ? iconMasks.check : iconMasks.close)),
                  h.p
                    .class(styles.recordLine)
                    .attr('data-part', 'decision')
                    .children(
                      h.span.attr('data-part', 'who').children(record.who),
                      ...(record.age === ''
                        ? []
                        : [h.span.class(styles.recordSep).children('·'), h.span.class(styles.recordAge).attr('data-part', 'age').children(record.age)]),
                    ),
                  ...(record.answer === '' ? [] : [h.p.class(styles.recordAnswer).attr('data-part', 'answer').children(record.answer)]),
                ),
            ]
          : [
              h.p
                .attr('id', id('run-decided'))
                .class(styles.decided)
                .attr('role', 'status')
                .children(
                  `${decidedWords[facts.decided.kind][facts.decided.race ? 'race' : 'receipt']}${facts.decided.name === '' ? '' : ` by ${facts.decided.name}`}`,
                ),
            ]
    const pending = facts.pendingApproval
    if (pending === null)
      return h.div
        .attr('id', id('run-control'))
        .class(styles.runControl)
        .children(...decided, ...held, ...waiting, ...failure, ...error)
    // D22: arguments may hold a secret, and only a decider needs them; the redaction reads like every other one. A page
    // that joined after the call was asked has no call yet, yet the wait's request says arguments exist.
    const operation = facts.call?.operation ?? pending.request?.tool ?? ''
    const cwd = pending.request?.cwd ?? null
    // A CLI's ask (`codex wants to run shell — $ ls · in /work`) names its command: a page that joined after the ask has
    // no call row, so the card previews the command from that sentence.
    const askedCommand = commandOfReason(pending.reason)
    const reading = ToolViews.approval({
      view: pageToolViews.of(operation),
      label: facts.call?.tool ?? (askedCommand === null ? (pending.request?.tool ?? 'this tool') : 'Run'),
      input: facts.call?.input ?? (askedCommand === null ? {} : { command: askedCommand }),
      cwd,
    })
    // The command or the file the call acts on leads the title, as Claude Code's prompt does; only a decider reads it (D24).
    const targetText = facts.mayDecide ? reading.target || (facts.call?.target ?? '') : ''
    // A declared wait (a question the agent asks) is not a call to read: the sentence it parked with is the title.
    const declared = facts.declared
    const hasArgs = (facts.call !== null && facts.call.summary !== '') || pending.request !== undefined
    // A preview with no change mark (another tool's arguments) keeps no empty sign column to indent every line by.
    const signed = reading.lines.some(line => line.sign !== ' ')
    const lineView = (line: PreviewLine) =>
      h.div
        .class(classes(styles.line, line.sign === '+' ? styles.added : line.sign === '-' ? styles.removed : false))
        .attr('data-sign', line.sign === ' ' ? 'context' : line.sign)
        .children(
          ...(signed
            ? [
                h.span
                  .class(styles.sign)
                  .attr('aria-hidden', 'true')
                  .children(line.sign === ' ' ? '' : line.sign),
              ]
            : []),
          h.span.children(line.text),
        )
    // Eight lines recognise the change; a long write or patch keeps the rest behind one disclosure, so the answers stay
    // on screen.
    const shownLines = reading.lines.slice(0, 8)
    const hiddenLines = reading.lines.slice(8)
    // What a yes would change, for whoever may give it: anyone else reads the call as every other viewer does.
    const change = facts.mayDecide && declared === null ? pending.request?.change : undefined
    const changeOf = ({ rows, notes, preserveRowOrder }: NonNullable<typeof change>) => {
      const shared = (side: 'now' | 'after') => (rows.length > 1 && rows.every(row => row[side] === rows[0]?.[side]) ? rows[0]?.[side] : undefined)
      const sides = [
        { side: 'now' as const, head: 'Now', look: styles.changeNow, all: shared('now') },
        { side: 'after' as const, head: 'After', look: styles.changeAfter, all: shared('after') },
      ]
      const columns = sides.filter(each => each.all === undefined)
      const until = pending.request?.until
      return [
        ...sides.flatMap(each =>
          each.all === undefined
            ? []
            : [
                h.p
                  .attr('id', id(`approval-change-${each.side}`))
                  .class(styles.where)
                  .children(`${each.head}: ${each.all}`),
              ],
        ),
        h.div
          .attr('id', id('approval-change'))
          .attr('role', 'table')
          .attr('aria-label', 'What a yes changes')
          .class(classes(styles.change, columns.length < 2 ? styles.changeOneSide : styles.changeBoth))
          .children(
            h.div
              .attr('role', 'row')
              .class(styles.changeHeads)
              .children(
                h.span.attr('role', 'columnheader').children(h.span.class(srOnly).children('What')),
                ...columns.map(each => h.span.attr('role', 'columnheader').class(styles.changeHead).children(each.head)),
              ),
            ...(preserveRowOrder ? rows : shortFirst({ rows, max: 72 })).map(row =>
              h.div
                .attr('role', 'row')
                .class(styles.changeRow)
                .children(
                  h.span.attr('role', 'rowheader').class(styles.changeLabel).children(row.label),
                  ...columns.map(each =>
                    h.div
                      .attr('role', 'cell')
                      .class(classes(styles.changeSide, each.look))
                      .children(longValue(h, { text: row[each.side], max: 72 })),
                  ),
                ),
            ),
          ),
        h.ul
          .attr('id', id('approval-change-notes'))
          .class(styles.notes)
          .children(
            ...[
              ...notes,
              'A yes makes this one change and allows nothing else.',
              ...(until === undefined ? [] : [`Without an answer the request ends ${RunWaits.clock({ at: until, now: WallClock.currentTimeMillis() })}.`]),
            ].map(note => h.li.children(note)),
          ),
      ]
    }
    // One answer for several calls: each one reads here, since a yes runs them all.
    const alike = declared === null && change === undefined ? (facts.alike ?? []) : []
    /**
     * The block under the title holds the call's own lines, whole and scrollable. It repeats the title's first line, so the
     * title keeps to two lines there; where no block draws them, the title is the only place they read and stays whole.
     */
    const showsLines = alike.length === 0 && change === undefined && declared === null && hasArgs && facts.mayDecide && reading.lines.length > 0
    const readCall = (call: NonNullable<RunControlFacts['call']>) =>
      ToolViews.approval({ view: pageToolViews.of(call.operation ?? operation), label: call.tool, input: call.input ?? {}, cwd })
    const several = [facts.call, ...alike].map(call => (call === null ? null : { call, read: readCall(call) }))
    /** The first call that does more than the others of its kind, when its row is short enough to keep on the glass. */
    const pinned = several.findIndex(each => each !== null && each.read.special && each.read.target.length <= 120 && each.read.lines.length <= 4)
    /** What the calls do, counted: what only some do first and by number, so it reads before anyone scrolls. */
    const effects = () => {
      const found = new Map<string, { readonly warns: boolean; readonly calls: Array<number> }>()
      for (const [index, each] of several.entries()) {
        const effect = each === null ? 'Not loaded' : each.read.risk
        if (effect === null) continue
        const entry = found.get(effect) ?? { warns: each === null || each.read.special, calls: [] }
        entry.calls.push(index + 1)
        found.set(effect, entry)
      }
      return [...found]
        .toSorted(([, one], [, other]) => Number(other.warns) - Number(one.warns) || one.calls.length - other.calls.length)
        .map(([effect, { warns, calls }]) => ({
          warns,
          text: warns ? `${effect}: ${calls.length} (${calls.length === 1 ? 'call' : 'calls'} ${calls.join(', ')})` : `${effect}: ${calls.length}`,
        }))
    }
    // A yes for the whole thread is no answer to a list that holds such a call, or one this page cannot read.
    const asksCloser = alike.length > 0 && several.some(each => each === null || each.read.special)
    const callRow = (each: (typeof several)[number], index: number) => {
      const row = h.li.attr('data-part', 'approval-call').class(classes(styles.oneCall, index === pinned && styles.pinnedCall))
      const number = h.span.class(styles.callNumber).children(`${index + 1}`)
      if (each === null)
        return row.children(
          number,
          h.span
            .class(styles.reason)
            .children(`Call ${index + 1} is not loaded on this page yet. It shows here when it arrives; if it does not, reload the page.`),
        )
      const { call, read } = each
      const target = read.target || call.target || ''
      // A command of several lines reads as one text; what a file gets has a block of its own under the file's name.
      const goesOn = target !== '' && read.lines[0]?.text === target
      const shown = read.lines.slice(0, goesOn ? 5 : 4)
      const rest = read.lines.slice(shown.length)
      return row.children(
        number,
        h.div
          .class(styles.callSaid)
          .children(
            (target !== '' || read.special) &&
              h.div
                .class(styles.callHead)
                .children(
                  h.code.class(classes(styles.title, styles.target, styles.callLines)).children(goesOn ? shown.map(line => line.text).join('\n') : target),
                  read.special && h.span.class(classes(styles.risk, styles.warns)).children(read.risk ?? ''),
                ),
            !goesOn && shown.length > 0 && h.div.class(styles.preview).children(...shown.map(lineView)),
            rest.length > 0 &&
              h.details
                .class(styles.more)
                .children(
                  h.summary.class(styles.moreToggle).children(`Show ${rest.length} more ${rest.length === 1 ? 'line' : 'lines'}`),
                  h.div.class(styles.preview).children(...rest.map(lineView)),
                ),
          ),
      )
    }
    const previewOf = () => {
      if (change !== undefined) return changeOf(change)
      if (alike.length > 0 && facts.mayDecide)
        return [
          h.ol
            .attr('id', id('approval-calls'))
            .class(styles.calls)
            .children(...several.map(callRow)),
        ]
      if (!hasArgs || declared !== null) return []
      if (!facts.mayDecide)
        return [
          h.code.attr('id', id('approval-args')).class(styles.args).children('[redacted:arguments]'),
          h.p.attr('id', id('approval-args-hidden')).class(styles.reason).children('Arguments hidden — you can’t approve this'),
        ]
      const cut = facts.call?.cut
      const rest =
        cut === undefined
          ? []
          : [
              h.p
                .attr('id', id('approval-rest'))
                .attr('role', 'status')
                .class(styles.reason)
                .children(`Only part of this call is shown: ${TextKit.bytes(cut)} more is being read.`),
            ]
      if (reading.lines.length === 0) return rest
      return [
        ...rest,
        h.div
          .attr('id', id('approval-preview'))
          .class(styles.preview)
          .children(...shownLines.map(lineView)),
        ...(hiddenLines.length === 0
          ? []
          : [
              h.details
                .attr('id', id('approval-more'))
                .class(styles.more)
                .children(
                  h.summary.class(styles.moreToggle).children(`Show ${hiddenLines.length} more ${hiddenLines.length === 1 ? 'line' : 'lines'}`),
                  h.div.class(styles.preview).children(...hiddenLines.map(lineView)),
                ),
            ]),
      ]
    }
    // Who asks, which account it spends and where the call runs (multiplayer M6, §8.8), with the folder cut to its last
    // two names: the full path stays in the tooltip.
    const agent = pending.request?.agent ?? null
    const account = pending.request?.account ?? null
    // A change names everything it touches here, and whom it reaches below: the rows may need scrolling, these lines do not.
    const changedRows = change?.rows.filter(row => row.now !== row.after) ?? []
    const count = changedRows.length === 1 ? '1 thing changes' : `${changedRows.length} things change`
    const summary = change?.preserveRowOrder
      ? count
      : `${count}: ${shortFirst({ rows: changedRows, max: 72 })
          .map(row => row.label.toLowerCase())
          .join(', ')}`
    const things = change === undefined ? null : changedRows.length === 0 ? 'No visible differences' : summary
    const reaches = change === undefined ? [] : (facts.changeNotes ?? change.notesNow?.asked ?? [])
    const saysAsker = agent !== null && (change !== undefined || alike.length > 0)
    // A call on another machine names it first: the folder alone reads as one of this machine.
    const machine = fleetHostOf(facts.threadId) || null
    const whereText = [machine, saysAsker ? null : agent, things, account, cwd === null ? null : ToolViews.shortPath({ path: cwd })]
      .filter(part => part !== null)
      .join(' · ')
    // A question the form above the message box draws (a batch, or one question as a batch of one) is answered there: this
    // card names where the answers are and draws no form of its own, so there is never a second one.
    const formAbove = facts.asksQuestion && facts.question !== null && facts.question.formAbove === true
    const question = facts.asksQuestion && facts.question !== null && facts.question.batch === undefined && !formAbove ? facts.question : null
    const where =
      (whereText === '' && !saysAsker) || facts.asksQuestion
        ? []
        : [
            h.p
              .attr('id', id('approval-where'))
              .attr('data-tip', [machine, agent, account, cwd].filter(part => part !== null).join(' · '))
              .class(change === undefined ? styles.where : styles.whereWhole)
              .children(...(saysAsker ? ['Asked by agent ', h.span.class(styles.asker).children(agent), whereText === '' ? '' : ' · '] : []), whereText),
            ...(reaches.length === 0 ? [] : [h.p.attr('id', id('approval-change-reach')).class(styles.reaches).children(reaches.join(' '))]),
          ]
    // An approval for one call names its input in the sentence it parked with, so a viewer who may not decide does not read it.
    const namesArgs = askedCommand !== null || (pending.request?.once === true && !facts.mayDecide)
    const said = afterAsk(pending.reason) ?? pending.reason
    // The title counts the calls and the rows show them, so of several only the guard's reason is left to say.
    const firstLine = (said.split('\n')[0] ?? '').replace(/ · one answer for \d+ calls$/u, '')
    // A reason that names the first call's own target speaks of that call alone, so it is not said of them all. The
    // sentence holds a long target cut and on one line, so its start is what is looked for.
    const targetStart = targetText.replaceAll(/\s+/gu, ' ').trim().slice(0, 80)
    const namesFirst = targetStart !== '' && firstLine.includes(targetStart)
    const reasonOfAll = namesFirst ? '' : firstLine
    const reasonSaid = alike.length === 0 ? said : reasonOfAll
    const why = declared !== null || namesArgs || change !== undefined ? '' : reasonSaid
    // ⌘/Ctrl+Enter answers with the card's main button: Allow once, or the primary answer a declared wait offers.
    const primaryIndex = declared === null ? -1 : declared.findIndex(each => each.primary)
    // A question answered in place sends with Send when it has one (several choices); its own words go in the composer.
    const sends = question !== null && question.multiSelect
    const primaryOf = (): typeof RunControlMessage.Type | undefined => {
      if (sends) return RunControlMessage.ClickedSend()
      if (declared === null) return RunControlMessage.ClickedApprove()
      return primaryIndex === -1 || question !== null ? undefined : RunControlMessage.ClickedDeclared({ index: primaryIndex })
    }
    const primaryAnswer = primaryOf()
    const readingName = [reading.verb, reading.noun].filter(part => part !== '').join(' ')
    const title = () => {
      if (change !== undefined) return [change.title]
      if (declared !== null) return [question?.text ?? facts.question?.text ?? ApprovalQuestions.text({ text: pending.reason, agent })]
      if (alike.length > 0) return [`${readingName} · ${alike.length + 1} calls`]
      if (targetText === '') return [reading.noun === '' ? reading.verb : `${reading.verb} ${reading.noun}`]
      return [reading.verb, ' ', h.code.attr('id', id('approval-target')).class(styles.target).children(targetText)]
    }
    const answer = (label: string, style: string, buttonId: string, message: typeof RunControlMessage.Type, title?: string, seat = styles.answer) =>
      h.button
        .attr('type', 'button')
        .attr('id', id(buttonId))
        .attr('data-tip', title)
        .attr('aria-description', title)
        .disabled(facts.answering)
        .attr('aria-busy', facts.answering ? 'true' : undefined)
        .class(`${style} ${seat}`)
        .on('click', message)
        .children(label)
    // Send keeps its seat under the toggles and wakes once a choice is picked.
    const hasDraft = facts.picked.length > 0
    const sendButton = () =>
      h.button
        .attr('type', 'button')
        .attr('id', id('approval-send'))
        .attr('data-tip', 'Send (⌘ or Ctrl+Enter)')
        .attr('aria-description', 'Send (⌘ or Ctrl+Enter)')
        .disabled(facts.answering || answerWaits(facts) || !hasDraft)
        .attr('aria-busy', facts.answering ? 'true' : undefined)
        .class(buttonClasses.secondarySm)
        .on('click', RunControlMessage.ClickedSend())
        .children('Send')
    // Skip and See all questions: the quiet row under the choices. Skip goes once this card answered.
    const quietDoor = (each: DeclaredAnswer) => question !== null && (each.formLabel !== '' || each.quiet)
    const quietDoors =
      question === null || declared === null
        ? []
        : declaredOrder(declared)
            .filter(({ answer: each }) => quietDoor(each) && !(each.quiet && facts.sent !== ''))
            .toSorted((left, right) => Number(right.answer.quiet) - Number(left.answer.quiet))
    const quietButton = ({ answer: each, index }: (typeof quietDoors)[number]) =>
      h.button
        .key(`door:${index}`)
        .attr('type', 'button')
        .attr('id', id(`approval-declared-${index}`))
        .attr('data-tip', each.hint === '' ? undefined : each.hint)
        .attr('aria-describedby', each.hint === '' ? undefined : id(`approval-hint-${index}`))
        .disabled(facts.answering)
        .attr('aria-busy', facts.answering ? 'true' : undefined)
        .class(askCard.quiet)
        .on('click', RunControlMessage.ClickedDeclared({ index }))
        .children(each.quiet ? each.label : each.formLabel)
    // One row, whatever it says: what the card sent takes Skip's place, so answering moves nothing.
    const foot = (asked: WaitingQuestion) =>
      h.div
        .key('foot')
        .attr('id', id('approval-foot'))
        .class(askCard.foot)
        .children(
          facts.sent !== '' &&
            h.span
              .key('sent')
              .attr('id', id('approval-asking'))
              .attr('role', 'status')
              .children(facts.answering ? `Answering · ${facts.sent}…` : `Answered · ${facts.sent}`),
          ...quietDoors.map(quietButton),
          ...quietDoors.flatMap(({ answer: each, index }) =>
            each.hint === ''
              ? []
              : [
                  h.span
                    .key(`hint:${index}`)
                    .attr('id', id(`approval-hint-${index}`))
                    .class(srOnly)
                    .children(each.hint),
                ],
          ),
          facts.sent === '' &&
            asked.multiSelect &&
            h.span
              .key('send')
              .class(askCard.footEnd)
              .children(h.span.attr('id', id('approval-how')).children('Pick any, then'), sendButton()),
        )
    // The question the run waits on, answered here: its choices, then the quiet row. Once answered, the pressed choice stays.
    // The composer's field holds an answer: a send answers with those words, so the one-press choices step back.
    const typedAnswers = facts.composerTyping && facts.sent === '' && question !== null && question.allowCustom
    const questionForm =
      question === null || !facts.mayDecide
        ? []
        : [
            ...(question.options.length === 0
              ? []
              : [
                  h.div
                    .key(`choices:${question.id}`)
                    .attr('id', id('approval-choices'))
                    .attr('data-ask-choices', '')
                    .attr('role', 'group')
                    .attr('aria-label', 'Choices')
                    .class(askCard.choices)
                    .onMount(AskNumbers({}).pipe(Mount.map(index => RunControlMessage.PressedNumber({ index }))))
                    .children(
                      ...question.options.map((option, index) =>
                        askChoice(h, {
                          index,
                          label: option.label,
                          hint: option.description === '' ? [] : [option.description],
                          recommended: option.recommended === true,
                          pressed: facts.picked.includes(option.label) || facts.sent === option.label,
                          disabled: facts.answering || answerWaits(facts) || facts.sent !== '',
                          behind: typedAnswers,
                        })
                          .key(`choice:${option.label}`)
                          .attr('id', id(`approval-choice-${index}`))
                          .attr('data-answers', question.multiSelect ? undefined : 'true')
                          .on('click', RunControlMessage.ClickedChoice({ label: option.label })),
                      ),
                    ),
                ]),
            foot(question),
          ]
    /**
     * One declared answer as drawn: the main answer of a plain wait is filled, the way out (Skip) stays quiet.
     */
    const declaredLook = (each: DeclaredAnswer): DeclaredLook => {
      const main = each.primary && question === null
      if (facts.asksQuestion && each.quiet)
        return {
          label: facts.question?.batch !== undefined && each.label === 'Skip' ? 'Skip all' : each.label,
          style: buttonClasses.ghost,
          tip: each.hint === '' ? undefined : each.hint,
        }
      if (main) return { label: each.label, style: buttonClasses.primarySm, tip: each.hint === '' ? `${each.label} (⌘/Ctrl+Enter)` : each.hint }
      return { label: each.label, style: each.quiet ? buttonClasses.ghostSm : buttonClasses.secondarySm, tip: each.hint === '' ? undefined : each.hint }
    }
    // Once this card answered the question, the way out (Skip) has nothing left to skip.
    const shownDeclared = (list: ReadonlyArray<DeclaredAnswer>) =>
      declaredOrder(list).filter(({ answer: each }) => !(facts.asksQuestion && facts.sent !== '' && each.quiet))
    // A question answered in place has Skip and See all questions under its choices; the actions row keeps the rest.
    const declaredAnswers = (list: ReadonlyArray<DeclaredAnswer>) =>
      shownDeclared(list)
        .filter(({ answer: each }) => !quietDoor(each))
        .map(({ answer: each, index }) => {
          const look = declaredLook(each)
          return answer(look.label, look.style, `approval-declared-${index}`, RunControlMessage.ClickedDeclared({ index }), look.tip, styles.declaredAnswer)
        })
    const yesOnce = change === undefined ? 'Allow once' : 'Allow this change'
    const yes = alike.length === 0 ? yesOnce : `Allow all ${alike.length + 1}`
    const no = alike.length === 0 ? 'Reject' : 'Reject all'
    const offersThread = pending.request?.once !== true && !asksCloser
    // The `approval-list` look stacks one call's answers primary first, each with its number key (Claude Code's list).
    const listed = facts.listed && declared === null && alike.length === 0
    const keyOf = (place: number) => (listed ? String(place) : undefined)
    const actionButtons =
      declared === null
        ? [
            answer(facts.rejectReason.trim() === '' ? no : `${no} with reason`, buttonClasses.secondarySm, 'reject', RunControlMessage.ClickedReject()).attr(
              'data-key',
              keyOf(offersThread ? 3 : 2),
            ),
            ...(!offersThread
              ? []
              : [answer('Allow for this thread', buttonClasses.secondarySm, 'approve-thread', RunControlMessage.ClickedApproveForThread()).attr('data-key', keyOf(2))]),
            // A change stays after the call, so its yes does not say "once".
            answer(yes, buttonClasses.primarySm, 'approve', RunControlMessage.ClickedApprove(), `${yes} (⌘/Ctrl+Enter)`).attr('data-key', keyOf(1)),
          ]
        : declaredAnswers(declared)
    // Keyed, with the field under it: the call's preview may come in above them while a thumb is on an answer.
    const answersLine = () => {
      const row = h.div
        .key('answers')
        .class(declared !== null ? styles.declaredActions : change === undefined ? styles.actions : styles.changeActions)
        .attr('id', id('approval-actions'))
        .attr('data-ask-choices', listed ? '' : undefined)
        .children(...actionButtons)
      return listed ? row.onMount(AskNumbers({}).pipe(Mount.map(index => RunControlMessage.PressedAnswer({ index })))) : row
    }
    // Orca's deny with words: what the agent should do instead goes with Reject, so a no is not a dead end.
    const reasonField = () => {
      const field = h.input
        .key('reject-reason')
        .class(styles.rejectReason)
        .attr('id', id('reject-reason'))
        .attr('type', 'text')
        .attr('enterkeyhint', 'send')
        .attr('aria-label', 'Why not? Reject sends this to the agent')
        // The rows' numbers let a no say what may run: the agent reads it and asks again for that.
        .attr('placeholder', alike.length === 0 ? 'Why not? Reject sends this to the agent' : 'Why not? Or which to keep: “only 1 and 2”')
        .value(facts.rejectReason)
        .disabled(facts.answering)
        .on('input', ({ value }) => RunControlMessage.TypedReason({ value }))
        // Enter rejects with the words typed; an empty field leaves Enter alone.
        .on('keydown', event =>
          event.key === 'Enter' && !(event.meta || event.ctrl) && facts.rejectReason.trim() !== '' ? RunControlMessage.ClickedReject() : undefined,
        )
      return listed ? field.onMount(FocusRejectReason({})) : field
    }
    // A batch's count and an approval keep the quiet card; a single question has the one amber edge.
    const asks = facts.asksQuestion && facts.question?.batch === undefined
    const head = h.div.class(asks ? askCard.head : styles.head).children(
      asks && h.span.class(askCard.mark).attr('aria-hidden', 'true'),
      h.p
        .attr('id', id('approval-title'))
        .attr('data-cut', showsLines ? 'title' : undefined)
        .class(classes(asks ? askCard.question : styles.title, showsLines && styles.titleCut))
        .children(...title()),
      ...(reading.risk === null || alike.length > 0 || !facts.mayDecide || declared !== null || change !== undefined
        ? []
        : [h.span.attr('id', id('approval-risk')).class(classes(styles.risk, styles.warns)).children(reading.risk)]),
    )
    const effectsSaid = alike.length > 0 && facts.mayDecide ? effects() : []
    // The form above the box draws this question: the card names where the answers are instead of drawing it twice.
    // With no form above (an agent holds it) the card keeps its choices, and a batch its Skip all.
    return h.div
      .attr('id', id('run-control'))
      .class(styles.runControl)
      .children(
        ...(formAbove
          ? [h.p.key('form-above').attr('id', id('approval-waiting')).class(styles.decided).attr('role', 'status').children('Waiting for your answers')]
          : [
              h.div
                .attr('id', id('approval'))
                // The request box grows its room for this marker only: a question's card (`asks`) keeps the 40 % it has.
                .attr('data-approval-card', asks ? undefined : '')
                .class(asks ? askCard.card : classes(styles.approval, alike.length > 0 ? styles.approvalSeveral : styles.approvalOne))
                .attr('role', 'group')
                .attr('aria-labelledby', id('approval-title'))
                // ⌘/Ctrl+Enter allows once from anywhere in the card (Cursor's Run ⌘⏎); outside it the composer keeps the key.
                .on('keydown', event => (event.key === 'Enter' && (event.meta || event.ctrl) && facts.mayDecide ? primaryAnswer : undefined))
                .attr('data-waiting-on', facts.asksQuestion ? 'answer' : undefined)
                .children(
                  alike.length > 0 &&
                    h.div
                      .key('several')
                      .class(styles.severalHead)
                      .children(
                        head,
                        effectsSaid.length > 0 &&
                          h.p
                            .attr('id', id('approval-effects'))
                            .class(styles.effects)
                            .children(
                              ...effectsSaid.flatMap(({ text, warns }, index) => [
                                index === 0 ? '' : ' · ',
                                h.span.class(warns ? styles.warns : styles.quiet).children(text),
                              ]),
                            ),
                      ),
                  // What the call is and does scrolls here, so a long command never pushes the answers past the card's edge.
                  // A Tab stop of its own, but only on a capped card: a question's card gives way at no edge, so nothing of it
                  // can be out of a keyboard's reach and it takes no stop (Vercel's dialogs, DESIGN K5).
                  h.div
                    .attr('data-part', 'approval-body')
                    .class(styles.approvalBody)
                    .attr('tabindex', asks ? undefined : '0')
                    .attr('role', asks ? undefined : 'group')
                    .attr('aria-label', asks ? undefined : 'What this asks to do')
                    .children(
                      h.div.class(styles.approvalCopy).children(
                        ...(facts.asksQuestion && !asks && agent !== null && agent !== ''
                          ? [
                              h.p
                                .attr('id', id('approval-asking'))
                                .class(styles.asking)
                                .children(
                                  providerIcon(h, { agent, provider: '', model: '' }).attr('data-part', 'asker-mark'),
                                  h.span.children(`${agent} asked you`),
                                ),
                            ]
                          : []),
                        alike.length === 0 && head,
                        // Of several calls the calls come first: who asks and where reads after them.
                        ...(alike.length === 0 ? where : []),
                        ...previewOf(),
                        ...(alike.length === 0 ? [] : where),
                        ...(why === '' ? [] : [h.p.attr('id', id('approval-reason')).class(styles.reason).children(why)]),
                        ...questionForm,
                      ),
                      // Sits at the end of the copy, so it marks the cut at the card's foot and never grows it.
                      h.div.key('cut').attr('data-part', 'approval-cut').attr('aria-hidden', 'true').class(styles.approvalCut),
                    ),
                  ...(!facts.mayDecide
                    ? [
                        h.p
                          .attr('id', id('approval-waiting'))
                          .class(styles.decided)
                          .attr('role', 'status')
                          .children(facts.asksQuestion ? 'Waiting for an answer' : 'Waiting for approval'),
                      ]
                    : actionButtons.length === 0
                      ? []
                      : [
                          // One yes for these calls sits beside one for every later call: the card says how far that one goes.
                          alike.length > 0 &&
                            declared === null &&
                            offersThread &&
                            h.p
                              .key('scope')
                              .attr('id', id('approval-scope'))
                              .class(styles.reason)
                              .children(`“Allow for this thread” covers every later “${readingName}” too, whatever it does.`),
                          answersLine(),
                          declared === null && (!listed || facts.reasonOpen) && reasonField(),
                        ]),
                ),
            ]),
        ...error,
      )
  },
})
