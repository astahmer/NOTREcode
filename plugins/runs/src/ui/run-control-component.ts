import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { RunWaits } from '../contracts.ts'
import { RunReason } from '../run-control.ts'
import { Clock, Schedule, Schema, Stream } from 'effect'
import { classes, inlineError } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { compactAge } from '@notrecode/web-plugin/compact-age'
import { ApprovalQuestions, approvalButtons } from '@notrecode/runtime-contracts/approval-buttons'
import { pageApprovalViews } from '@notrecode/web-plugin/approval-views'
import { type PreviewLine, ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { pageSlots, pageToolViews } from '@notrecode/web-plugin/page-sources'
import { registryVersions } from '@notrecode/web-plugin/slot-items'
import { RunControlFacts, runControlChannels, type WaitingQuestion } from '@notrecode/web-plugin/run-control'
import { composerAnswers } from '@notrecode/web-plugin/composer-answers'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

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
  ClickedRetryNow: {},
  ClickedStop: {},
  /** One of the answers the waiting tool declares (`ApprovalView`), by its place in `declared`. */
  ClickedDeclared: { index: Schema.Int },
  /** A choice of the question the run waits on: a single choice answers at once, a multi-select one toggles. */
  ClickedChoice: { label: Schema.String },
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
  RetryNow: {},
  Stop: {},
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
const answerSeat = { phone: { minHeight: '44px', minWidth: '44px', width: '100%' } } as const

/**
 * A question wait's answers (Answer or Open in Questions, then Skip): no write to guard, so on a phone they share one
 * row, the main one first, each half the card and 44 px tall, as GitHub's and Slack's mobile prompts put them.
 */
const declaredRow = { display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 1, marginTop: 0.5 } as const
const declaredSeat = { phone: { flex: '1 1 0', minHeight: '44px', minWidth: '44px' } } as const
/**
 * Skip's and See all questions' seat: its bounds a quiet border on every screen (one look for a mouse and a finger), and
 * 44 px on a phone, since a finger cannot find invisible padding.
 */
const quietSeat = {
  color: 'fg-muted',
  // Over the ghost recipe's transparent border, whichever atom the stylesheet writes last: `:is()` adds the weight.
  '&:is(:enabled, :disabled)': { borderColor: 'border' },
  phone: { minHeight: '44px', minWidth: '44px' },
} as const

const styles = {
  // A failed run's line is the last thing above the composer: it keeps its own row and its own space under it, so it
  // cannot read as colliding with the composer's plan-mode bar (QA 2026-11-28 item 4).
  runControl: css.class({ marginTop: 1.5, marginBottom: 1.5, _empty: { display: 'none' }, phone: { marginBottom: 2 } }),
  // Claude Code's and DSH's approval: one quiet card, the action first, then what changes, then the answers. No tone
  // stripe: the timeline row above already says it waits, and the risk phrase carries the one warning colour.
  approval: css.class({
    display: 'grid',
    gap: 1,
    paddingBlock: 1.5,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  title: css.class({ flex: '1 1 auto', minWidth: 0, margin: 0, fontWeight: 'medium', overflowWrap: 'anywhere' }),
  // The target keeps the title's line: a mono run of the file or command, wrapping anywhere on a phone.
  target: css.class({ fontFamily: 'mono', fontSize: 'sm', fontWeight: 'normal', overflowWrap: 'anywhere' }),
  risk: css.class({ flex: 'none', color: 'warning-ink', fontSize: 'xs', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  where: css.class({
    margin: 0,
    color: 'fg-muted',
    fontSize: 'xs',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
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
    overflowWrap: 'anywhere',
  }),
  more: css.class({ justifySelf: 'start', maxWidth: '100%', width: '100%' }),
  moreToggle: css.class({ color: 'fg-muted', cursor: 'pointer', fontSize: 'xs' }),
  reason: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', whiteSpace: 'pre-line' }),
  // Claude Code's and Codex's retry line: what stopped the turn and the time left, the two ways out at its end.
  wait: css.class({
    display: 'grid',
    gap: 0.25,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
  }),
  waitHead: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, phone: { flexDirection: 'column', alignItems: 'stretch' } }),
  waitLine: css.class({ flex: '1', minWidth: 0, margin: 0, display: 'flex', alignItems: 'center', gap: 1, fontVariantNumeric: 'tabular-nums' }),
  waitDot: css.class({ flex: 'none', width: '7px', height: '7px', borderRadius: 'round', backgroundColor: 'warning' }),
  waitActions: css.class({ display: 'flex', gap: 1, phone: { flexDirection: 'column' } }),
  waitDetail: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  // DSH and Linear put the way out next to the failure: the line, then Retry at its end, on its first line.
  failure: css.class({ display: 'flex', alignItems: 'baseline', gap: 1.5, phone: { flexDirection: 'column', alignItems: 'stretch' } }),
  // One column no wider than the card: a long unbroken reason (a whole CLI command line) wraps instead of widening it.
  failureText: css.class({ flex: '1', minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 0.25, overflowWrap: 'anywhere' }),
  failureGlyph: css.class({ display: 'inline-block', width: '14px', height: '14px', marginRight: 0.75, verticalAlign: '-2px', color: 'danger-ink' }),
  actions: css.class(answersRow),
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
    phone: { height: '44px', fontSize: 'field' },
  }),
  answer: css.class(answerSeat),
  declaredActions: css.class(declaredRow),
  declaredAnswer: css.class(declaredSeat),
  // Who asked, with the agent's mark: the sidebar group and the tab dot already say it waits on the person.
  asking: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  // "Answered · Concise" in the header's place: the wait is over for the person, so the amber mark goes with it.
  answeredHead: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  choices: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, phone: { flexDirection: 'column', alignItems: 'stretch' } }),
  how: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  typedRow: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 1 }),
  answerIcon: css.class({ width: '14px', height: '14px' }),
  // Skip and See all questions follow the last choice, as in the inbox: two quiet outlined buttons on one row, lighter
  // than any choice. Skip's consequence is a short muted line of its own under the row, on every screen.
  skipSeat: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, alignSelf: 'center', phone: { alignSelf: 'stretch' } }),
  skip: css.class(quietSeat),
  skipHint: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  // While the composer's field holds an answer, the choices step back (a send answers with those words); the composer says so.
  choicesBehind: css.class({ opacity: 0.5, transitionProperty: 'opacity', transitionDuration: 'fast' }),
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
  readonly icon?: string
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
      }),
    RegistryChanged: ($, { version }) => $.set({ ...$.model, registry: version }),
    Ticked: ($, { now }) => $.set({ ...$.model, now }),
    ClickedRetryNow: $ => ($.model.pendingWait?.reason?.retryNow === null || $.model.answering ? $ : $.emit(RunControlEvents.RetryNow())),
    ClickedStop: $ => ($.model.pendingWait === null || $.model.answering ? $ : $.emit(RunControlEvents.Stop())),
    ClickedApprove: $ => ($.model.pendingApproval === null || $.model.answering ? $ : $.emit(RunControlEvents.Approve())),
    ClickedApproveForThread: $ => ($.model.pendingApproval === null || $.model.answering ? $ : $.emit(RunControlEvents.ApproveForThread())),
    ClickedReject: $ => ($.model.pendingApproval === null || $.model.answering ? $ : $.emit(RunControlEvents.Reject({ reason: $.model.rejectReason.trim() }))),
    TypedReason: ($, { value }) => $.set({ ...$.model, rejectReason: value }),
    ClickedRetry: $ => ($.model.state !== 'failed' || $.model.answering ? $ : $.emit(RunControlEvents.Retry())),
    ClickedDeclared: ($, { index }) => {
      const pressed = $.model.declared?.[index]
      return $.model.pendingApproval === null || $.model.answering || pressed === undefined
        ? $
        : $.emit(RunControlEvents.Declared({ command: pressed.command, input: pressed.input }))
    },
    ClickedChoice: ($, { label }) => {
      const question = $.model.question
      if (question === null || $.model.answering || $.model.sent !== '' || !question.options.some(option => option.label === label)) return $
      // One choice is the answer (Slack's and Linear's one-tap replies); several are picked, then sent.
      if (!question.multiSelect) return $.set({ ...$.model, sent: label }).emit(RunControlEvents.AnsweredQuestion({ selected: [label], custom: '' }))
      const picked = $.model.picked.includes(label) ? $.model.picked.filter(each => each !== label) : [...$.model.picked, label]
      return $.set({ ...$.model, picked })
    },
    // One text input while a question waits: a send under the composer's Answering chip is the own words of this answer.
    ComposerAnswered: ($, { custom, sent, typing }) => {
      if (sent === $.model.answerSent) return typing === $.model.composerTyping ? $ : $.set({ ...$.model, composerTyping: typing })
      const next = { ...$.model, answerSent: sent, composerTyping: typing }
      if ($.model.question === null || $.model.answering || $.model.sent !== '') return $.set(next)
      return $.set({ ...next, sent: [...$.model.picked, custom.trim()].join(', ') }).emit(
        RunControlEvents.AnsweredQuestion({ selected: $.model.picked, custom }),
      )
    },
    ClickedSend: $ =>
      $.model.question === null || $.model.answering || $.model.sent !== '' || $.model.picked.length === 0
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
                    h.details
                      .class(styles.more)
                      .attr('data-part', 'run-details')
                      .children(
                        h.summary.class(styles.moreToggle).children('Details'),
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
              ),
          ]
        : []
    const error = facts.error === '' ? [] : [h.p.attr('id', id('run-error')).class(inlineError).attr('role', 'alert').children(facts.error)]
    // A rate limit or an outage the run waits out (owner round 52): the countdown, then Retry now and Stop.
    const reason = facts.state === 'waiting' ? facts.pendingWait?.reason : undefined
    const until = facts.pendingWait?.until ?? null
    const waitButton = (label: string, buttonId: string, message: typeof RunControlMessage.Type) =>
      h.button
        .attr('type', 'button')
        .attr('id', id(buttonId))
        .disabled(facts.answering)
        .attr('aria-busy', facts.answering ? 'true' : undefined)
        .class(`${buttonClasses.secondarySm} ${styles.answer}`)
        .on('click', message)
        .children(label)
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
                      waitButton('Stop', 'run-stop', RunControlMessage.ClickedStop()),
                    ),
                ),
                ...[reason.detail, reason.hint]
                  .filter((text): text is string => text !== null && text !== '')
                  .map(text => h.p.class(styles.waitDetail).children(text)),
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
        .children(...decided, ...waiting, ...failure, ...error)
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
    const previewOf = () => {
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
    const whereText = [agent, account, cwd === null ? null : ToolViews.shortPath({ path: cwd })].filter(part => part !== null).join(' · ')
    // A batch is answered in its timeline card: this card keeps only the count and Skip all, never a second form.
    const question = facts.asksQuestion && facts.question !== null && facts.question.batch === undefined ? facts.question : null
    const where =
      whereText === '' || facts.asksQuestion
        ? []
        : [
            h.p
              .attr('id', id('approval-where'))
              .attr('data-tip', [agent, account, cwd].filter(part => part !== null).join(' · '))
              .class(styles.where)
              .children(whereText),
          ]
    const why = declared !== null || askedCommand !== null ? '' : (afterAsk(pending.reason) ?? pending.reason)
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
    const answer = (
      label: string,
      style: string,
      buttonId: string,
      message: typeof RunControlMessage.Type,
      title?: string,
      seat = styles.answer,
      icon?: string,
    ) =>
      h.button
        .attr('type', 'button')
        .attr('id', id(buttonId))
        .attr('data-tip', title)
        .attr('aria-description', title)
        .disabled(facts.answering)
        .attr('aria-busy', facts.answering ? 'true' : undefined)
        .class(`${style} ${seat}`)
        .on('click', message)
        .children(...(icon === undefined ? [] : [h.span.attr('aria-hidden', 'true').class(`${icon} ${styles.answerIcon}`)]), label)
    // Send keeps its seat under the toggles and wakes once a choice is picked.
    const hasDraft = facts.picked.length > 0
    const sendButton = () =>
      h.button
        .attr('type', 'button')
        .attr('id', id('approval-send'))
        .attr('data-tip', 'Send (⌘ or Ctrl+Enter)')
        .attr('aria-description', 'Send (⌘ or Ctrl+Enter)')
        .disabled(facts.answering || !hasDraft)
        .attr('aria-busy', facts.answering ? 'true' : undefined)
        .class(buttonClasses.secondarySm)
        .on('click', RunControlMessage.ClickedSend())
        .children('Send')
    // Above the choices of a question that takes several: one press answers any other, so its choices say it themselves.
    const questionLine = (asked: WaitingQuestion) =>
      facts.sent !== '' || asked.options.length === 0 || !asked.multiSelect
        ? []
        : [h.p.attr('id', id('approval-how')).class(styles.how).children('Pick any, then Send')]
    // Send sits under the picked choices of a question that takes several; own words are the composer's (one text input).
    const sendRow = (asked: WaitingQuestion) => (facts.sent === '' && asked.multiSelect ? [h.div.class(styles.typedRow).children(sendButton())] : [])
    // Skip, then See all questions, after the last choice: the inbox's chip row. Skip's consequence is a short muted line
    // of its own under the row. Skip goes once this card answered.
    const quietDoor = (each: DeclaredAnswer) => (question !== null && each.formLabel !== '') || each.quiet
    const quietAfterChoices = (asked: WaitingQuestion) =>
      declared === null || asked.options.length === 0
        ? []
        : declaredOrder(declared)
            .filter(({ answer: each }) => quietDoor(each) && !(each.quiet && facts.sent !== ''))
            .toSorted((left, right) => Number(right.answer.quiet) - Number(left.answer.quiet))
    const skipHints = (asked: WaitingQuestion) =>
      quietAfterChoices(asked)
        .filter(({ answer: each }) => each.quiet && each.hint !== '')
        .map(({ answer: each, index }) =>
          h.p
            .key(`skip-hint:${index}`)
            .attr('id', id(`approval-skip-hint-${index}`))
            .class(styles.skipHint)
            .children(each.hint),
        )
    const skipAfterChoices = (asked: WaitingQuestion) => {
      const quiet = quietAfterChoices(asked)
      if (quiet.length === 0) return []
      return [
        h.span
          .key('quiet-doors')
          .class(styles.skipSeat)
          .children(
            ...quiet.flatMap(({ answer: each, index }) =>
              each.quiet
                ? [
                    h.button
                      .attr('type', 'button')
                      .attr('id', id(`approval-declared-${index}`))
                      .attr('aria-describedby', each.hint === '' ? undefined : id(`approval-skip-hint-${index}`))
                      .disabled(facts.answering)
                      .attr('aria-busy', facts.answering ? 'true' : undefined)
                      .class(`${buttonClasses.ghost} ${styles.skip}`)
                      .on('click', RunControlMessage.ClickedDeclared({ index }))
                      .children(each.label),
                  ]
                : answer(
                    each.formLabel,
                    buttonClasses.ghost,
                    `approval-declared-${index}`,
                    RunControlMessage.ClickedDeclared({ index }),
                    each.hint === '' ? undefined : each.hint,
                    styles.skip,
                    iconMasks.list,
                  ),
            ),
          ),
      ]
    }
    // The question the run waits on, answered here: how to answer it, its choices as labelled buttons, then its own-answer
    // field with Send beside it. Once answered, the pressed choice stays and the card says what it sent.
    // The composer's field holds an answer: a send answers with those words, so the one-press choices step back.
    const typedAnswers = facts.composerTyping && facts.sent === '' && question !== null && question.allowCustom
    const questionForm =
      question === null || !facts.mayDecide
        ? []
        : [
            ...questionLine(question),
            h.div
              .attr('id', id('approval-choices'))
              .attr('role', 'group')
              .attr('aria-label', 'Choices')
              .class(styles.choices)
              .children(
                ...question.options.map((option, index) =>
                  h.button
                    .key(`choice:${option.label}`)
                    .attr('type', 'button')
                    .attr('id', id(`approval-choice-${index}`))
                    .attr('data-choice', option.label)
                    .attr('aria-pressed', facts.picked.includes(option.label) || facts.sent === option.label ? 'true' : 'false')
                    .disabled(facts.answering || facts.sent !== '')
                    // One look for every choice, the inbox's too: a strong secondary, the label over its hint.
                    .attr('data-answers', question.multiSelect ? undefined : 'true')
                    // Only the one-press choices step back: Skip and See all questions still do what they say.
                    .attr('data-behind', typedAnswers ? 'true' : undefined)
                    .class(classes(buttonClasses.choice, typedAnswers && styles.choicesBehind))
                    .on('click', RunControlMessage.ClickedChoice({ label: option.label }))
                    .children(
                      h.span.children(option.label),
                      ...(option.description === '' ? [] : [h.span.class(buttonClasses.choiceHint).children(option.description)]),
                    ),
                ),
                ...skipAfterChoices(question),
              ),
            ...skipHints(question),
            ...sendRow(question),
          ]
    /**
     * One declared answer as drawn: beside the choices the panel's door and the way out (Skip) are quiet bordered
     * buttons, the door with its icon, each a 44 px seat on a phone; the main answer of a plain wait is filled.
     */
    const declaredLook = (each: DeclaredAnswer): DeclaredLook => {
      const main = each.primary && question === null
      if (question !== null && each.formLabel !== '')
        return { label: each.formLabel, style: buttonClasses.ghost, tip: each.hint === '' ? undefined : each.hint, icon: iconMasks.list }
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
    // A question with choices puts Skip and See all questions after the last one; the actions row keeps the rest.
    const skipsInChoices = question !== null && question.options.length > 0
    const declaredAnswers = (list: ReadonlyArray<DeclaredAnswer>) =>
      shownDeclared(list)
        .filter(({ answer: each }) => !(skipsInChoices && quietDoor(each)))
        .map(({ answer: each, index }) => {
          const look = declaredLook(each)
          return answer(
            look.label,
            look.style,
            `approval-declared-${index}`,
            RunControlMessage.ClickedDeclared({ index }),
            look.tip,
            styles.declaredAnswer,
            look.icon,
          )
        })
    const actionButtons =
      declared === null
        ? [
            answer(facts.rejectReason.trim() === '' ? 'Reject' : 'Reject with reason', buttonClasses.secondarySm, 'reject', RunControlMessage.ClickedReject()),
            answer('Allow for this thread', buttonClasses.secondarySm, 'approve-thread', RunControlMessage.ClickedApproveForThread()),
            answer('Allow once', buttonClasses.primarySm, 'approve', RunControlMessage.ClickedApprove(), 'Allow once (⌘/Ctrl+Enter)'),
          ]
        : declaredAnswers(declared)
    return h.div
      .attr('id', id('run-control'))
      .class(styles.runControl)
      .children(
        h.div
          .attr('id', id('approval'))
          .class(styles.approval)
          .attr('role', 'group')
          .attr('aria-labelledby', id('approval-title'))
          // ⌘/Ctrl+Enter allows once from anywhere in the card (Cursor's Run ⌘⏎); outside it the composer keeps the key.
          .on('keydown', event => (event.key === 'Enter' && (event.meta || event.ctrl) && facts.mayDecide ? primaryAnswer : undefined))
          .attr('data-waiting-on', facts.asksQuestion ? 'answer' : undefined)
          .children(
            ...(facts.asksQuestion && facts.sent !== ''
              ? [
                  h.p
                    .attr('id', id('approval-asking'))
                    .attr('role', 'status')
                    .class(styles.answeredHead)
                    .children(facts.answering ? `Answering · ${facts.sent}…` : `Answered · ${facts.sent}`),
                ]
              : facts.asksQuestion && agent !== null && agent !== ''
                ? [
                    h.p
                      .attr('id', id('approval-asking'))
                      .class(styles.asking)
                      .children(providerIcon(h, { agent, provider: '', model: '' }).attr('data-part', 'asker-mark'), h.span.children(`${agent} asked you`)),
                  ]
                : []),
            h.div.class(styles.head).children(
              h.p
                .attr('id', id('approval-title'))
                .class(styles.title)
                .children(
                  ...(declared !== null
                    ? [question?.text ?? facts.question?.text ?? ApprovalQuestions.text({ text: pending.reason, agent })]
                    : targetText === ''
                      ? [reading.noun === '' ? reading.verb : `${reading.verb} ${reading.noun}`]
                      : [reading.verb, ' ', h.code.attr('id', id('approval-target')).class(styles.target).children(targetText)]),
                ),
              ...(reading.risk === null || !facts.mayDecide || declared !== null
                ? []
                : [h.span.attr('id', id('approval-risk')).class(styles.risk).children(reading.risk)]),
            ),
            ...where,
            ...previewOf(),
            ...(why === '' ? [] : [h.p.attr('id', id('approval-reason')).class(styles.reason).children(why)]),
            ...questionForm,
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
                    h.div
                      .class(declared === null ? styles.actions : styles.declaredActions)
                      .attr('id', id('approval-actions'))
                      .children(...actionButtons),
                    // Orca's deny with words: what the agent should do instead goes with Reject, so a no is not a dead end.
                    declared === null &&
                      h.input
                        .class(styles.rejectReason)
                        .attr('id', id('reject-reason'))
                        .attr('type', 'text')
                        .attr('enterkeyhint', 'send')
                        .attr('aria-label', 'Why not? Reject sends this to the agent')
                        .attr('placeholder', 'Why not? Reject sends this to the agent')
                        .value(facts.rejectReason)
                        .disabled(facts.answering)
                        .on('input', ({ value }) => RunControlMessage.TypedReason({ value }))
                        // Enter rejects with the words typed; an empty field leaves Enter alone.
                        .on('keydown', event =>
                          event.key === 'Enter' && !(event.meta || event.ctrl) && facts.rejectReason.trim() !== ''
                            ? RunControlMessage.ClickedReject()
                            : undefined,
                        ),
                  ]),
          ),
        ...error,
      )
  },
})
