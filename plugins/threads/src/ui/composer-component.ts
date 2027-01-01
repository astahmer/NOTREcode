import { Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Schema, Stream } from 'effect'
import { ComposerOffer, type ComposerSuggestion, ComposerSuggestions } from '@notrecode/runtime-contracts/composer-suggestions'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { KernelClient } from '@notrecode/web-plugin/client'
import { composerOffers } from '@notrecode/web-plugin/composer-offers'
import { classes } from '@notrecode/web-plugin/design'
import { PluginComposer, composerRemoteEdit, composerSharedRevision } from '@notrecode/web-plugin/composer'
import { registryVersions, slotItems } from '@notrecode/web-plugin/slot-items'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { ShortcutKeys } from '@notrecode/web-plugin/shortcut-keys'
import { ComposerEditor, defineComposerEditor, inFront } from '@notrecode/threads/web/composer-editor'
import { ComposerFacts, composerChannels } from '@notrecode/threads/web/composer-facts'
import { ComposerScroll } from '@notrecode/threads/web/composer-scroll'
import { composerAnswers, sendAnswer } from '@notrecode/web-plugin/composer-answers'
import { RecallStep } from '@notrecode/threads/web/composer-recall'
import { RunControlFacts, runControlChannels } from '@notrecode/web-plugin/run-control'
import { adoptDrawn } from '@notrecode/threads/web/echoes'
import { DraftCaret, DraftEdit } from '@notrecode/threads/web/image-draft'
import { mentionsWhenAsked } from '@notrecode/threads/web/mention-asked'

/**
 * A thread tab's composer field as an Effect UI component (`plans/30-effect-ui.md`, phase 3): the growing draft and its
 * keys, and the hosts the `@` completion and the shared draft's carets mount into. It is the top
 * of the composer card; the card's control row (attach, plan, model, context, Send) is the thread panel's own region
 * (`thread-regions.ts`). The thread view keeps the draft, the files and the run (`composer-facts.ts`): every edit is
 * reported up as it happens, and every draw of the thread view comes back down through the panel's channel.
 *
 * A keystroke races its own echo: the field holds "ab" while the thread view still draws "a". The drafts this component
 * reported and has not seen drawn back are its `echoes`, and a fact that is one of them is late, not new; any other
 * draft (a command typed it, a send cleared it, another person's edit arrived) replaces the field's.
 */

const ComposerProps = Schema.Struct({
  /** The layout's panel id: the channel the thread view publishes this tab's facts on. */
  panel: Schema.String,
})

export const ComposerMessage = UiSchema.TaggedEnum({
  Received: { facts: ComposerFacts },
  /** The tab's run control drew: the question it waits on decides whether this field answers it. */
  ReceivedRun: { run: RunControlFacts },
  /** The tab's answer channel moved (`composerAnswers`): the chip closed, maybe from the page's command. */
  ReceivedAnswer: { dismissed: Schema.String },
  /** `gone`: how many sent drafts the field had given up when it said so (`reported`). */
  Typed: { value: Schema.String, gone: Schema.optionalKey(Schema.Number) },
  Recalled: { step: RecallStep },
  OpenedImage: { imageRef: Schema.String },
  Submitted: {},
  SubmittedNow: {},
  SubmittedQueue: {},
  /** Cmd/Ctrl went down or up over the field. */
  ModifierHeld: { held: Schema.Boolean },
  /** The form's submit: the composer bar's Send seat while a question waits. */
  SubmittedForm: {},
  SharedRevision: { draftId: Schema.String, seq: Schema.Number },
  EditedByOther: { participant: Schema.String, at: Schema.Number },
  /** A plugin registered or left: the field binder's slot draws again. */
  RegistryChanged: { version: Schema.Number },
  ClosedAnswering: {},
  /** The closed chip's button: what the field holds answers the question after all. */
  OpenedAnswering: {},
  /** A plugin's text for what the field asks now (`ComposerSuggestion`), or none. */
  Offered: { offer: Schema.NullOr(ComposerOffer) },
  /** The hint's button took the offer (Tab and → take it inside the field). */
  AcceptedSuggestion: {},
  /** Escape left the offer (`ComposerSuggestions.keyOf`). */
  DismissedSuggestion: { key: Schema.String },
  /** The tab's offer channel moved: the page's `page.composer.suggestion.dismiss` left the offer. */
  ReceivedOffers: { dismissed: Schema.String },
})
export type ComposerMessage = typeof ComposerMessage.Type

/** What the composer asks the thread view to do: the same messages its Foldkit form sent. */
export const ComposerEvents = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  /** ↑, ↓ or Escape walked the recall of the thread's earlier messages (`composer-recall.ts`). */
  Recalled: { step: RecallStep },
  OpenedImage: { imageRef: Schema.String },
  Submitted: {},
  SubmittedNow: {},
  SubmittedQueue: {},
  /** Cmd/Ctrl went down or up over the field: the seat previews steering instead of queueing. */
  ModifierHeld: { held: Schema.Boolean },
  /** The shared draft and the revision the field shows (multiplayer M9): a send claims it; `draftId: ''` once local. */
  SharedRevision: { draftId: Schema.String, seq: Schema.Number },
  /** Another person's edit reached the shared draft. */
  EditedByOther: { participant: Schema.String, at: Schema.Number },
})

