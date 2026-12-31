import { Command, Component, Mount, UiSchema, type View } from '@effect/ui'
import { Html, HtmlCommand, HtmlSubscription } from '@effect/ui/html'
import type { AlertDialogParts } from '@effect/ui-kit'
import { AnswerFile, AnswerFileList } from '@notrecode/threads/contracts/answer-files'
import { answerPictures } from '@notrecode/threads/web/answer-pictures'
import { type Draft, DraftFiles, type FileAction, FileDraft, FileEvent, filesView, ReadPicture, UploadAnswer } from '@notrecode/threads/web/answer-files'
import { Attachments, Pending, PickedFile } from '@notrecode/threads/web/attachments'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, srOnly, truncate } from '@notrecode/web-plugin/design'
import { closeButton } from '@notrecode/web-plugin/dialog-chrome'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PageBridge } from '@notrecode/web-plugin/page-bridge'
import { SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'
import { Effect, Option, Schema, Stream } from 'effect'
import { type Mockup, MockupAnswer, MockupComment, MockupDecision, MockupPicks, Mockups } from '../mockup-contracts.ts'
import { questionsMarkMockup, questionsSendMockup } from '../question-contracts.ts'
import { type PagePart, pageDiff } from '../page-diff.ts'
import { AnswerOverlay } from './answer-overlay.ts'
import { mockupStyles as styles } from './mockup-styles.ts'
import { windowView } from './window-shell.ts'

/**
 * A mockup set over the whole window: one design decision at a time on one page that draws every pick combined. After the
 * `/mockup` pages of `@nkzw/design` (MIT, nkzw-tech/design; research/mockup-sets-2026-12-28.md): decisions at the side,
 * the options under the page, Choose moves on to the next open decision, comments pinned on the page itself.
 *
 * What nobody picked is drawn as recommended and said to be not chosen, so a drawing is never taken for an answer. Like the visual
 * review (`visual-review.ts`), every answer is saved as it is given and kept in this browser until the server has it; the
 * agent hears nothing until the person sends the set, which may still have open decisions.
 */

const Wanted = Schema.Struct({ ...MockupAnswer.fields, seen: Schema.NullOr(Schema.Int) })
type Wanted = typeof Wanted.Type
const Stored = Schema.Struct({ ...MockupAnswer.fields, at: Schema.Int })
type Stored = typeof Stored.Type

/** The comment being written: its words may still be empty or end in a space. */
const Card = Schema.Struct({ ...MockupComment.fields, words: Schema.String })
const Place = Schema.Struct({ x: Schema.Number, y: Schema.Number })

const MockupProps = Schema.Struct({
  /** The question's id. */
  id: Schema.String,
  title: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  callId: Schema.NullOr(Schema.String),
  page: Schema.NullOr(Schema.String),
  decisions: Schema.Array(MockupDecision),
  /** The comment it was sent with; '' for none. */
  comment: Schema.String,
  /** The files it was sent with, about the whole set. */
  attachments: AnswerFileList,
  /** Still takes answers; else it shows the ones it got. */
  open: Schema.Boolean,
})

/** One set as the window draws it: the thread's card and the Questions panel open the same component with it. */
export const mockupProps = (options: {
  readonly id: string
  readonly title: string
  readonly threadId: string | null
  readonly callId: string | null
  readonly mockup: Mockup
  readonly open: boolean
}): typeof MockupProps.Type => ({
  id: options.id,
  title: options.title,
  threadId: options.threadId,
  callId: options.callId,
  page: options.mockup.page,
  decisions: options.mockup.decisions,
  comment: options.mockup.comment ?? '',
  attachments: options.mockup.attachments ?? [],
  open: options.open,
})

export const MockupMessage = UiSchema.TaggedEnum({
  /** A decision by its place; one past the last is every pick together. */
  Picked: { index: Schema.Int },
  Stepped: { by: Schema.Int },
  SteppedToOpen: {},
  Showed: { option: Schema.String },
  SteppedOption: { by: Schema.Int },
  ToggledCompare: {},
  /** Side by side: every page at its real size, or fitted to its place. */
  ToggledZoom: {},
  /** Side by side: outlines what differs. */
  ToggledOutlines: {},
  Sized: { narrow: Schema.Boolean },
  ToggledAim: {},
  ToggledList: {},
  /** Chooses the option on screen; pressed on the chosen one it takes the choice back. */
  Chose: { option: Schema.String },
  /** Asks for something else, with this option as the closest; pressed again on it, that is taken back. */
  AskedChange: { option: Schema.String },
  Noted: { text: Schema.String },
  /** What an option's page says: where a comment points, where its pins are now, what it draws, Escape. */
  Heard: { option: Schema.String, said: PageBridge.Said },
  OpenedComment: { id: Schema.String },
  Worded: { text: Schema.String },
  CardDone: {},
  CardDeleted: {},
  Commented: { text: Schema.String },
  /** What a decision's files do, by the decision's id; '' is the whole set. */
  Files: FileEvent,
  /** Files pasted or dropped somewhere in the window: they go to what is on screen. */
  FilesAdded: { files: Schema.Array(PickedFile) },
  Dragged: { over: Schema.Boolean },
  /** The small copy of a picture attached before this window opened. */
  Pictured: { uri: Schema.String, dataUrl: Schema.String },
  /** Typing paused, or the person asks for another try. */
  SaveNow: {},
  Saved: { decision: Schema.String, mark: Schema.NullOr(Stored) },
  Refused: { decision: Schema.String, answer: MockupAnswer, message: Schema.String },
  SaveFailed: { message: Schema.String },
  SaveMine: {},
  DroppedMine: {},
  /** Closing although the last answer cannot be saved: this browser keeps it. */
  Left: {},
  Send: {},
  SendFailed: { message: Schema.String },
  Sent: {},
  /** Escape or the close button: what is open inside closes first. */
  Escaped: {},
  Closed: {},
  /** The focus is where it was asked to be, or a held key was let go by: nothing to do. */
  Focused: {},
})
type MockupMessage = typeof MockupMessage.Type

export const MockupEvents = UiSchema.TaggedEnum({
  Closed: {},
  /** The set was sent, or the server held something else: what is behind it reads again. */
  Changed: { sent: Schema.Boolean },
})

const { attachments: _attachments, previews: _previews, ...onTheWay } = FileDraft
const OnTheWay = Schema.Struct(onTheWay)

const Differing = Schema.Struct({ marks: Schema.Record(Schema.String, Schema.Array(Schema.String)), words: Schema.String })
const nothingDiffers: typeof Differing.Type = { marks: {}, words: '' }

const MockupModel = Schema.Struct({
  index: Schema.Int,
  /** The option on screen per decision, once the person looked at another than the picked one. */
  shown: MockupPicks,
  compare: Schema.Boolean,
  /** The screen has room for options side by side; a phone draws one at a time. */
  wide: Schema.Boolean,
  zoom: Schema.Boolean,
  outlines: Schema.Boolean,
  /** What each option's page says it draws, while outlines are asked for. */
  parts: Schema.Record(Schema.String, Schema.Array(PageBridge.Part)),
  /** What to outline on each option's page, and what the window says about it. */
  differing: Differing,
  narrow: Schema.Boolean,
  /** Comment mode: a press on the page points at something instead of using it. */
  aim: Schema.Boolean,
  list: Schema.Boolean,
  card: Schema.NullOr(Card),
  /** Where the page says each pin is; null for one whose element is not on it now. */
  pins: Schema.Record(Schema.String, Schema.NullOr(Place)),
  /** Answers given here that the server does not hold yet, by decision. */
  wanted: Schema.Record(Schema.String, Wanted),
  /** Answers the server confirmed here, until the props show them. */
  stored: Schema.Record(Schema.String, Stored),
  saving: Schema.NullOr(Schema.String),
  /** Answers the server did not take, each until the person saves it again or drops it. */
  refused: Schema.Array(Schema.Struct({ decision: Schema.String, answer: MockupAnswer, message: Schema.String })),
  comment: Schema.String,
  /** The files about the whole set. */
  attachments: Schema.Array(AnswerFile),
  /** Files on their way per place (a decision's id, '' for the whole set); the stored ones are in its answer. */
  files: Schema.Record(Schema.String, OnTheWay),
  /** What the tray draws of a stored file, by its address. */
  previews: Schema.Record(Schema.String, Pending),
  /** Files are being dragged over the window. */
  dropping: Schema.Boolean,
  problem: Schema.String,
  notice: Schema.String,
  after: Schema.Literals(['nothing', 'send', 'close']),
  sending: Schema.Boolean,
})
type MockupModel = typeof MockupModel.Type

const MockupDef = Html.component({ name: 'MockupSet', props: MockupProps, model: MockupModel, message: MockupMessage, events: MockupEvents })

const blank: MockupAnswer = { option: null, change: false, note: '', comments: [], attachments: [] }

const savedMark = (model: Pick<MockupModel, 'stored'>, decision: MockupDecision) => {
  const stored = model.stored[decision.id]

  return stored === undefined || (decision.mark?.at ?? 0) > stored.at ? decision.mark : stored
}

const answerOf = (model: Pick<MockupModel, 'stored' | 'wanted'>, decision: MockupDecision): MockupAnswer => {
  const { option, change, note, comments, attachments } = model.wanted[decision.id] ?? savedMark(model, decision) ?? blank

  return { option, change, note, comments, attachments }
}

/** The set as the person sees it answered, saved or not. */
const answered = (model: Pick<MockupModel, 'stored' | 'wanted'>, decisions: ReadonlyArray<MockupDecision>) =>
  decisions.map(decision => ({ ...decision, mark: { ...answerOf(model, decision), by: '', at: 0 } }))

/** The whole set's own place among the decisions: no decision has an empty id. */
const wholeSet = ''

const attachedTo = (model: Pick<MockupModel, 'stored' | 'wanted' | 'attachments'>, decision: MockupDecision | undefined) =>
  decision === undefined ? model.attachments : answerOf(model, decision).attachments

/** The files of one place as the shared answer files draw and change them. A picture not read yet stands in as a named file. */
const draftOf = (model: Pick<MockupModel, 'stored' | 'wanted' | 'attachments' | 'files' | 'previews'>, decision: MockupDecision | undefined): Draft => {
  const attachments = attachedTo(model, decision)
  const standIn = (file: AnswerFile): Pending => ({ name: file.name ?? 'File', mediaType: 'application/octet-stream', size: file.size ?? 0, dataUrl: '' })

  return {
    ...model.files[decision?.id ?? wholeSet],
    selected: [],
    custom: '',
    attachments,
    previews: attachments.map(file => model.previews[file.uri] ?? standIn(file)),
  }
}

/** Why the set cannot be sent yet, naming the place whose files it waits for; '' when it can. */
const heldBy = (model: Pick<MockupModel, 'files'>, decisions: ReadonlyArray<MockupDecision>): string => {
  for (const [place, files] of Object.entries(model.files)) {
    const why = DraftFiles.heldBy(files)
    if (why !== '') return `${decisions.find(each => each.id === place)?.title ?? 'The whole set'}: ${why}`
  }

  return ''
}

const Unsaved = Schema.fromJsonString(
  Schema.Struct({ wanted: Schema.Record(Schema.String, Wanted), comment: Schema.String, attachments: Schema.Array(AnswerFile) }),
)
const decodeUnsaved = Schema.decodeUnknownOption(Unsaved)
const encodeUnsaved = Schema.encodeSync(Unsaved)

/** What the server does not hold yet, kept in this browser, so a reload or a lost connection takes no words with it. */
class UnsavedMockup {
  private static readonly key = (id: string) => `notrecode.mockup.unsaved.${id}`

  static readonly keep = (id: string, model: Pick<MockupModel, 'wanted' | 'comment' | 'attachments' | 'refused'>) => {
    // A refused answer is still only here: what it goes on top of is asked when the person says "save mine".
    const wanted = { ...Object.fromEntries(model.refused.map(each => [each.decision, { ...each.answer, seen: null }])), ...model.wanted }
    const { comment, attachments } = model
    try {
      if (Object.keys(wanted).length === 0 && comment === '' && attachments.length === 0) globalThis.localStorage?.removeItem(UnsavedMockup.key(id))
      else globalThis.localStorage?.setItem(UnsavedMockup.key(id), encodeUnsaved({ wanted, comment, attachments }))
    } catch {
      // Storage refused: an unsaved answer lasts as long as this page.
    }
  }

  static readonly read = (id: string, decisions: ReadonlyArray<MockupDecision>): Pick<MockupModel, 'wanted' | 'comment' | 'attachments'> => {
    try {
      const kept = Option.getOrUndefined(decodeUnsaved(globalThis.localStorage?.getItem(UnsavedMockup.key(id))))
      if (kept === undefined) return { wanted: {}, comment: '', attachments: [] }
      // One that did arrive after all is no longer unsaved.
      const wanted = Object.entries(kept.wanted).filter(([name, answer]) => {
        const decision = decisions.find(each => each.id === name)

        return decision !== undefined && Mockups.answerProblem(decision, answer) === undefined && !Mockups.sameAnswer(decision.mark, answer)
      })

      return { wanted: Object.fromEntries(wanted), comment: kept.comment, attachments: kept.attachments }
    } catch {
      return { wanted: {}, comment: '', attachments: [] }
    }
  }
}

/** `questions.markMockup` for one decision. */
export class SaveMockupMark extends Command.Service<SaveMockupMark>()('mockup/SaveMark', {
  args: { id: Schema.String, decision: Schema.String, answer: MockupAnswer, seen: Schema.NullOr(Schema.Int) },
  success: MockupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input =>
        client.invoke(questionsMarkMockup, input).pipe(
          Effect.match({
            onSuccess: question => {
              const mark = question.mockup?.decisions.find(each => each.id === input.decision)?.mark ?? null

              return MockupMessage.Saved({ decision: input.decision, mark })
            },
            onFailure: error =>
              error._tag === 'QuestionRefused'
                ? MockupMessage.Refused({ decision: input.decision, answer: input.answer, message: describeError(error) })
                : MockupMessage.SaveFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `questions.sendMockup`, shown settled at once in every view of the question. */
export class SendMockup extends Command.Service<SendMockup>()('mockup/Send', {
  args: {
    id: Schema.String,
    threadId: Schema.NullOr(Schema.String),
    callId: Schema.NullOr(Schema.String),
    seen: Schema.Array(Schema.NullOr(Schema.Int)),
    selected: Schema.String,
    custom: Schema.String,
    comment: Schema.String,
    /** The files about the whole set, then every file of the set as the answer shows them. */
    attachments: Schema.Array(AnswerFile),
    files: Schema.Array(AnswerFile),
  },
  success: MockupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, threadId, callId, seen, selected, custom, comment, attachments, files }) =>
        AnswerOverlay.answerOptimistically({
          client,
          answers: [{ id, threadId, callId, selected: [selected], custom, ...(files.length === 0 ? {} : { attachments: files }) }],
          write: client.invoke(questionsSendMockup, {
            id,
            seen,
            ...(comment === '' ? {} : { comment }),
            ...(attachments.length === 0 ? {} : { attachments }),
          }),
        }).pipe(
          Effect.match({
            onSuccess: () => MockupMessage.Sent(),
            onFailure: error => MockupMessage.SendFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Typed words are saved once typing rests. */
export const SaveMockupSoon = Command.make('MockupSaveSoon', { args: {}, mode: 'switch' }, () =>
  Effect.sleep('600 millis').pipe(Effect.as(MockupMessage.SaveNow())),
)

/** Choose keeps the focus while the arrows walk through options and decisions, so Enter is the button's own press. */
const ChooseButton = Html.ref('MockupChoose', 'button')
const focusChoose = HtmlCommand.focus(ChooseButton, () => MockupMessage.Focused())
/** Opening Compare leaves its cards at the top. */
const focusChooseInPlace = HtmlCommand.focus(ChooseButton, () => MockupMessage.Focused(), { preventScroll: true })
const SendButton = Html.ref('MockupSend', 'button')
const focusSend = HtmlCommand.focus(SendButton, () => MockupMessage.Focused())
const CardWords = Html.ref('MockupCardWords', 'textarea')
const focusCard = HtmlCommand.focus(CardWords, () => MockupMessage.Focused())
const Note = Html.ref('MockupNote', 'textarea')
const focusNote = HtmlCommand.focus(Note, () => MockupMessage.Focused())
/** In comment mode the page has the focus, so Tab walks its elements and Enter picks one. */
const PageFrame = Html.ref('MockupPage', 'iframe')
const focusPage = HtmlCommand.focus(PageFrame, () => MockupMessage.Focused())

/** The repeat of a key still held from the last press answers nothing. */
const heldKey = (key: { readonly key: string; readonly repeat: boolean }) =>
  key.repeat && (key.key === 'Enter' || key.key === ' ') ? MockupMessage.Focused() : undefined

const shortcuts: ReadonlyArray<{ readonly key: string; readonly message: MockupMessage }> = [
  { key: 'ArrowLeft', message: MockupMessage.SteppedOption({ by: -1 }) },
  { key: 'ArrowRight', message: MockupMessage.SteppedOption({ by: 1 }) },
  { key: 'ArrowUp', message: MockupMessage.Stepped({ by: -1 }) },
  { key: 'ArrowDown', message: MockupMessage.Stepped({ by: 1 }) },
  { key: 'k', message: MockupMessage.Stepped({ by: -1 }) },
  { key: 'j', message: MockupMessage.Stepped({ by: 1 }) },
  { key: 'n', message: MockupMessage.SteppedToOpen() },
  { key: 's', message: MockupMessage.ToggledCompare() },
  { key: 'z', message: MockupMessage.ToggledZoom() },
  { key: 'o', message: MockupMessage.ToggledOutlines() },
  { key: 'c', message: MockupMessage.ToggledAim() },
]

const nothingAnswered = (model: Parameters<typeof attachedTo>[0] & { readonly comment: string }, decisions: ReadonlyArray<MockupDecision>) =>
  model.comment.trim() === '' && model.attachments.length === 0 && decisions.every(each => Mockups.sameAnswer(answerOf(model, each), null))

/** Where the options of a decision fit beside each other; a phone draws one at a time. */
const wideScreen = () => globalThis.matchMedia?.('(min-width: 768px)').matches ?? false

/**
 * Where the options of a decision differ, once every page said what it draws. Two are marked against each other; of more,
 * each is marked against the recommended one, or the first.
 */
const differingOf = (decision: MockupDecision, parts: Readonly<Record<string, ReadonlyArray<PagePart>>>): typeof Differing.Type => {
  const base = decision.recommended?.option ?? decision.options[0]?.id ?? ''
  const mine = parts[base]
  const others = decision.options.filter(option => option.id !== base)
  if (mine === undefined || others.some(option => parts[option.id] === undefined)) return nothingDiffers
  const diffs = others.map(option => ({ id: option.id, diff: pageDiff(mine, parts[option.id] ?? []) }))
  const named = (kind: 'most' | 'same') => diffs.flatMap(({ diff, id }) => (diff.kind === kind ? [Mockups.optionName(decision, id)] : []))
  const [most, same] = [named('most'), named('same')]
  const against = Mockups.optionName(decision, base)
  const marks: Record<string, ReadonlyArray<string>> = {}
  for (const { diff, id } of diffs) if (diff.kind === 'parts') marks[id] = diff.other
  const [only] = diffs
  if (diffs.length === 1 && only?.diff.kind === 'parts') marks[base] = only.diff.mine
  const words = [
    ...(Object.keys(marks).length === 0 ? [] : [`Outlined: what differs from ${against}.`]),
    ...(most.length === 0 ? [] : [`Too much differs from ${against} to outline: ${most.join(', ')}.`]),
    ...(same.length === 0 ? [] : [`Drawn the same as ${against}: ${same.join(', ')}.`]),
  ]

  return { marks, words: words.join(' ') }
}

/** Pages at their real size are moved sideways together; up and down they tell each other (`SandboxedPage.live`). */
export const SidewaysTogether = Mount.makeStream('MockupSidewaysTogether', { args: {} }, (panes: HTMLElement) =>
  Stream.callback<MockupMessage>(() =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const moved = ({ target }: Event) => {
          if (!(target instanceof HTMLElement) || !target.hasAttribute('data-mockup-view')) return
          for (const other of panes.querySelectorAll('[data-mockup-view]')) if (other !== target) other.scrollLeft = target.scrollLeft
        }
        panes.addEventListener('scroll', moved, true)

        return moved
      }),
      moved => Effect.sync(() => panes.removeEventListener('scroll', moved, true)),
    ).pipe(Effect.andThen(Effect.never)),
  ),
)

/** Several decisions end on the page with every pick together; a single one is that page already. */
const placesOf = (decisions: ReadonlyArray<MockupDecision>) => (decisions.length > 1 ? decisions.length + 1 : decisions.length)

export const MockupSetNoDeps = MockupDef.make({
  init: $ => {
    const { id, decisions, open } = $.props
    const kept = open ? UnsavedMockup.read(id, decisions) : { wanted: {}, comment: $.props.comment, attachments: $.props.attachments }
    const seen = answered({ stored: {}, wanted: kept.wanted }, decisions)
    const first = seen.findIndex(decision => Mockups.state(decision) === 'open')
    const index = first < 0 ? placesOf(decisions) - 1 : first
    const wide = wideScreen()
    const started = $.set({
      index,
      shown: {},
      compare: open && wide && index < decisions.length,
      wide,
      zoom: false,
      outlines: false,
      parts: {},
      differing: nothingDiffers,
      narrow: false,
      aim: false,
      list: false,
      card: null,
      pins: {},
      wanted: kept.wanted,
      stored: {},
      saving: null,
      refused: [],
      comment: kept.comment,
      attachments: kept.attachments,
      files: {},
      previews: {},
      dropping: false,
      problem: '',
      notice: '',
      after: 'nothing',
      sending: false,
    })

    return Object.keys(kept.wanted).length === 0 ? started : started.run(SaveMockupSoon.make())
  },
  update: ($, message) => {
    const { id, decisions, open } = $.props
    type Patch = Partial<MockupModel>
    const decision = decisions[$.model.index]
    const picks = Mockups.picks(answered($.model, decisions))
    const shown = decision === undefined ? '' : ($.model.shown[decision.id] ?? picks[decision.id] ?? '')
    /** Side by side or one at a time: other frames, so what the last ones said of themselves is over. */
    const looking = (compare: boolean): Patch => ({ compare, wide: wideScreen(), pins: {}, parts: {}, differing: nothingDiffers })
    /** A phone writes comments and notes on the large page; beside each other each option takes its own. */
    const whereWords = (): Patch => ($.model.compare && !$.model.wide ? looking(false) : {})
    const at = (index: number): Patch => {
      const isDecision = index < decisions.length

      return { ...looking(open && wideScreen() && isDecision), index, card: null, list: false, notice: '', aim: isDecision && $.model.aim }
    }
    const wanting = (target: MockupDecision, change: Partial<MockupAnswer>): Patch => ({
      wanted: {
        ...$.model.wanted,
        [target.id]: {
          ...answerOf($.model, target),
          ...change,
          seen: $.model.wanted[target.id]?.seen ?? savedMark($.model, target)?.at ?? null,
        },
      },
    })
    /**
     * Applies `patch`, then does what is due: saves one answer the server does not hold (one at a time, so each names the
     * one before it), and once none is left, sends or closes when that waits.
     */
    const settle = (patch: Patch) => {
      const model = { ...$.model, ...patch }
      if (open) UnsavedMockup.keep(id, model)
      if (model.saving !== null || model.sending) return $.evolve(patch)
      const due = Object.entries(model.wanted)[0]
      if (due !== undefined) {
        const [name, { seen, ...answer }] = due

        return $.evolve({ ...patch, saving: name, problem: '' }).run(
          SaveMockupMark.make({ id, decision: name, answer: { ...answer, note: answer.note.trim() }, seen }),
        )
      }
      if (model.after === 'nothing') return $.evolve(patch)
      if (model.after === 'close') return $.evolve({ ...patch, after: 'nothing' }).emit(MockupEvents.Closed())
      const held = heldBy(model, decisions)
      if (held !== '') return $.evolve({ ...patch, after: 'nothing', notice: held })
      const said = Mockups.summary(answered(model, decisions), model.comment, model.attachments)

      return $.evolve({ ...patch, after: 'nothing', sending: true, problem: '' }).run(
        SendMockup.make({
          id,
          threadId: $.props.threadId,
          callId: $.props.callId,
          seen: decisions.map(each => savedMark(model, each)?.at ?? null),
          selected: said.selected,
          custom: said.custom,
          comment: model.comment.trim(),
          attachments: model.attachments,
          files: said.files,
        }),
      )
    }
    /** Words: kept in this browser at the letter, saved once typing rests. */
    const typed = (patch: Patch) => {
      UnsavedMockup.keep(id, { ...$.model, ...patch })

      return $.evolve(patch).run(SaveMockupSoon.make())
    }
    const goTo = (index: number) => {
      const place = Math.min(placesOf(decisions) - 1, Math.max(0, index))
      const patch = at(place)
      const step = $.evolve(patch)
      if (!open) return step
      if (place >= decisions.length) return step.run(focusSend)

      return step.run(patch.compare === true ? focusChooseInPlace : focusChoose)
    }
    const close = () => {
      const held = heldBy($.model, decisions)
      const leaving = `${held} Close again to leave them out.`
      if (held !== '' && $.model.notice !== leaving) return $.evolve({ notice: leaving })

      return Object.keys($.model.wanted).length > 0 || $.model.saving !== null ? settle({ after: 'close' }) : $.emit(MockupEvents.Closed())
    }
    /** Escape: what is open inside closes first, then an option looked at alone goes back beside the others. */
    const back = () => {
      if ($.model.card !== null) return settle({ card: null })
      if ($.model.aim) return $.evolve({ aim: false })
      if ($.model.list) return $.evolve({ list: false })
      const beside = open && decision !== undefined && wideScreen()
      if ($.model.compare === beside) return close()
      const step = $.evolve(looking(beside))

      return open ? step.run(focusChooseInPlace) : step
    }
    const filed = (event: Schema.Struct.Type<typeof FileEvent>, patch: Patch = {}) => {
      const target = decisions.find(each => each.id === event.id)
      if (busy || (target === undefined && event.id !== wholeSet)) return $
      const { draft, command } = DraftFiles.change(draftOf($.model, target), event, MockupMessage.Files)
      const { attachments = [], previews = [], selected: _, custom: __, ...way } = draft
      const drawn = attachments.flatMap((file, index) => {
        const preview = previews[index]

        return preview === undefined || preview.dataUrl === '' ? [] : [[file.uri, preview] as const]
      })
      const next: Patch = {
        ...patch,
        notice: '',
        files: { ...$.model.files, [event.id]: way },
        previews: { ...$.model.previews, ...Object.fromEntries(drawn) },
      }
      const same = JSON.stringify(attachments) === JSON.stringify(attachedTo($.model, target))
      const step = same ? $.evolve(next) : settle({ ...next, ...(target === undefined ? { attachments } : wanting(target, { attachments })) })

      return command === undefined ? step : step.run(command)
    }
    const withoutCard = (patch: Patch = {}): Patch => ({ card: null, ...patch })
    const busy = $.model.sending || !open

    return MockupMessage.match(message, {
      Picked: ({ index }) => goTo(index),
      Stepped: ({ by }) => goTo($.model.index + by),
      SteppedToOpen: () => {
        const waiting = answered($.model, decisions).flatMap((each, index) => (Mockups.state(each) === 'open' ? [index] : []))

        return goTo(waiting.find(index => index > $.model.index) ?? waiting[0] ?? placesOf(decisions) - 1)
      },
      Showed: ({ option }) =>
        decision === undefined ? $ : $.evolve({ shown: { ...$.model.shown, [decision.id]: option }, card: null, notice: '', ...looking(false) }),
      SteppedOption: ({ by }) => {
        if (decision === undefined) return $
        const { options } = decision
        const index = options.findIndex(option => option.id === shown)
        const next = options[(index + by + options.length) % options.length]
        if (next === undefined) return $
        const step = $.evolve({ shown: { ...$.model.shown, [decision.id]: next.id }, card: null, notice: '' })

        return open ? step.run(focusChoose) : step
      },
      ToggledCompare: () => {
        if (decision === undefined) return $
        const step = $.evolve({ ...looking(!$.model.compare), aim: false, card: null })

        return open ? step.run(focusChooseInPlace) : step
      },
      ToggledZoom: () => ($.model.compare && $.model.wide ? $.evolve({ zoom: !$.model.zoom }) : $),
      ToggledOutlines: () => ($.model.compare && $.model.wide ? $.evolve({ outlines: !$.model.outlines, parts: {}, differing: nothingDiffers }) : $),
      Sized: ({ narrow }) => $.evolve({ narrow }),
      ToggledAim: () => {
        if (busy || decision === undefined) return $
        const aim = !$.model.aim
        const step = $.evolve({ aim, card: null, ...whereWords() })

        return aim ? step.run(focusPage) : step
      },
      ToggledList: () => $.evolve({ list: !$.model.list }),
      Chose: ({ option }) => {
        if (busy || decision === undefined) return $
        const answer = answerOf($.model, decision)
        if (answer.option === option && !answer.change) return settle({ ...wanting(decision, { option: null }), notice: '' })
        const patch = wanting(decision, { option, change: false })
        const after = answered({ ...$.model, ...patch }, decisions)
        const waiting = after.flatMap((each, index) => (Mockups.state(each) === 'open' ? [index] : []))
        const next = waiting.find(index => index > $.model.index) ?? waiting[0] ?? placesOf(decisions) - 1
        const { [decision.id]: _, ...rest } = $.model.shown

        const place = at(next)
        const focus = place.compare === true ? focusChooseInPlace : focusChoose

        return settle({ ...place, ...patch, shown: rest }).run(waiting.length === 0 ? focusSend : focus)
      },
      AskedChange: ({ option }) => {
        if (busy || decision === undefined) return $
        const answer = answerOf($.model, decision)
        if (answer.change && answer.option === option) return settle({ ...wanting(decision, { change: false, option: null }), notice: '' })

        return settle({
          ...wanting(decision, { change: true, option }),
          shown: { ...$.model.shown, [decision.id]: option },
          notice: '',
        }).run(focusNote)
      },
      Noted: ({ text }) => (busy || decision === undefined ? $ : typed(wanting(decision, { note: text }))),
      Heard: ({ option, said }) => {
        // Beside each other every page speaks for its own pins only.
        if (said.type === 'notre.page-pins')
          return said.pins.length === 0 ? $ : $.evolve({ pins: { ...$.model.pins, ...Object.fromEntries(said.pins.map(pin => [pin.id, pin.at])) } })
        if (said.type === 'notre.page-parts') {
          if (decision === undefined || !$.model.outlines) return $
          const parts = { ...$.model.parts, [option]: said.parts }

          return $.evolve({ parts, differing: differingOf(decision, parts) })
        }
        if (said.type === 'notre.page-escape') return back()
        if (said.type !== 'notre.page-spot' || busy || decision === undefined || !$.model.aim) return $
        const { type: _, width, ...spot } = said
        const on = option === '' ? shown : option
        const comments = answerOf($.model, decision).comments
        const taken = new Set(comments.map(each => each.id))
        let number = comments.length + 1
        while (taken.has(`${decision.id}-${String(number)}`)) number++

        return $.evolve({
          card: { id: `${decision.id}-${String(number)}`, words: '', spot, picks: { ...picks, [decision.id]: on }, width },
          shown: { ...$.model.shown, [decision.id]: on },
        }).run(focusCard)
      },
      OpenedComment: ({ id: name }) => {
        const found = decision === undefined ? undefined : answerOf($.model, decision).comments.find(each => each.id === name)
        if (decision === undefined || found === undefined) return $
        const drawn = found.picks[decision.id] ?? shown

        return $.evolve({ card: found, shown: { ...$.model.shown, [decision.id]: drawn }, ...whereWords() }).run(focusCard)
      },
      Worded: ({ text }) => {
        const { card } = $.model
        if (busy || decision === undefined || card === null) return $
        const { comments } = answerOf($.model, decision)
        const words = text.trim()
        const next = { ...card, words }
        const others = comments.filter(each => each.id !== card.id)
        const kept = comments.some(each => each.id === card.id) ? comments.map(each => (each.id === card.id ? next : each)) : [...comments, next]

        return typed({ card: { ...card, words: text }, ...wanting(decision, { comments: words === '' ? others : kept }) })
      },
      CardDone: () => settle(withoutCard()),
      CardDeleted: () => {
        const { card } = $.model
        if (busy || decision === undefined || card === null) return $
        const { comments } = answerOf($.model, decision)

        return comments.some(each => each.id === card.id)
          ? settle(withoutCard(wanting(decision, { comments: comments.filter(each => each.id !== card.id) })))
          : $.evolve(withoutCard())
      },
      Commented: ({ text }) => {
        if (busy) return $
        UnsavedMockup.keep(id, { ...$.model, comment: text })

        return $.evolve({ comment: text, notice: '' })
      },
      Files: event => filed(event),
      FilesAdded: ({ files }) =>
        filed(
          { id: decision?.id ?? wholeSet, threadId: $.props.threadId ?? '', action: { _tag: 'Add', files } },
          { dropping: false, ...(files.length === 0 ? {} : whereWords()) },
        ),
      Dragged: ({ over }) => $.evolve({ dropping: over && !busy }),
      Pictured: ({ uri, dataUrl }) => {
        const file = [...$.model.attachments, ...decisions.flatMap(each => answerOf($.model, each).attachments)].find(each => each.uri === uri)
        if (file === undefined || dataUrl === '') return $
        const preview = { name: file.name ?? 'File', mediaType: file.mediaType ?? 'image/png', size: file.size ?? 0, dataUrl }

        return $.evolve({ previews: { ...$.model.previews, [uri]: preview } })
      },
      SaveNow: () => settle({}),
      Saved: ({ decision: name, mark }) => {
        const held = $.model.wanted[name]
        const { [name]: _, ...rest } = $.model.wanted
        // Changed again while it was being saved: the next save goes on top of this one.
        const wanted = held === undefined || Mockups.sameAnswer(held, mark) ? rest : { ...rest, [name]: { ...held, seen: mark?.at ?? null } }

        // The words stay as typed: the server keeps them trimmed, and that copy would eat the space before the next word.
        const typed = mark === null || held === undefined || name in wanted ? mark : { ...mark, note: held.note }

        return settle({ saving: null, wanted, problem: '', ...(typed === null ? {} : { stored: { ...$.model.stored, [name]: typed } }) })
      },
      Refused: ({ decision: name, answer, message: why }) => {
        const { [name]: _, ...wanted } = $.model.wanted
        const refused = [...$.model.refused.filter(each => each.decision !== name), { decision: name, answer, message: why }]

        return settle({ saving: null, wanted, after: 'nothing', refused }).emit(MockupEvents.Changed({ sent: false }))
      },
      SaveFailed: ({ message: why }) => $.evolve({ saving: null, after: 'nothing', problem: why }),
      SaveMine: () => {
        const [mine, ...refused] = $.model.refused
        const target = decisions.find(each => each.id === mine?.decision)

        return mine === undefined || target === undefined ? $ : settle({ refused, ...wanting(target, mine.answer) })
      },
      DroppedMine: () => settle({ refused: $.model.refused.slice(1) }),
      Left: () => $.emit(MockupEvents.Closed()),
      Send: () => {
        if (busy) return $
        const held = heldBy($.model, decisions)
        if (held !== '') return $.evolve({ notice: held })
        if (nothingAnswered($.model, decisions))
          return $.evolve({ notice: 'Nothing is answered yet: choose an option, ask for a change, write a comment or attach a file, then send.' })

        return settle({ after: 'send', notice: '', card: null })
      },
      Sent: () => {
        UnsavedMockup.keep(id, { wanted: {}, refused: [], comment: '', attachments: [] })

        return $.evolve({ sending: false }).emit(MockupEvents.Changed({ sent: true }), MockupEvents.Closed())
      },
      SendFailed: ({ message: why }) => $.evolve({ sending: false, problem: why }).emit(MockupEvents.Changed({ sent: false })),
      Escaped: () => back(),
      Closed: () => close(),
      Focused: () => $,
    })
  },
  subscriptions: () => [HtmlSubscription.shortcuts(shortcuts)],
  view: (h, model) => {
    const { id, decisions, open, page, title } = h.props
    const seen = answered(model, decisions)
    const picks = Mockups.picks(seen)
    const progress = Mockups.progress(seen)
    const decision = seen[model.index]
    const shown = decision === undefined ? '' : (model.shown[decision.id] ?? picks[decision.id] ?? '')
    const drawnPicks = decision === undefined ? picks : { ...picks, [decision.id]: shown }
    const comments = decision?.mark.comments ?? []
    const places = placesOf(decisions)
    const comparing = decision !== undefined && model.compare
    const beside = comparing && model.wide
    const icon = (glyph: string) => h.span.class(glyph).attr('aria-hidden', 'true')
    const press = (kind: keyof typeof buttonClasses, message: MockupMessage) => h.button.attr('type', 'button').class(buttonClasses[kind]).on('click', message)
    const htmlOf = (target: MockupDecision | undefined, option: string) => page ?? target?.options.find(each => each.id === option)?.page ?? ''

    /** What a row says under its name. Only an answer, a file or the task on screen earns a line; the rest is said to a screen reader. */
    const stateOf = (each: (typeof seen)[number], isCurrent: boolean) => {
      const state = Mockups.state(each)
      const { attachments, comments: said, option } = each.mark
      const name = option === null ? '' : Mockups.optionName(each, option)
      if (state === 'chosen') return { tone: 'chosen', spoken: '', text: name }
      if (state === 'change') return { tone: 'change', spoken: 'To change: ', text: name }
      if (each.earlier !== null) return { tone: 'updated', spoken: '', text: 'Updated, choose again' }
      const count = (many: number, one: string) => (many === 0 ? [] : [`${String(many)} ${many === 1 ? one : `${one}s`}`])
      const given = [...count(said.length, 'comment'), ...count(attachments.length, 'file')].join(', ')
      // The page with every pick draws an option for this one too: say which, so the drawing is not taken for a pick.
      if (decision === undefined) return { tone: 'open', spoken: '', text: `${Mockups.optionName(each, picks[each.id] ?? '')}, not chosen` }

      return { tone: 'open', spoken: 'Not chosen. ', text: given === '' && isCurrent ? each.task : given }
    }

    const railView = () => {
      const row = (index: number, name: string, { spoken, text, tone }: ReturnType<typeof stateOf>) =>
        h.button
          .attr('type', 'button')
          .class(styles.row)
          .attr('data-mockup-decision', decisions[index]?.id ?? 'together')
          .attr('aria-current', index === model.index ? 'true' : undefined)
          .on('click', MockupMessage.Picked({ index }))
          .children(
            h.span.class(styles.rowText).children(
              h.span.class(styles.rowTitle).children(name),
              h.span
                .class(styles.rowState)
                .attr('data-state', tone)
                .children(spoken !== '' && h.span.class(srOnly).children(spoken), text),
            ),
            (tone === 'chosen' || tone === 'change') &&
              h.span
                .class(`${tone === 'chosen' ? iconMasks.check : iconMasks.pencil} ${styles.rowMark}`)
                .attr('data-state', tone)
                .attr('aria-hidden', 'true'),
          )

      return h.nav
        .key('rail')
        .class(styles.rail)
        .attr('aria-label', 'Decisions')
        .attr('data-open', String(model.list))
        .children(
          h.ol.class(styles.list).children(
            ...seen.map((each, index) => h.li.key(each.id).children(row(index, each.title, stateOf(each, index === model.index)))),
            places > decisions.length &&
              h.li
                .key('together')
                .class(styles.together)
                .children(row(decisions.length, 'All together', { tone: 'open', spoken: '', text: '' })),
          ),
          open &&
            places > decisions.length &&
            h.div
              .key('foot')
              .class(styles.railFoot)
              .children(
                h.span.attr('aria-hidden', 'true').children(progress),
                seen.some((each, index) => index !== model.index && Mockups.state(each) === 'open') &&
                  press('ghostSm', MockupMessage.SteppedToOpen())
                    .attr('aria-keyshortcuts', 'N')
                    .attr('data-tip', 'Next open decision (N)')
                    .attr('data-mockup-next', '')
                    .children('Next open'),
              ),
        )
    }

    /** What changes how the page is looked at: icons in the title bar, their names and keys in the tip. */
    const toolsView = () => {
      const tool = (name: string, tip: string, glyph: string, on: boolean, message: MockupMessage, named = false) =>
        press('icon', message)
          .key(name)
          .class(named ? classes(buttonClasses.ghost, styles.tool, styles.toolNamed) : classes(buttonClasses.icon, styles.tool))
          .attr('aria-label', tip)
          .attr('aria-pressed', String(on))
          .attr(`data-mockup-${name}`, '')
          .children(icon(`${glyph} ${styles.toolIcon}`), named && h.span.class(styles.toolName).children(tip))

      return h.div.class(styles.tools).children(
        h.span
          .key('width')
          .class(styles.wide)
          .children(
            tool('width', 'Phone width', iconMasks.phone, model.narrow, MockupMessage.Sized({ narrow: !model.narrow })).attr('data-tip', 'Phone width'),
          ),
        decision !== undefined && [
          ...(beside
            ? [
                tool('zoom', 'Real size', iconMasks.zoomIn, model.zoom, MockupMessage.ToggledZoom())
                  .attr('aria-keyshortcuts', 'Z')
                  .attr('data-tip', 'Real size (Z)'),
                tool('outlines', 'Outline what differs', iconMasks.outlines, model.outlines, MockupMessage.ToggledOutlines())
                  .attr('aria-keyshortcuts', 'O')
                  .attr('data-tip', 'Outline what differs (O)'),
              ]
            : []),
          tool('compare', 'Compare', iconMasks.columns, model.compare, MockupMessage.ToggledCompare(), true)
            .attr('aria-keyshortcuts', 'S')
            .attr('data-tip', 'Side by side (S)'),
          open &&
            tool('aim', 'Comment', iconMasks.chat, model.aim, MockupMessage.ToggledAim())
              .attr('aria-keyshortcuts', 'C')
              .attr('data-tip', 'Comment on the page (C)'),
        ],
      )
    }

    /** Choose for one option: under the page for the one drawn, on every card in Compare. */
    const chooseView = (each: MockupDecision, option: string, look: string) => {
      const isChosen = each.mark?.option === option && !each.mark.change
      const button = h.button
        .attr('type', 'button')
        .class(look)
        .attr('data-mockup-choose', option)
        .attr('aria-pressed', String(isChosen))
        .attr('data-tip', isChosen ? 'Press to take it back' : undefined)
        .on('click', MockupMessage.Chose({ option }))
        .on('keydown', heldKey, { preventDefault: true })
        .children(
          isChosen && icon(`${iconMasks.check} ${styles.small}`),
          `${isChosen ? 'Chosen' : 'Choose'} ${Mockups.letter(each.options.findIndex(one => one.id === option))}`,
        )

      return option === shown ? button.ref(ChooseButton) : button
    }

    const card = model.card
    const optionOf = (comment: { readonly picks: MockupPicks }) => comment.picks[decision?.id ?? ''] ?? shown
    /** The comments drawn on one option's page, with the one being written: one about another option is not pinned here. */
    const writtenOn = (option: string) => {
      const pinned = decision === undefined ? [] : comments.filter(each => optionOf(each) === option)

      return card !== null && optionOf(card) === option && !pinned.some(each => each.id === card.id) ? [...pinned, card] : pinned
    }
    const pinsOf = (written: ReturnType<typeof writtenOn>) => written.map(each => ({ id: each.id, path: each.spot.path, u: each.spot.u, v: each.spot.v }))
    /** A length of the page where it is drawn: scaled with it when it stands beside others. */
    const onPage = (length: number) => `calc(${String(length)}px * var(--notre-mockup-k, 1))`
    const numberOf = (name: string) => {
      const index = comments.findIndex(each => each.id === name)

      return String(index < 0 ? comments.length + 1 : index + 1)
    }

    const cardView = (writing: typeof Card.Type) => {
      const place = model.pins[writing.id]
      const { spot } = writing
      const x = place == null ? `${String(spot.x * 100)}%` : onPage(place.x)
      const y = place == null ? `${String(spot.y * 100)}%` : onPage(place.y)

      return h.div
        .key(`card:${writing.id}`)
        .class(styles.card)
        .attr('role', 'group')
        .attr('aria-label', `Comment ${numberOf(writing.id)}`)
        .attr('data-mockup-card', writing.id)
        .style({
          '--card-x': spot.x > 0.5 ? `calc(${x} - 316px)` : `calc(${x} + 28px)`,
          '--card-y': spot.y > 0.5 ? `calc(${y} - 200px)` : `calc(${y} + 24px)`,
          '--y': y,
        })
        .children(
          h.p
            .class(styles.cardAbout)
            .children(place === null ? `“${spot.label}” is not on the page as it is drawn now` : spot.label === '' ? 'On the page' : `On “${spot.label}”`),
          h.textarea
            .class(styles.field)
            .attr('aria-label', 'Comment')
            .attr('placeholder', 'What should be different here?')
            .attr('data-mockup-card-words', '')
            .attr('readonly', open ? undefined : '')
            .value(writing.words)
            .ref(CardWords)
            .on('input', ({ value }) => MockupMessage.Worded({ text: value }))
            .on('keydown', ({ key, ctrl, meta }) => (key === 'Enter' && (ctrl || meta) ? MockupMessage.CardDone() : undefined), { preventDefault: true }),
          h.div.class(styles.cardButtons).children(
            open
              ? press('ghostSm', MockupMessage.CardDeleted())
                  .attr('data-mockup-card-delete', '')
                  .children(writing.words.trim() === '' ? 'Cancel' : 'Delete')
              : h.span,
            press('secondarySm', MockupMessage.CardDone()).attr('data-mockup-card-done', '').children('Close'),
          ),
        )
    }

    const pinsView = (written: ReturnType<typeof writtenOn>) =>
      written.flatMap(each => {
        const place = model.pins[each.id]
        if (place == null) return []

        return [
          h.button
            .key(`pin:${each.id}`)
            .attr('type', 'button')
            .class(styles.pin)
            .style({ '--x': onPage(place.x), '--y': onPage(place.y) })
            .attr('data-mockup-pin', each.id)
            .attr('aria-label', `Comment ${numberOf(each.id)}: ${each.words}`)
            .on('click', MockupMessage.OpenedComment({ id: each.id }))
            .children(h.span.class(styles.pinDot).children(numberOf(each.id))),
        ]
      })

    const stageView = () => {
      const written = writtenOn(shown)
      const label = decision === undefined ? `${title}, every pick together` : `${decision.title}: ${Mockups.optionName(decision, shown)}`

      return h.div
        .key('stage')
        .class(styles.stage)
        .children(
          h.div
            .class(styles.sheet)
            .attr('data-narrow', String(model.narrow))
            .attr('data-aim', String(model.aim))
            .children(
              SandboxedPage.liveFrame(h, label)
                .key('page')
                .class(styles.frame)
                .attr('data-mockup-page', '')
                .attr('data-dropping', String(model.dropping))
                .ref(PageFrame)
                .onMount(
                  SandboxedPage.live({
                    label: 'mockup',
                    html: htmlOf(decision ?? seen[0], decision === undefined ? (picks[seen[0]?.id ?? ''] ?? '') : shown),
                    state: {
                      picks: drawnPicks,
                      decision: decision?.id ?? '',
                      thumbnail: false,
                      aim: model.aim,
                      pins: pinsOf(written),
                      parts: false,
                      marks: [],
                    },
                  }).pipe(Mount.map(said => MockupMessage.Heard({ option: '', said }))),
                ),
              ...pinsView(written),
              card !== null && cardView(card),
            ),
        )
    }

    /** One option beside the others: its real page, to use, comment on and answer where it stands. */
    const paneView = (each: (typeof seen)[number], option: (typeof seen)[number]['options'][number]) => {
      const name = Mockups.optionName(each, option.id)
      const chosen = each.mark.option === option.id
      const changing = chosen && each.mark.change
      const recommended = each.recommended?.option === option.id ? each.recommended : null
      const words = recommended?.reason ?? option.description
      const written = writtenOn(option.id)
      const frame = SandboxedPage.liveFrame(h, `${each.title}: ${name}`)
        .key('page')
        .class(styles.paneFrame)
        .attr('data-mockup-side-page', option.id)
        .attr('data-dropping', String(model.dropping))
        .onMount(
          SandboxedPage.live({
            label: option.id,
            html: htmlOf(each, option.id),
            state: {
              picks: { ...picks, [each.id]: option.id },
              decision: each.id,
              thumbnail: false,
              aim: model.aim,
              pins: pinsOf(written),
              parts: model.outlines,
              marks: model.differing.marks[option.id] ?? [],
            },
            together: `mockup:${id}`,
          }).pipe(Mount.map(said => MockupMessage.Heard({ option: option.id, said }))),
        )
      const tool = (label: string, glyph: string, message: MockupMessage) =>
        press('icon', message)
          .class(classes(buttonClasses.icon, styles.tool))
          .attr('aria-label', `${label}: ${name}`)
          .attr('data-tip', label)
          .children(icon(`${glyph} ${styles.toolIcon}`))

      return h.li
        .key(`${each.id}:${option.id}`)
        .class(styles.tileCard)
        .attr('data-chosen', String(chosen && !changing))
        .attr('data-mockup-side', option.id)
        .children(
          h.div.class(styles.tileHead).children(
            h.span.class(classes(styles.tileName, truncate)).children(name),
            h.span.class(styles.paneTools).children(
              tool('Open large', iconMasks.expand, MockupMessage.Showed({ option: option.id })).attr('data-mockup-large', option.id),
              open &&
                tool('Request changes', iconMasks.pencil, MockupMessage.AskedChange({ option: option.id }))
                  .attr('aria-pressed', String(changing))
                  .attr('data-mockup-change-to', option.id),
            ),
            open && chooseView(each, option.id, buttonClasses.secondary),
          ),
          h.div
            .class(styles.paneView)
            .attr('data-zoomed', String(model.zoom))
            .attr('data-mockup-view', '')
            .children(
              h.div
                .class(styles.paneSheet)
                .attr('data-zoomed', String(model.zoom))
                .children(
                  option.id === shown ? frame.ref(PageFrame) : frame,
                  ...pinsView(written),
                  card !== null && optionOf(card) === option.id && cardView(card),
                ),
            ),
          (words !== '' || recommended !== null) &&
            h.p
              .class(classes(styles.note, styles.tileText))
              .attr('data-mockup-recommended', recommended?.option)
              .children(h.span.children(recommended !== null && h.span.class(styles.strong).children('Recommended. '), words)),
        )
    }

    const panesView = (each: (typeof seen)[number]) =>
      h.div
        .key('panes')
        .class(classes(styles.stage, styles.beside))
        .children(
          h.ul
            .class(styles.panes)
            .attr('data-narrow', String(model.narrow))
            .attr('aria-label', `Options of ${each.title}`)
            .onMount(SidewaysTogether({}))
            .children(...each.options.map(option => paneView(each, option))),
        )

    /** A phone's overview: small still pictures, one press from the page itself. */
    const compareView = (each: (typeof seen)[number]) =>
      h.div
        .key('compare')
        .class(classes(styles.stage, styles.beside))
        .children(
          h.ul
            .class(styles.tiles)
            .attr('data-narrow', String(model.narrow))
            .attr('aria-label', `Options of ${each.title}`)
            .children(
              ...each.options.map(option => {
                const chosen = each.mark.option === option.id && !each.mark.change
                const recommended = each.recommended?.option === option.id

                return h.li
                  .key(option.id)
                  .class(styles.tileCard)
                  .attr('data-chosen', String(chosen))
                  .children(
                    h.div
                      .class(styles.tileHead)
                      .children(
                        h.span
                          .class(styles.tileName)
                          .children(
                            h.span.class(truncate).children(Mockups.optionName(each, option.id)),
                            recommended && h.span.class(styles.tag).children('Recommended'),
                          ),
                        open && chooseView(each, option.id, buttonClasses.secondary),
                      ),
                    h.button
                      .attr('type', 'button')
                      .class(styles.tile)
                      .attr('data-mockup-tile', option.id)
                      .attr('aria-label', `Open ${Mockups.optionName(each, option.id)} at full size`)
                      .attr('data-tip', open ? 'Open it large, to comment or ask for changes' : undefined)
                      .attr('data-tip-side', 'bottom')
                      .on('click', MockupMessage.Showed({ option: option.id }))
                      .children(
                        h.span
                          .class(styles.thumb)
                          .attr('aria-hidden', 'true')
                          .attr('inert', '')
                          .children(
                            SandboxedPage.liveFrame(h, `${Mockups.optionName(each, option.id)}, small`)
                              .class(styles.thumbFrame)
                              .attr('tabindex', '-1')
                              .onMount(
                                SandboxedPage.live({
                                  label: option.id,
                                  html: htmlOf(each, option.id),
                                  state: {
                                    picks: { ...picks, [each.id]: option.id },
                                    decision: each.id,
                                    thumbnail: true,
                                    aim: false,
                                    pins: [],
                                    parts: false,
                                    marks: [],
                                  },
                                }).pipe(Mount.map(() => MockupMessage.Focused())),
                              ),
                          ),
                        h.span.class(styles.tileText).children(h.span.class(styles.note).children(recommended ? each.recommended?.reason : option.description)),
                      ),
                  )
              }),
            ),
        )

    /** The comments of this decision that have no pin on the page now, so none is lost out of sight. */
    const unpinned = comments.filter(each => (!beside && optionOf(each) !== shown) || model.pins[each.id] === null)
    const commentsView = (each: (typeof seen)[number]) =>
      unpinned.length > 0 &&
      h.ul
        .key('comments')
        .class(styles.comments)
        .attr('aria-label', 'Comments')
        .children(
          ...unpinned.map(comment => {
            const on = comment.picks[each.id]

            return h.li.key(comment.id).children(
              h.button
                .attr('type', 'button')
                .class(styles.comment)
                .attr('data-mockup-comment', comment.id)
                .on('click', MockupMessage.OpenedComment({ id: comment.id }))
                .children(
                  h.span.class(styles.strong).children(numberOf(comment.id)),
                  h.span.class(truncate).children(comment.words),
                  h.span
                    .class(styles.tag)
                    .children(
                      on !== undefined && `on ${Mockups.letter(each.options.findIndex(option => option.id === on))}`,
                      (beside || on === shown) && model.pins[comment.id] === null && ', not on the page now',
                    ),
                ),
            )
          }),
        )

    const messageView = () => {
      const mine = model.refused[0]
      const strip = (children: View.Children<MockupMessage>, tone = '') =>
        h.div
          .key('message')
          .class(styles.message)
          .attr('role', tone === 'problem' ? 'alert' : 'status')
          .attr('data-tone', tone)
          .attr('data-mockup-message', '')
          .children(children)
      if (model.dropping) return strip([`Drop to attach to ${decision === undefined ? 'the whole set' : `“${decision.title}”`}.`])
      if (mine !== undefined)
        return strip([
          `${decisions.find(each => each.id === mine.decision)?.title ?? 'This decision'}: ${mine.message}`,
          press('secondarySm', MockupMessage.SaveMine()).attr('data-mockup-mine', '').children('Save mine instead'),
          press('ghostSm', MockupMessage.DroppedMine()).attr('data-mockup-theirs', '').children('Keep the saved one'),
        ])
      if (model.problem !== '')
        return strip(
          [
            `Not saved yet: ${model.problem}. This browser keeps your answers.`,
            press('secondarySm', MockupMessage.SaveNow()).attr('data-mockup-retry', '').children('Retry'),
            press('ghostSm', MockupMessage.Left()).children('Close, and go on later'),
          ],
          'problem',
        )
      if (model.notice !== '') return strip([model.notice])

      if (model.aim && card === null) return strip(['Press what you want to comment on, or Tab to it and press Enter.'])

      return beside && model.outlines && model.differing.words !== '' && strip([model.differing.words])
    }

    /** The files of the decision on screen, or of the whole set: to add and remove while the set is open, to look at after. */
    const place = decision?.id ?? wholeSet
    const threadId = h.props.threadId ?? ''
    const attachedView = () => {
      const attachments = attachedTo(model, decision)
      if (!open) {
        const others = attachments.filter(file => !Attachments.isImage(file.mediaType ?? ''))

        return (
          attachments.length > 0 &&
          h.div
            .class(styles.files)
            .attr('data-mockup-files', '')
            .children(
              ...answerPictures(h, { files: attachments, threadId }),
              others.length > 0 && h.p.class(styles.note).children(`Files: ${others.map(file => file.name ?? 'unnamed file').join(', ')}`),
            )
        )
      }
      const way = model.files[place]
      if (attachments.length === 0 && DraftFiles.heldBy(way) === '' && (way?.notice ?? '') === '') return false
      const send = (action: FileAction) => MockupMessage.Files({ id: place, threadId, action })
      const unread = attachments.filter(file => Attachments.isImage(file.mediaType ?? '') && model.previews[file.uri] === undefined)

      return h.div
        .key(`files:${place}`)
        .class(styles.files)
        .attr('data-mockup-files', '')
        .children(
          filesView(h, draftOf(model, decision), send, buttonClasses.secondarySm, false, `mockup-${id}-${place}`, 'compact'),
          ...[...new Set(unread.map(file => file.uri))].map(uri =>
            h.span
              .key(uri)
              .attr('hidden', '')
              .onMount(ReadPicture({ uri, threadId }).pipe(Mount.map(dataUrl => MockupMessage.Pictured({ uri, dataUrl })))),
          ),
        )
    }

    /** Words and the files that go with them, on one line. */
    const wordsView = (field: View.Children<MockupMessage>) =>
      h.div.class(styles.words).children(
        field,
        open &&
          press('icon', MockupMessage.Files({ id: place, threadId, action: { _tag: 'Pick' } }))
            .attr('aria-label', 'Attach files')
            .attr('data-tip', 'Attach files')
            .attr('data-mockup-attach', '')
            .children(icon(`${iconMasks.attach} ${styles.toolIcon}`)),
      )

    /** What the person answered before the agent changed this decision. */
    const earlierView = (each: MockupDecision) =>
      each.earlier !== null && h.p.class(styles.earlier).attr('data-mockup-earlier', '').children(`Your earlier answer: ${each.earlier}`)

    /** What the person says about a decision, and its files: there once a change was asked for or something was given. */
    const answerWordsView = ({ id: name, mark, options }: (typeof seen)[number]) => {
      const { option: chosen, change, note, attachments } = mark
      const way = model.files[name]
      const filing = attachments.length > 0 || DraftFiles.heldBy(way) !== '' || (way?.notice ?? '') !== ''
      if (!change && note === '' && !filing) return []
      const noteLabel = change && chosen !== null ? `What should change in ${Mockups.letter(options.findIndex(each => each.id === chosen))}?` : 'Your note'
      // A file on its way is kept nowhere yet: leaving now loses it, so the note does not say Saved.
      const uploading = (way?.arriving ?? []).length > 0
      const unsaved = uploading || model.wanted[name] !== undefined || model.saving === name

      return [
        (open || note !== '') &&
          wordsView([
            // Always there: an element that came with the first letter would rebuild the field and take its focus.
            h.span
              .key('saved')
              .class(srOnly)
              .attr('data-mockup-note-saved', String(!unsaved))
              .children(open && (note !== '' || attachments.length > 0 || uploading) && (unsaved ? 'Saving…' : 'Saved')),
            h.textarea
              .class(styles.field)
              .attr('rows', '1')
              .attr('aria-label', noteLabel)
              .attr('placeholder', noteLabel)
              .attr('data-mockup-note', '')
              .attr('readonly', open ? undefined : '')
              .value(note)
              .ref(Note)
              .on('input', ({ value }) => MockupMessage.Noted({ text: value }))
              .on('keydown', ({ key, ctrl, meta }) => (key === 'Enter' && (ctrl || meta) ? MockupMessage.SteppedToOpen() : undefined), {
                preventDefault: true,
              }),
          ]),
        attachedView(),
      ]
    }

    /** Under options that stand beside each other: only what was said, since each pane has its own Choose. */
    const besideBottomView = (each: (typeof seen)[number]) => {
      const words = answerWordsView(each)

      return (
        (each.earlier !== null || (beside && words.length > 0)) &&
        h.div
          .key('bottom')
          .class(styles.bottom)
          .children(earlierView(each), ...(beside ? words : []))
      )
    }

    const bottomView = () => {
      if (decision === undefined)
        return h.div
          .key('bottom')
          .class(styles.bottom)
          .children(
            wordsView([
              h.textarea
                .class(styles.field)
                .attr('rows', '1')
                .attr('aria-label', 'Comment on the whole set')
                .attr('placeholder', 'Comment on the whole set')
                .attr('data-mockup-comment-all', '')
                .attr('readonly', open ? undefined : '')
                .value(model.comment)
                .on('input', ({ value }) => MockupMessage.Commented({ text: value })),
            ]),
            attachedView(),
          )
      const { option: chosen, change } = decision.mark
      const recommended = decision.recommended?.option === shown ? decision.recommended : null
      const described = recommended?.reason ?? decision.options.find(each => each.id === shown)?.description ?? ''

      return h.div
        .key('bottom')
        .class(styles.bottom)
        .children(
          earlierView(decision),
          h.div.class(styles.bottomLine).children(
            h.div.class(styles.optionSide).children(
              h.div
                .class(styles.options)
                .attr('role', 'radiogroup')
                .attr('aria-label', 'Option on the page')
                .children(
                  ...decision.options.map(option =>
                    h.button
                      .key(option.id)
                      .attr('type', 'button')
                      .attr('role', 'radio')
                      .class(styles.option)
                      .attr('aria-checked', String(option.id === shown))
                      .attr('data-mockup-option', option.id)
                      .on('click', MockupMessage.Showed({ option: option.id }))
                      .children(
                        Mockups.optionName(decision, option.id),
                        chosen === option.id && [
                          icon(`${change ? iconMasks.pencil : iconMasks.check} ${styles.small}`),
                          h.span.class(srOnly).children(change ? ', closest' : ', chosen'),
                        ],
                      ),
                  ),
                ),
              // With a change asked for, the words below are the answer: the option's own give way.
              (described !== '' || recommended !== null) &&
                !change &&
                h.p
                  .class(styles.note)
                  .attr('data-mockup-recommended', recommended?.option)
                  .children(recommended !== null && h.span.class(styles.strong).children('Recommended. '), described),
            ),
            open &&
              h.div.class(styles.answers).children(
                press('ghost', MockupMessage.AskedChange({ option: shown }))
                  .class(classes(buttonClasses.ghost, styles.answer, styles.tool))
                  .attr('aria-pressed', String(change && chosen === shown))
                  .attr('data-mockup-change', '')
                  .children('Request changes'),
                // A change asked for is the answer here: Choose stays, without outshining it.
                chooseView(
                  decision,
                  shown,
                  classes(chosen !== shown && !change ? buttonClasses.primary : buttonClasses.secondary, styles.answer, styles.focusSeen),
                ),
              ),
          ),
          ...answerWordsView(decision),
        )
    }

    const bodyView = (dialog: AlertDialogParts) => {
      const none = Mockups.counts(seen).open === 0
      const name = decision?.title ?? 'All together'

      return [
        h.header
          .key('bar')
          .class(styles.bar)
          .children(
            closeButton(h, { onPress: MockupMessage.Closed(), label: open ? 'Close, and go on later' : 'Close' }),
            dialog.title(h.h2.class(classes(styles.barTitle, truncate)).children(title)),
            press('ghost', MockupMessage.ToggledList())
              .class(classes(buttonClasses.ghost, styles.listButton))
              .attr('aria-expanded', String(model.list))
              .attr('data-mockup-list', '')
              .children(h.span.class(truncate).children(name), icon(`${iconMasks.chevronDown} ${styles.small}`)),
            h.span.class(srOnly).attr('role', 'status').attr('data-mockup-progress', '').children(progress),
            toolsView(),
            open &&
              h.button
                .attr('type', 'button')
                .class(classes(none ? buttonClasses.primary : buttonClasses.secondary, styles.send, styles.focusSeen))
                .attr('data-empty', String(nothingAnswered(model, decisions)))
                .attr('data-mockup-send', '')
                .ref(SendButton)
                .on('click', MockupMessage.Send())
                .on('keydown', heldKey, { preventDefault: true })
                .children(model.sending ? 'Sending…' : 'Send', h.span.class(srOnly).children(`, ${progress}`)),
          ),
        h.div
          .key('main')
          .class(styles.main)
          .children(
            railView(),
            h.div
              .key('work')
              .class(styles.work)
              .children(
                h.h3.key('title').class(srOnly).children(name),
                messageView(),
                beside ? panesView(decision) : comparing ? compareView(decision) : stageView(),
                decision !== undefined && (beside || !comparing) && commentsView(decision),
                comparing ? besideBottomView(decision) : bottomView(),
              ),
          ),
      ]
    }

    return windowView(h, {
      id: `mockup-${id}`,
      marker: 'data-mockup-window',
      name: id,
      closed: MockupMessage.Escaped(),
      files: open ? { added: files => MockupMessage.FilesAdded({ files }), over: over => MockupMessage.Dragged({ over }) } : undefined,
      body: bodyView,
    })
  },
})

export const MockupSet = MockupSetNoDeps.pipe(Component.provide([SaveMockupMark.layer, SendMockup.layer, UploadAnswer.layer], { local: true }))