/**
 * The `@` completion binds the field, its list and its keys (`mention-composer.ts`, loaded once a draft first asks for it:
 * `mention-asked.ts`). It reports no message: a pick reaches this composer as an `input` event on the field, the same one
 * typing produces.
 */
export const Mentions = Mount.makeStream('ComposerMentions', { args: {} }, (element: Element) => mentionsWhenAsked({ element }))

/** `ThreadRegions.composerBinder` and `ThreadRegions.composerLead`, spelled here so the field never imports the shell's region table. */
const composerBinderSlot = 'thread.composer.binder'
const composerLeadSlot = 'thread.composer.lead'

defineComposerEditor()

/** The sent drafts the field gives up: how many so far, and the last ones it may still hold (it reports the count it reached). */
const SentDrafts = Schema.Struct({ count: Schema.Number, texts: Schema.Array(Schema.String) })

/** The field (`composer-editor.ts`): its draft is a plain property, written whenever the Model's draft changes. */
export const Editor = Html.customElement({
  tag: ComposerEditor.tag,
  properties: {
    value: Schema.String,
    sentDrafts: SentDrafts,
    recalling: Schema.Boolean,
    imageTokens: Schema.Array(Schema.String),
    draftCaret: Schema.NullOr(DraftCaret),
    draftEdits: Schema.NullOr(Schema.Array(DraftEdit)),
    suggestion: Schema.NullOr(ComposerOffer),
  },
  events: {
    [ComposerEditor.dismissedSuggestion]: Schema.Struct({ key: Schema.String }),
    [ComposerEditor.drafted]: Schema.Struct({ value: Schema.String, gone: Schema.optionalKey(Schema.Number) }),
    [ComposerEditor.recalled]: Schema.Struct({ step: RecallStep }),
    [ComposerEditor.openedImage]: Schema.Struct({ imageRef: Schema.String }),
    [composerSharedRevision]: Schema.Struct({ draftId: Schema.String, seq: Schema.Number }),
    [composerRemoteEdit]: Schema.Struct({ participant: Schema.String, at: Schema.Number }),
  },
})

const styles = {
  // A page's floor on a phone (`--notre-phone-floor`, read by presence's `follow-frame.ts`): follow mode's tag stands above
  // the composer, not on its buttons.
  field: css.class({ position: 'relative', display: 'flex', minWidth: 0, $raw: { anchorName: '--notre-phone-floor' } }),
  input: css.class({
    position: 'relative',
    display: 'block',
    flex: 1,
    boxSizing: 'border-box',
    minWidth: 0,
    // About seven lines, then it scrolls (owner 2026-12-17: the old 40 % cap left one message in sight); a phone keeps
    // 30 % of its height. A drag of the card's top edge sets the least height, from which the field still grows, and a
    // ceiling for a draft it cuts off (`composer-resize.ts`), on a desktop only.
    minHeight: 'var(--notre-composer-height, 44px)',
    maxHeight: 'var(--notre-composer-ceiling, max(var(--notre-composer-height, 0px), calc(7lh + 16px)))',
    phone: { maxHeight: '30dvh', minHeight: '36px', paddingTop: 1 },
    // A phone's New page keeps two lines for the first message, so the card is about 116 px high.
    '[data-new-page-choosers] &': { minHeight: 'calc(2lh + 16px)' },
    // Both quiet settings say the one line in place of the mention hints; the other states keep theirs.
    ':is([data-phone-header="project"], [data-new-page-choosers]) &': {
      '&[data-quiet-placeholder][data-empty="true"]::before': { content: 'attr(data-quiet-placeholder)' },
    },
    // Focus panel's idle composer is one row, whatever height the field was dragged to.
    '[data-wb-focus] [data-part="composer-card"]:not(:focus-within):not(:has([data-holds-draft])) &': { minHeight: '44px' },
    // Its line sits in the middle of that row on a phone too, and stays there when the field opens.
    '[data-wb-focus] &': { paddingTop: 1.5 },
    overflowY: 'auto',
    paddingTop: 1.5,
    paddingBottom: 0.5,
    paddingInline: 1.5,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontWeight: 'inherit',
    lineHeight: 'tight',
    // `web.fontSize`, set on the thread panel: the draft reads at the size of the conversation it joins.
    $raw: { fontSize: 'var(--notre-conversation-text, 14px)' },
    '& :is([data-mention-chip="thread"], [data-mention-chip="file"])[data-state="known"]': { color: 'success-ink', backgroundColor: 'success-subtle' },
    '& [data-image-reference]': { color: 'accent', cursor: 'zoom-in', whiteSpace: 'nowrap' },
  }),
  // Slack's and iMessage's reply-in-place chip: who the field answers, quiet, and its × to write a normal message instead.
  answering: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.25,
    marginTop: 1,
    marginInline: 2,
    minHeight: '24px',
    paddingInline: 1,
    paddingInlineEnd: '2px',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'xs',
    phone: { marginInline: 1.5 },
  }),
  // The closed chip, on the same line at the same height: closing and opening it moves nothing below.
  answerInstead: css.class({
    position: 'relative',
    zIndex: 1,
    borderWidth: 0,
    paddingInlineEnd: '8px',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minHeight: 'tap', paddingInline: 1.5 },
    touch: { '&::after': { content: '""', position: 'absolute', inset: 'min(0px, calc((100% - 44px) / 2))' } },
  }),
  answeringName: css.class({ color: 'fg', fontWeight: 'medium' }),
  typedNote: css.class({ marginTop: 0.5, marginBottom: 0, marginInline: 2, color: 'fg-muted', fontSize: 'xs', phone: { marginInline: 1.5 } }),
  // A small × that keeps the chip one quiet line with a mouse. A phone draws the finger's 44 px square with a quiet border
  // (Linear's and GitHub's mobile dismiss buttons): a target nobody can see is a target nobody aims for. A touch screen
  // wider than a phone keeps the 20 px look and reaches 44 px through an invisible box.
  answeringClose: css.class({
    position: 'relative',
    // Over the field below it, so the hit box's lower half reaches the finger too.
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { width: 'tap', height: 'tap', borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', backgroundColor: 'bg' },
    // Grows the hit box to 44 px from whatever the drawn box is (none once it is drawn at 44).
    touch: { '&::after': { content: '""', position: 'absolute', inset: 'min(0px, calc((100% - 44px) / 2))' } },
  }),
  answeringIcon: css.class({ width: '12px', height: '12px' }),
  // The offered message stands where the placeholder would, grey; a completion follows the last letter. Neither shows
  // while the `@` or `/` list is open. The doubled attribute outranks every placeholder rule.
  suggestion: css.class({
    '&[data-suggestion][data-suggestion][data-empty="true"]::before': { content: 'attr(data-suggestion)', maxWidth: 'calc(100% - 64px)' },
    '&[data-suggestion-after]::after': { content: 'attr(data-suggestion-after)', color: 'fg-subtle', pointerEvents: 'none' },
    // The Tab key (or the arrow) stands at the field's end: the draft and the grey text wrap before it, never under it.
    '&[data-offered]': { paddingInlineEnd: '44px' },
    '&[aria-expanded="true"]::after': { content: 'none' },
  }),
  // t3code's small Tab key at the field's end: with a finger it is an arrow button with a 44 px target.
  suggestionAccept: css.class({
    position: 'absolute',
    insetInlineEnd: '8px',
    top: '10px',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '28px',
    height: '20px',
    paddingInline: '4px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { '&::after': { content: '""', position: 'absolute', inset: 'min(0px, calc((100% - 44px) / 2))' } },
  }),
  suggestionKey: css.class({ touch: { display: 'none' } }),
  suggestionArrow: css.class({ display: 'none', touch: { display: 'inline-flex' } }),
  /** The longer line of an empty field, only with a mouse and in a panel wide enough for the whole of it. */
  sendAllHint: css.class({
    wide: {
      hoverable: {
        '@container (inline-size >= 34rem)': { '&[data-empty="true"][data-send-all-hint]::before': { content: 'attr(data-send-all-hint)' } },
      },
    },
  }),
}

/**
 * What the empty field says: that a pasted file is still being read, then the answer the turn waits for, then what
 * Enter does now. Early returns keep it one line per state (no cascading ternary).
 */
const placeholderOf = (facts: ComposerFacts, answerAs: string): string => {
  if (facts.preparing > 0) return 'Preparing your files…'
  if (answerAs !== '') return 'Type your own answer…'
  if (facts.subagentWorking) return 'The subagent is working: a reply starts a turn of its own'
  // A side chat's box says only where the words go: with the hints behind it the line is cut off on a phone.
  if (!facts.busy && facts.sideChat) return 'Reply in side chat'
  if (!facts.busy) return `${facts.threadId === '' ? 'Ask anything' : 'Reply'}   @ mention · / commands`
  if (facts.answerWait) return 'Or write a message'
  if (facts.inLine) return facts.busyEnter === 'queue' ? 'Not started: messages go after this turn' : 'Not started: messages join this turn'
  // A thread the server has not made yet runs no turn: the words go after the first message, which nothing holds yet.
  if (facts.threadId === '') return 'Sent after your first message'
  // Without its id there is no turn to steer yet: a press waits in the queue.
  return facts.busyEnter === 'queue' || facts.runId === '' ? 'Queue a message for after this turn' : 'Steer the turn now'
}

/** The empty field while several messages wait, where a keyboard and the room for it are: `placeholderOf` stands elsewhere. */
const sendAllHintOf = (facts: ComposerFacts, answerAs: string): string | undefined => {
  if (facts.sendsQueued === 0 || facts.preparing > 0 || answerAs !== '' || facts.answerWait || facts.inLine) return undefined
  const typed = facts.busyEnter === 'queue' || facts.runId === '' ? 'queue a message' : 'steer the turn'
  return `Type to ${typed}, or press ${ShortcutKeys.sendNow()} to send all ${facts.sendsQueued} now`
}

const ComposerModel = Schema.Struct({
  facts: ComposerFacts,
  /** What the field shows: the person's own typing, ahead of the thread view's draw by the echoes still in flight. */
  draft: Schema.String,
  /** Drafts reported up and not drawn back yet, oldest first. */
  echoes: Schema.Array(Schema.String),
  /** What the field has to take off its front, once per `count`. */
  gone: SentDrafts,
  /** The tab's run control, as its card reads it (`run-control-facts.ts`). */
  run: RunControlFacts,
  /** The question whose Answering chip was closed (`composerAnswers`). */
  dismissed: Schema.String,
  /** The last question this field met: whether it answers that one was settled on arrival (`meets`). */
  met: Schema.String,
  /** The plugin registry's version: a binder that registers after the first frame draws on its change. */
  registry: Schema.Number,
  /** Cmd/Ctrl is held over the field: the seat previews steering instead of queueing. */
  modifierHeld: Schema.Boolean,
  panel: Schema.String,
  /** The last text a plugin offered (`ComposerSuggestion`); `ComposerSuggestions.current` says whether it still fits. */
  offer: Schema.NullOr(ComposerOffer),
  /** The offer Escape or the page's command left (`ComposerSuggestions.keyOf`). */
  offerDismissed: Schema.String,
})
type ComposerModel = typeof ComposerModel.Type

const ComposerDef = Html.component({
  name: 'Composer',
  props: ComposerProps,
  model: ComposerModel,
  message: ComposerMessage,
  events: ComposerEvents,
})

type Received = 'facts' | 'draft' | 'echoes' | 'gone'

/**
 * The field after the thread view drew `facts`: its own draft while the draw is one of its echoes, the drawn one otherwise.
 * A send, command or another thread replaced the draft (`draftReplaces`), so that draw is authoritative even when it equals
 * an echo the person cleared long before (owner 2026-12-21: the sent text stayed in the composer). A new thread getting its
 * id replaces nothing: the words typed since the first send are still on their way up as echoes.
 *
 * The draw that empties the field of a sent draft (`taken`) takes that draft only: words typed after it before the draw
 * came stay, and `typed` says them to the thread view, which holds them with the sent draft still in front.
 */
export const receive = (model: Pick<ComposerModel, Received>, facts: ComposerFacts): Pick<ComposerModel, Received> & { readonly typed?: string } => {
  const { gone } = model
  if (replacesDraft(model.facts, facts)) {
    const { taken } = facts
    const emptied = !opensAnother(model.facts, facts) && facts.draft === '' && taken !== null && model.draft.startsWith(taken)
    if (!emptied) return { facts, draft: facts.draft, echoes: [], gone }
    const typed = model.draft.slice(taken.length)
    const left = { facts, draft: typed, gone: { count: gone.count + 1, texts: [...gone.texts, taken] } }
    return typed === '' ? { ...left, echoes: [] } : { ...left, echoes: [...model.echoes, typed], typed }
  }
  // A draw that repeats the last drawn draft says nothing new: what was typed since is still on its way up.
  if (facts.draft === model.facts.draft) return { facts, draft: model.draft, echoes: model.echoes, gone }
  const field = adoptDrawn({ drawn: facts.draft, field: model.draft, echoes: model.echoes })
  return { facts, draft: field.field, echoes: field.echoes, gone }
}

/** The thread view opened another thread; a new thread that got its id is the same open. */
const opensAnother = (last: ComposerFacts, next: ComposerFacts): boolean => next.threadId !== last.threadId && next.opened !== last.opened

/** Another thread, or a send or command, replaced the draft between the two draws. */
const replacesDraft = (last: ComposerFacts, next: ComposerFacts): boolean => opensAnother(last, next) || next.draftReplaces !== last.draftReplaces

/** What the field reported: a letter typed before it gave up the sent drafts still has those drafts in front. */
export const reported = (model: Pick<ComposerModel, 'gone'>, message: { readonly value: string; readonly gone?: number | undefined }): string => {
  const front = inFront(model.gone, message.gone ?? model.gone.count).join('')
  return message.value.startsWith(front) ? message.value.slice(front.length) : message.value
}

/**
 * The field after the person typed. The thread view publishes a new draft before this field hears of it, so a key can
 * land in between: it belongs to the draft just published (`latest`), whose late arrival is then an echo, or it would
 * wipe what was typed. The old draft the field still showed is not part of it; after a send, the words typed behind the
 * sent draft are.
 */
const type = (model: Pick<ComposerModel, Received>, latest: ComposerFacts, message: { readonly value: string; readonly gone?: number | undefined }) => {
  const value = reported(model, message)
  // The texts the field gave up by now are never needed again.
  const gone = { count: model.gone.count, texts: inFront(model.gone, message.gone ?? model.gone.count) }
  if (!replacesDraft(model.facts, latest)) return { draft: value, echoes: [...model.echoes, value], gone }
  const { typed: _, ...next } = receive({ ...model, gone }, latest)
  if (next.gone !== gone) {
    const draft = reported(next, { value: message.value, gone: message.gone ?? gone.count })
    return { ...next, draft, echoes: [...next.echoes, draft] }
  }
  const draft = value.startsWith(model.draft) ? `${latest.draft}${value.slice(model.draft.length)}` : value
  return { ...next, draft, echoes: [latest.draft, draft] }
}

/**
 * The question the composer's words can answer: the run's own when it takes them and the form above the box does not show
 * it (that form answers it, Submit sends) and the reader may answer with no answer on its way; null writes a normal message.
 */
const answerable = (model: Pick<ComposerModel, 'facts' | 'run'>): Waiting | null => {
  const { question, pendingApproval, mayDecide, answering } = model.run
  if (model.facts.answerWait && mayDecide && !answering && question?.allowCustom === true && question.formAbove !== true)
    return { id: question.id, as: pendingApproval?.request?.agent || 'the agent', options: question.options.length, held: model.run.answerWaits ?? '' }
  return null
}

/** The question the composer's words would answer, as its Answering chip and the card read it. */
interface Waiting {
  readonly id: string
  readonly as: string
  readonly options: number
  readonly held: string
}

/** Tells the tab whose Answering chip is closed, for the page's commands and the composer's next mount. */
const publishDismissed = (panel: string, dismissed: string): void => {
  const channel = composerAnswers.of(panel)
  channel.publish({ ...channel.current(), dismissed })
}

/**
 * The field meets the question that waits. Words already in it were written to be a message, so the chip starts closed
 * and a send cannot turn them into the answer; the chip's own button does (RM-9). Settled once per question: one that is
 * read again leaves the person's choice, and an answer half typed, alone.
 */
const meets = (options: { readonly run: RunControlFacts; readonly draft: string; readonly met: string; readonly dismissed: string }) => {
  const id = options.run.question?.id ?? ''
  if (id === '' || id === options.met) return { met: options.met, dismissed: options.dismissed }
  return { met: id, dismissed: options.draft.trim() === '' ? options.dismissed : id }
}

type Send = Extract<typeof ComposerEvents.Type, { readonly _tag: 'Submitted' | 'SubmittedNow' | 'SubmittedQueue' }>

/**
 * A send under the Answering chip answers the question (the card adds its picks) and empties the field, unless a file of
 * that answer still holds it; any other goes up.
 */
const send = <S extends { emit(event: typeof ComposerEvents.Type): S }>(
  $: { readonly model: ComposerModel; evolve(fields: { draft: string; echoes: ReadonlyArray<string> }): S; emit(event: Send): S },
  event: Send,
): S => {
  const answered = sendAnswer({ panel: $.model.panel, custom: $.model.draft })
  if (answered === 'none') return $.emit(event)
  // Held: the note over the field says why, and the words stay in it.
  if (answered === 'held') return $.evolve({ draft: $.model.draft, echoes: $.model.echoes })
  return $.evolve({ draft: '', echoes: [...$.model.echoes, ''] }).emit(ComposerEvents.Typed({ value: '' }))
}

/** The suggestions plugins declare, read once per plugin registry version: a plugin turned on since is there. */
const suggestionsRead = new Map<number, ReadonlyArray<ComposerSuggestion>>()

const suggestionsOf = (registry: number) => {
  const known = suggestionsRead.get(registry)
  if (known !== undefined) return Effect.succeed(known)
  return KernelClient.use(client => client.invoke(uiContributions, { evaluated: false })).pipe(
    Effect.map(entries => ComposerSuggestions.of(entries)),
    Effect.tap(found =>
      Effect.sync(() => {
        suggestionsRead.clear()
        suggestionsRead.set(registry, found)
      }),
    ),
  )
}

type Asked = readonly [threadId: string, runId: string, draft: string, busy: boolean, registry: number]

/** A completion waits until the typing pauses; a message for the empty field is asked at once. */
const typingPause = '300 millis'

/**
 * One read of what plugins offer for the field now: every declared query of the kind it asks, side by side, the first
 * text in declaration order wins. A plugin that fails or has nothing offers nothing; the field is never an error.
 */
const readOffer = (asked: Asked) => {
  const [threadId, runId, draft, busy, registry] = asked
  const state = { threadId, runId, draft, busy }
  const ask = ComposerSuggestions.ask(state)
  if (ask === null) return Stream.empty
  const one = (suggestion: ComposerSuggestion) =>
    KernelClient.use(client => client.invokeById(suggestion.query.operation, ComposerSuggestions.inputOf(suggestion, state), { readOnly: true })).pipe(
      Effect.map(answer => ComposerSuggestions.textOf(suggestion, answer)),
      Effect.timeout('20 seconds'),
      Effect.orElseSucceed(() => ''),
      Effect.map(text => ({ source: `${suggestion.plugin}.${suggestion.id}`, text })),
    )
  const read = suggestionsOf(registry).pipe(
    Effect.flatMap(suggestions =>
      Effect.forEach(
        suggestions.filter(suggestion => suggestion.offers === ask.offers),
        one,
        { concurrency: 'unbounded' },
      ),
    ),
    Effect.map(texts => {
      const found = texts.find(each => each.text !== '')
      return ComposerMessage.Offered({ offer: found === undefined ? null : { ...found, offers: ask.offers, for: ask.for } })
    }),
    Effect.orElseSucceed(() => ComposerMessage.Offered({ offer: null })),
  )
  return Stream.fromEffect(ask.offers === 'typing' ? Effect.andThen(Effect.sleep(typingPause), read) : read)
}

/** The offer the field shows now, as the page's commands read it too. */
const shownOffer = (model: ComposerModel): ComposerOffer | null =>
  ComposerSuggestions.current({
    offer: model.offer,
    ask: ComposerSuggestions.ask({ threadId: model.facts.threadId, runId: model.facts.runId, draft: model.draft, busy: model.facts.busy }),
    dismissed: model.offerDismissed,
  })

const publishOfferDismissed = (panel: string, dismissed: string): void => {
  const channel = composerOffers.of(panel)
  channel.publish({ ...channel.current(), dismissed })
}

export const Composer = ComposerDef.make({
  init: $ => {
    const facts = composerChannels.of($.props.panel).current()
    const panel = $.props.panel
    const run = runControlChannels.of(panel).current()
    const { dismissed: closed } = composerAnswers.of(panel).current()
    const question = meets({ run, draft: facts.draft, met: '', dismissed: closed })
    if (question.dismissed !== closed) publishDismissed(panel, question.dismissed)
    return $.set({
      facts,
      draft: facts.draft,
      echoes: [],
      gone: { count: 0, texts: [] },
      run,
      ...question,
      registry: 0,
      modifierHeld: false,
      panel,
      offer: null,
      offerDismissed: composerOffers.of(panel).current().dismissed,
    })
  },
  subscriptions: $ => [
    Subscription.make('facts', composerChannels.of($.props.panel).changes.pipe(Stream.map(facts => ComposerMessage.Received({ facts })))),
    Subscription.make('run', runControlChannels.of($.props.panel).changes.pipe(Stream.map(run => ComposerMessage.ReceivedRun({ run })))),
    Subscription.make(
      'answer',
      composerAnswers.of($.props.panel).changes.pipe(Stream.map(answer => ComposerMessage.ReceivedAnswer({ dismissed: answer.dismissed }))),
    ),
    Subscription.make('registry', registryVersions.pipe(Stream.map(version => ComposerMessage.RegistryChanged({ version })))),
    Subscription.make(
      'offer',
      [$.model.facts.threadId, $.model.facts.runId, $.model.draft, $.model.facts.busy, $.model.registry] satisfies Asked,
      readOffer,
    ),
    Subscription.make(
      'offers',
      composerOffers.of($.props.panel).changes.pipe(Stream.map(offers => ComposerMessage.ReceivedOffers({ dismissed: offers.dismissed }))),
    ),
    Subscription.make(
      'modifier-blur',
      Stream.fromEventListener<Event>(globalThis, 'blur').pipe(Stream.map(() => ComposerMessage.ModifierHeld({ held: false }))),
    ),
  ],
  update: {
    Received: ($, { facts }) => {
      const { typed, ...field } = receive($.model, facts)
      // Another thread's draft meets the question afresh, whichever of the two arrived first.
      const question = opensAnother($.model.facts, facts)
        ? meets({ run: $.model.run, draft: field.draft, met: '', dismissed: $.model.dismissed })
        : { met: $.model.met, dismissed: $.model.dismissed }
      if (question.dismissed !== $.model.dismissed) publishDismissed($.model.panel, question.dismissed)
      const drawn = $.evolve({ ...field, ...question })
      return typed === undefined ? drawn : drawn.emit(ComposerEvents.Typed({ value: typed }))
    },
    ReceivedRun: ($, { run }) => {
      const question = meets({ run, draft: $.model.draft, met: $.model.met, dismissed: $.model.dismissed })
      if (question.dismissed !== $.model.dismissed) publishDismissed($.model.panel, question.dismissed)
      return $.evolve({ run, ...question })
    },
    ReceivedAnswer: ($, { dismissed }) => {
      const question = meets({ run: $.model.run, draft: $.model.draft, met: $.model.met, dismissed })
      if (question.dismissed !== dismissed) publishDismissed($.model.panel, question.dismissed)
      return $.evolve(question)
    },
    RegistryChanged: ($, { version }) => $.evolve({ registry: version }),
    ModifierHeld: ($, { held }) =>
      $.model.modifierHeld === held ? $.evolve({}) : $.evolve({ modifierHeld: held }).emit(ComposerEvents.ModifierHeld({ held })),
    Typed: ($, message) => {
      const typed = type($.model, composerChannels.of($.model.panel).current(), message)
      return $.evolve(typed).emit(ComposerEvents.Typed({ value: typed.draft }))
    },
    Recalled: ($, { step }) => $.emit(ComposerEvents.Recalled({ step })),
    OpenedImage: ($, { imageRef }) => $.emit(ComposerEvents.OpenedImage({ imageRef })),
    Submitted: $ => send($, ComposerEvents.Submitted()),
    SubmittedNow: $ => send($, ComposerEvents.SubmittedNow()),
    SubmittedQueue: $ => send($, ComposerEvents.SubmittedQueue()),
    // Only the bar's Send seat submits the form, and while a question waits it queues what it does not answer.
    SubmittedForm: $ => send($, $.model.facts.answerWait ? ComposerEvents.SubmittedQueue() : ComposerEvents.Submitted()),
    SharedRevision: ($, { draftId, seq }) => $.emit(ComposerEvents.SharedRevision({ draftId, seq })),
    EditedByOther: ($, { participant, at }) => $.emit(ComposerEvents.EditedByOther({ participant, at })),
    ClosedAnswering: $ => {
      const dismissed = answerable($.model)?.id ?? ''
      publishDismissed($.model.panel, dismissed)
      return $.evolve({ dismissed })
    },
    OpenedAnswering: $ => {
      publishDismissed($.model.panel, '')
      return $.evolve({ dismissed: '' })
    },
    Offered: ($, { offer }) => $.evolve({ offer }),
    AcceptedSuggestion: $ => {
      const offer = shownOffer($.model)
      if (offer === null) return $.evolve({})
      const draft = ComposerSuggestions.accept($.model.draft, offer)
      return $.evolve({ draft, echoes: [...$.model.echoes, draft] }).emit(ComposerEvents.Typed({ value: draft }))
    },
    DismissedSuggestion: ($, { key }) => {
      publishOfferDismissed($.model.panel, key)
      return $.evolve({ offerDismissed: key })
    },
    ReceivedOffers: ($, { dismissed }) => ($.model.offerDismissed === dismissed ? $.evolve({}) : $.evolve({ offerDismissed: dismissed })),
  },
  view: (h, model) => {
    const facts = model.facts
    const question = answerable(model)
    const as = question === null || question.id === model.dismissed ? '' : question.as
    // The page's commands (`page.composer.send`, `page.composer.answering.close`) read who the field answers here.
    const channel = composerAnswers.of(model.panel)
    const typing = as !== '' && model.draft.trim() !== ''
    // Who it would answer with the chip open again: the closed chip offers that in its place.
    const closed = as === '' && question !== null ? question.as : ''
    const held = as === '' ? '' : (question?.held ?? '')
    channel.publish({ ...channel.current(), as, closed, typing, held, question: as === '' ? '' : (question?.id ?? '') })
    // The page's `page.composer.suggestion.accept` takes what the field shows.
    const offer = shownOffer(model)
    const offers = composerOffers.of(model.panel)
    offers.publish({ ...offers.current(), shown: offer })
    // The card's choices step back while the field holds words; the field, where the eyes are, says why.
    const typedNote = held !== '' && typing ? held : typing && question !== null && question.options > 0 ? 'Your typed reply will be sent instead' : ''
    const id = (base: string) => (facts.scope === '' ? base : `${base}--${facts.scope}`)
    const quietPlaceholder =
      facts.preparing === 0 && as === '' && !facts.subagentWorking && !facts.busy ? (facts.threadId === '' ? 'Describe it in your words' : 'Reply') : undefined
    return h.div.children(
      ...(as === ''
        ? []
        : [
            h.div
              .key('answering')
              .attr('id', id('composer-answering'))
              .attr('data-part', 'composer-answering')
              .class(styles.answering)
              .children(
                h.span.children('Answering ', h.span.class(styles.answeringName).children(as)),
                h.button
                  .attr('type', 'button')
                  .attr('id', id('composer-answering-close'))
                  .attr('aria-label', 'Write a message instead')
                  .attr('data-tip', 'Write a message instead')
                  .class(styles.answeringClose)
                  .on('click', ComposerMessage.ClosedAnswering())
                  .children(h.span.attr('aria-hidden', 'true').class(`${iconMasks.close} ${styles.answeringIcon}`)),
              ),
          ]),
      ...(closed === ''
        ? []
        : [
            h.button
              .key('answer-instead')
              .attr('type', 'button')
              .attr('id', id('composer-answer-instead'))
              .attr('data-part', 'composer-answer-instead')
              .class(classes(styles.answering, styles.answerInstead))
              .on('click', ComposerMessage.OpenedAnswering())
              .children(`Answer ${closed} instead`),
          ]),
      ...(typedNote !== ''
        ? [
            h.p
              .key('typed-note')
              .attr('id', id('composer-typed-note'))
              .attr('data-part', 'composer-typed-note')
              .class(styles.typedNote)
              .attr('role', held === '' ? undefined : 'status')
              .children(typedNote),
          ]
        : []),
      // A card above the field (the thread.composer.lead slot): drawn on a new thread too, with the folder and host it runs on.
      ...slotItems(h, {
        slot: composerLeadSlot,
        params: { threadId: facts.threadId, project: facts.draftProject ?? '', host: facts.draftHost ?? '' },
        key: JSON.stringify(['lead', facts.threadId, facts.draftProject ?? '', facts.draftHost ?? '']),
      }),
      h.div
        .key('mentions')
        .attr('data-part', 'mentions')
        .attr('data-thread', facts.threadId)
        .attr('data-menu-id', id('mentions'))
        .onMount(Mentions({}).pipe(Mount.map(() => Component.noop))),
      h.form
        .key('composer')
        .attr('id', id('composer'))
        .attr('data-part', 'composer')
        // Words or files not sent yet: Focus panel's one-row composer opens for them (`thread-panel-part.ts`).
        .attr('data-holds-draft', model.draft !== '' || facts.pending.length > 0 ? '' : undefined)
        .class(styles.field)
        .on('submit', ComposerMessage.SubmittedForm())
        .children(
          Editor(h)
            .attr('id', id('message-draft'))
            .attr('data-part', 'composer-editor')
            // The draft survives a reload (`draft-store.ts`): a newer build may reload the page while it holds text.
            .attr('data-draft-kept', '')
            .class(classes(styles.input, PluginComposer.field, styles.sendAllHint, styles.suggestion))
            .attr('data-look-field', '')
            .attr('aria-label', 'Message')
            .attr('aria-busy', facts.preparing > 0 ? 'true' : 'false')
            .attr('placeholder', placeholderOf(facts, as))
            .attr('data-quiet-placeholder', quietPlaceholder)
            .attr('data-send-all-hint', sendAllHintOf(facts, as))
            .imageTokens(facts.pending.flatMap(file => (file.imageRef === undefined ? [] : [file.imageRef])))
            .sentDrafts(model.gone)
            // Before `value`, which then finds the draft already there and keeps the Undo history.
            .draftEdits(facts.draftEdits ?? null)
            .value(model.draft)
            .draftCaret(facts.draftCaret ?? null)
            .recalling(facts.recalling && facts.draft === model.draft)
            .suggestion(offer)
            .attr('data-offered', offer === null ? undefined : '')
            .on(ComposerEditor.dismissedSuggestion, ({ key }) => ComposerMessage.DismissedSuggestion({ key }))
            .on(ComposerEditor.drafted, typed => ComposerMessage.Typed(typed))
            .on(ComposerEditor.recalled, ({ step }) => ComposerMessage.Recalled({ step }))
            .on(ComposerEditor.openedImage, ({ imageRef }) => ComposerMessage.OpenedImage({ imageRef }))
            .on(composerSharedRevision, revision => ComposerMessage.SharedRevision(revision))
            .on(composerRemoteEdit, edit => ComposerMessage.EditedByOther(edit))
            .onMount(ComposerScroll.keep({ threadId: facts.threadId }).pipe(Mount.map(() => Component.noop)))
            .on(
              'keydown',
              ({ key, shift, alt, meta, ctrl, composing }) => {
                if (composing) return undefined
                if (key === 'Meta' || key === 'Control') {
                  return model.modifierHeld ? undefined : ComposerMessage.ModifierHeld({ held: true })
                }
                // While a turn runs (DSH): Enter does what `web.busyEnter` says (queue by default, or steer now), Alt+Enter
                // the other, Cmd/Ctrl+Enter steers now when Enter queues (and interrupts and sends now when Enter steers).
                const queue = ComposerMessage.SubmittedQueue()
                const steer = ComposerMessage.SubmittedNow()
                if (key === 'Enter' && alt && !shift && facts.busy) return facts.busyEnter === 'queue' ? steer : queue
                if (key !== 'Enter' || shift || alt) return undefined
                if (facts.busy && (meta || ctrl)) return facts.busyEnter === 'queue' && model.draft.trim() !== '' ? steer : ComposerMessage.SubmittedNow()
                if (!facts.busy) return ComposerMessage.Submitted()
                return facts.busyEnter === 'queue' ? queue : steer
              },
              { preventDefault: true },
            )
            .on('keyup', ({ key, meta, ctrl }) => {
              const held = meta || ctrl
              if (key === 'Meta' || key === 'Control' || !held) return model.modifierHeld ? ComposerMessage.ModifierHeld({ held: false }) : undefined
              return undefined
            })
            .on('blur', () => (model.modifierHeld ? ComposerMessage.ModifierHeld({ held: false }) : undefined)),
          ...(offer === null
            ? []
            : [
                h.button
                  .key('suggestion-accept')
                  .attr('type', 'button')
                  .attr('id', id('composer-suggestion-accept'))
                  .attr('data-part', 'composer-suggestion-accept')
                  .attr('aria-label', 'Use the suggestion')
                  .attr('data-tip', 'Use the suggestion (Tab)')
                  .class(styles.suggestionAccept)
                  .on('click', ComposerMessage.AcceptedSuggestion())
                  .children(
                    h.span.attr('aria-hidden', 'true').class(styles.suggestionKey).children('Tab'),
                    h.span
                      .attr('aria-hidden', 'true')
                      .class(styles.suggestionArrow)
                      .children(h.span.class(`${iconMasks.arrowRight} ${styles.answeringIcon}`)),
                  ),
              ]),
          // A field binder (the drafts plugin's shared draft) draws inside the form, keyed by thread: another thread is
          // another item; it reports through the field's events (`@notrecode/web-plugin/composer`).
          ...(facts.threadId === ''
            ? []
            : slotItems(h, { slot: composerBinderSlot, params: { threadId: facts.threadId }, key: `composer-binder:${facts.threadId}` })),
        ),
    )
  },
})
