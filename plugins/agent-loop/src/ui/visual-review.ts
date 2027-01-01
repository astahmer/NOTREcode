import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand, HtmlSubscription } from '@effect/ui/html'
import type { AlertDialogParts } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, srOnly, truncate } from '@notrecode/web-plugin/design'
import { closeButton } from '@notrecode/web-plugin/dialog-chrome'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { meterBar } from '@notrecode/web-plugin/meter-bar'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { ScrollPlace } from '@notrecode/web-plugin/scroll-place'
import { ShortcutKeys } from '@notrecode/web-plugin/shortcut-keys'
import { Effect, Match, Option, Queue, Result, Schema, Stream } from 'effect'
import { Base64 } from 'effect/encoding'
import { type ChangedArea, pictureDiff, type Raster } from '../picture-diff.ts'
import { PictureSizes, ReviewChange, type ReviewMark, questionsMark, questionsSendReview, VisualReviews, ReviewVerdict } from '../question-contracts.ts'
import { AnswerOverlay } from './answer-overlay.ts'
import { windowStyles, windowView } from './window-shell.ts'

/**
 * A visual review over the whole window: one change at a time, its pictures as large as the window allows, what differs
 * outlined, and an answer per change that is saved at once. After Argos' build review (the list of snapshots with their
 * state, ↑ and ↓, the overlay switch, "Submit review 2/8", the phone's toolbar at the thumb) and Lightroom's culling
 * (an answer moves on to the next picture not answered yet).
 *
 * Nothing is lost: every answer is written to the review as it is given (`questions.mark`), and kept in this browser until
 * the server confirmed it, so closing, reloading or another window shows it again, and the agent hears nothing until the person sends the visual review. Two windows never write
 * over each other: an answer names the saved one it was given on top of, and a refused one stays on screen.
 *
 * One strip under the bar holds the words about the whole of it, whether they go with the answers (Send review) or refuse
 * it (Refuse visual review): the two share the field, so nothing is typed twice. The same body draws in a tab of its own
 * (`shell: 'tab'`, `reviews.ts`), where a thread's reviews are done one after the other: there it owns no key of the page
 * and closes nothing.
 */

/** One picture as the page draws it: its bytes as a data URL and its own size in pixels. */
const Picture = Schema.Struct({ src: Schema.String, width: Schema.Number, height: Schema.Number })
type Picture = typeof Picture.Type

const Area = Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number })

/** A change's pictures once read: `error` instead when one could not be. */
const Pair = Schema.Struct({
  after: Schema.NullOr(Picture),
  before: Schema.NullOr(Picture),
  diff: Schema.Literals(['none', 'sizes', 'same', 'most', 'areas']),
  areas: Schema.Array(Area),
  error: Schema.String,
})
type Pair = typeof Pair.Type

/** An answer given here and not saved yet, on top of the saved one of the time `seen`. */
const Wanted = Schema.Struct({
  verdict: ReviewVerdict,
  words: Schema.String,
  seen: Schema.NullOr(Schema.Int),
  after: Schema.String,
  before: Schema.NullOr(Schema.String),
})
type Wanted = typeof Wanted.Type

/** The answer on its way to the server, one at a time. */
const Saving = Schema.Struct({ index: Schema.Int, verdict: ReviewVerdict, words: Schema.String })

const Mark = Schema.Struct({ verdict: ReviewVerdict, words: Schema.String, after: Schema.String, before: Schema.NullOr(Schema.String), at: Schema.Int })
type Mark = typeof Mark.Type

/** An answer the server did not take, the pictures it was about, and why. */
const Refusal = Schema.Struct({
  verdict: ReviewVerdict,
  words: Schema.String,
  after: Schema.String,
  before: Schema.NullOr(Schema.String),
  message: Schema.String,
})

const Side = Schema.Literals(['before', 'after', 'both'])
type Side = typeof Side.Type

const Spot = Schema.Struct({ x: Schema.Number, y: Schema.Number })

const VisualReviewProps = Schema.Struct({
  /** The question's id. */
  id: Schema.String,
  title: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  callId: Schema.NullOr(Schema.String),
  changes: Schema.Array(ReviewChange),
  /** The comment it was sent with; '' for none. */
  comment: Schema.String,
  /** Still takes answers; else it shows the ones it got. */
  open: Schema.Boolean,
  /** The next visual review waiting for an answer: '' for none. */
  next: Schema.String,
  /** The person refused the whole of it: `comment` says why. */
  refused: Schema.Boolean,
  /** Over the whole window, or the body of a tab that holds a thread's reviews. */
  shell: Schema.Literals(['window', 'tab']),
  /** Which of the thread's waiting reviews this is; null when it is the only one. */
  place: Schema.NullOr(Schema.Struct({ at: Schema.Int, of: Schema.Int })),
})

/**
 * One review as the window draws it, from the question it is: the thread's card and the Questions panel open the same
 * component with it, so a review reads and answers the same wherever it is opened from.
 */
export const reviewProps = (options: {
  readonly id: string
  readonly title: string
  readonly threadId: string | null
  readonly callId: string | null
  readonly review: { readonly changes: ReadonlyArray<ReviewChange>; readonly comment?: string; readonly refused?: boolean }
  readonly open: boolean
  readonly next: string
  readonly shell?: 'window' | 'tab'
  readonly place?: { readonly at: number; readonly of: number } | null
}): typeof VisualReviewProps.Type => ({
  id: options.id,
  title: options.title,
  threadId: options.threadId,
  callId: options.callId,
  changes: options.review.changes,
  comment: options.review.comment ?? '',
  open: options.open,
  next: options.next,
  refused: options.review.refused ?? false,
  shell: options.shell ?? 'window',
  place: options.place ?? null,
})

export const VisualReviewMessage = UiSchema.TaggedEnum({
  Closed: {},
  Next: {},
  Picked: { index: Schema.Int },
  Stepped: { by: Schema.Int },
  /** On to the next change without an answer. */
  SteppedToMissing: {},
  Showed: { side: Side },
  ToggledOutlines: {},
  /** A press on the picture (its place), or on the button (null: the first difference). */
  ToggledZoom: { spot: Schema.NullOr(Spot) },
  ToggledList: {},
  Answered: { verdict: ReviewVerdict },
  /** The words field has the focus, or is not on screen: nothing to do. */
  Focused: {},
  Typed: { text: Schema.String },
  /** The comment on the whole review: its field opens with the focus, or closes again while it is empty. */
  Commenting: {},
  /** The same field, to refuse the whole review with; pressed again it goes back to being a comment. */
  Refusing: {},
  Commented: { text: Schema.String },
  /** The words are done: save them and go on. */
  Done: {},
  /** Typing paused, or the person asks for another try: save what is not saved. */
  SaveNow: {},
  Saved: { index: Schema.Int, mark: Mark },
  /** The server kept another answer, or the picture was replaced: this one was not saved. */
  Refused: { index: Schema.Int, ...Refusal.fields },
  SaveFailed: { message: Schema.String },
  SaveMine: {},
  DroppedMine: {},
  /** Closing although the last answer cannot be saved. */
  Left: {},
  /** A key still held on Send review: its repeat presses nothing, and sends nothing. */
  Held: {},
  Send: {},
  /** Refuses the whole review with the words in the field, whatever is answered. */
  Refuse: {},
  /** Escape, or a press outside: it closes the strip first, then the window; a tab stays. */
  Escaped: {},
  /** The press on "Review 3 of 10": the tab lists its reviews. */
  Listed: {},
  /** How large the picture is drawn, in percent of its real size. */
  Drew: { percent: Schema.Number },
  Sent: {},
  SendFailed: { message: Schema.String },
  PairRead: { key: Schema.String, pair: Pair },
  ReadAgain: { key: Schema.String },
  Thumbnail: { id: Schema.String, src: Schema.String },
})
type VisualReviewMessage = typeof VisualReviewMessage.Type

export const VisualReviewEvents = UiSchema.TaggedEnum({
  Closed: {},
  /** The review was sent (or refused as a whole), or the server held something else: the list behind it reads again. */
  Changed: { sent: Schema.Boolean },
  Next: { id: Schema.String },
  /** The person asks for the list of the thread's reviews, which the tab draws. */
  Listed: {},
})

const Sides = Schema.Struct({ wide: Side, tall: Side })

const VisualReviewModel = Schema.Struct({
  index: Schema.Int,
  /** What is drawn, kept per shape: a press on a phone picture says nothing about how a wide page reads best. */
  sides: Sides,
  outlines: Schema.Boolean,
  zoom: Schema.NullOr(Spot),
  list: Schema.Boolean,
  pairs: Schema.Record(Schema.String, Pair),
  thumbnails: Schema.Record(Schema.String, Schema.String),
  /** Answers given here that the server does not hold yet, by change. */
  wanted: Schema.Record(Schema.String, Wanted),
  /** Answers the server confirmed here, until the board shows them. */
  stored: Schema.Record(Schema.String, Mark),
  /** What the person typed per change, kept when they press Good and come back. */
  words: Schema.Record(Schema.String, Schema.String),
  /** What the person says about the whole review: no answer, so it never holds up or changes the sending. */
  comment: Schema.String,
  /** What its field was opened for; a field with words in it stays open on its own (`stripOf`). */
  strip: Schema.Literals(['none', 'comment', 'refuse']),
  saving: Schema.NullOr(Saving),
  /** Answers the server did not take, each until the person saves it again or drops it. */
  refused: Schema.Array(Schema.Struct({ index: Schema.Int, ...Refusal.fields })),
  /** Why the last save or send did not go through; '' when nothing is wrong. */
  problem: Schema.String,
  /** What to do before it can be sent, said after a press on Send. */
  notice: Schema.String,
  /** What waits for the last save: sending, or closing. */
  after: Schema.Literals(['nothing', 'send', 'refuse', 'close']),
  sending: Schema.Boolean,
  sent: Schema.Boolean,
  /** How large the picture is drawn, in percent of its real size: over 100, the page says so. */
  drawn: Schema.Number,
})
type VisualReviewModel = typeof VisualReviewModel.Type

const VisualReviewDef = Html.component({
  name: 'VisualReview',
  props: VisualReviewProps,
  model: VisualReviewModel,
  message: VisualReviewMessage,
  events: VisualReviewEvents,
})

/** What the strip under the bar is for: refusing, a comment (which stays in sight while it has words), or not there. */
const stripOf = (model: Pick<VisualReviewModel, 'strip' | 'comment'>) => (model.strip === 'none' && model.comment !== '' ? 'comment' : model.strip)

/** The pictures of a change as one key: a replaced picture is another key, so it is read and never answered by accident. */
const pairKey = (change: ReviewChange) => `${change.after}|${change.before ?? ''}`

const samePictures = (change: ReviewChange, answer: { readonly after: string; readonly before: string | null }) =>
  change.after === answer.after && change.before === answer.before

/** The saved answer of a change: the newer of the board's and the one confirmed here, about the pictures shown now. */
const savedMark = (model: Pick<VisualReviewModel, 'stored'>, change: ReviewChange, index: number): Mark | ReviewMark | null => {
  const stored = model.stored[index]
  if (stored === undefined || !samePictures(change, stored)) return change.mark
  return change.mark !== null && change.mark.at > stored.at ? change.mark : stored
}

/** The answer a change shows: the one just given, else the saved one. */
const standing = (model: Pick<VisualReviewModel, 'stored' | 'wanted'>, change: ReviewChange, index: number) => {
  const wanted = model.wanted[index]
  return wanted !== undefined && samePictures(change, wanted) ? wanted : savedMark(model, change, index)
}

const missingOf = (model: Pick<VisualReviewModel, 'stored' | 'wanted'>, changes: ReadonlyArray<ReviewChange>): ReadonlyArray<number> =>
  changes.flatMap((change, index) => (standing(model, change, index) === null ? [index] : []))

/** Where an answer moves on to: the next change without one, wrapping round; the same one when all have one. */
const nextMissing = (model: Pick<VisualReviewModel, 'stored' | 'wanted'>, changes: ReadonlyArray<ReviewChange>, from: number): number => {
  const missing = missingOf(model, changes)
  return missing.find(index => index > from) ?? missing[0] ?? from
}

/**
 * An answer the server has not confirmed, kept in this browser too: a page that reloads or is closed while a save is under
 * way opens again with it and saves it then. One entry per change, so two windows never clear each other's.
 */
const Unsaved = Schema.fromJsonString(Schema.Struct({ ...Wanted.fields, sent: Schema.NullOr(Schema.Struct({ verdict: ReviewVerdict, words: Schema.String })) }))
const decodeUnsaved = Schema.decodeUnknownOption(Unsaved)
const encodeUnsaved = Schema.encodeSync(Unsaved)
const unsavedKey = (id: string, index: string) => `notrecode.visual-review.unsaved.${id}.${index}`

/** Follows the answers from `before` to `now`; a refused one stays until the person saves it again or drops it. */
const keepUnsaved = (id: string, before: VisualReviewModel, now: VisualReviewModel) => {
  const refused = (model: VisualReviewModel) => model.refused.map(each => String(each.index))
  try {
    for (const [index, wanted] of Object.entries(now.wanted)) {
      const sent = String(now.saving?.index) === index && now.saving !== null ? { verdict: now.saving.verdict, words: now.saving.words } : null
      globalThis.localStorage?.setItem(unsavedKey(id, index), encodeUnsaved({ ...wanted, sent }))
    }
    for (const index of [...Object.keys(before.wanted), ...refused(before)])
      if (now.wanted[index] === undefined && !refused(now).includes(index)) globalThis.localStorage?.removeItem(unsavedKey(id, index))
  } catch {
    // Storage refused: an unsaved answer lasts as long as this page.
  }
}

/** The answers an earlier page of this browser could not save. One that did arrive is what a newer one goes on top of. */
const readUnsaved = (id: string, changes: ReadonlyArray<ReviewChange>): VisualReviewModel['wanted'] =>
  Object.fromEntries(
    changes.flatMap((change, index) => {
      try {
        const kept = Option.getOrUndefined(decodeUnsaved(globalThis.localStorage?.getItem(unsavedKey(id, String(index)))))
        if (kept === undefined) return []
        const { sent, ...wanted } = kept
        const { mark } = change
        const arrived = mark !== null && sent !== null && mark.verdict === sent.verdict && mark.words === sent.words.trim()
        return [[String(index), arrived ? { ...wanted, seen: mark.at } : wanted] as const]
      } catch {
        return []
      }
    }),
  )

/** The comment on a whole review, kept in this browser from the first letter until it is sent. */
const commentKey = (id: string) => `notrecode.visual-review.comment.${id}`

const keepComment = (id: string, text: string) => {
  try {
    if (text === '') globalThis.localStorage?.removeItem(commentKey(id))
    else globalThis.localStorage?.setItem(commentKey(id), text)
  } catch {
    // Storage refused: the comment lasts as long as this page.
  }
}

const readComment = (id: string): string => {
  try {
    return globalThis.localStorage?.getItem(commentKey(id)) ?? ''
  } catch {
    return ''
  }
}

/**
 * The preset's phone condition, as the layout reads it (`docklayout`'s `phoneQuery`): one panel at a time, and the
 * keyboard stays down unless the person asks for it. A phone shows one picture at a time, side by side being thumbnails.
 */
export const onPhone = () => globalThis.matchMedia?.('(max-width: 767px)').matches ?? false

/** What `artifacts.get` answers for a stored picture: read by id, so this needs no contract of the store's plugin. */
const StoredPicture = Schema.Struct({ artifact: Schema.Struct({ mediaType: Schema.String }), base64: Schema.NullOr(Schema.String) })
const StoredThumbnail = Schema.Struct({
  base64: Schema.NullOr(Schema.String),
  thumbnail: Schema.NullOr(Schema.Struct({ mediaType: Schema.String })),
})

class PictureUnreadable extends Schema.TaggedError<PictureUnreadable>()('PictureUnreadable', { message: Schema.String, hint: Schema.String }) {}

const unreadable = () =>
  new PictureUnreadable({
    message: 'the browser cannot show one of these pictures',
    hint: 'Ask the agent to store it again as a PNG or WebP picture.',
  })

/** The pixels compared are at most this many a side: enough for a changed letter, and a tall page stays quick. */
const comparedSide = 2_000

/** One picture's pixels and its own size. */
const rasterOf = (bytes: Uint8Array<ArrayBuffer>, mediaType: string) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({ try: () => createImageBitmap(new Blob([bytes], { type: mediaType })), catch: unreadable }),
    bitmap =>
      Effect.try({
        try: () => {
          const { width, height } = bitmap
          const scale = Math.min(1, comparedSide / Math.max(width, height))
          const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)))
          const context = canvas.getContext('2d', { willReadFrequently: true })
          if (context === null) throw unreadable()
          context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
          const raster: Raster = context.getImageData(0, 0, canvas.width, canvas.height)

          return { width, height, raster }
        },
        catch: unreadable,
      }),
    bitmap => Effect.sync(() => bitmap.close()),
  )

/** One stored picture: as the page draws it, and its pixels. */
const readPicture = Effect.fn('review picture read')(function* (client: (typeof KernelClient)['Service'], id: string) {
  const stored = yield* Schema.decodeUnknownEffect(StoredPicture)(yield* client.invokeById('artifacts.get', { id, include: 'base64' }, { readOnly: true }))
  const base64 = stored.base64
  if (base64 === null) return yield* unreadable()
  const bytes = yield* Effect.fromResult(Result.mapError(Base64.decode(base64), unreadable))
  const { width, height, raster } = yield* rasterOf(new Uint8Array(bytes), stored.artifact.mediaType)

  return { picture: { src: `data:${stored.artifact.mediaType};base64,${base64}`, width, height }, raster }
})

/** What differs, by the pictures' own sizes first: scaled down to compare, two sizes a pixel apart look equal. */
const compared = (
  before: { readonly picture: Picture; readonly raster: Raster },
  after: { readonly picture: Picture; readonly raster: Raster },
): Pick<Pair, 'diff' | 'areas'> => {
  if (before.picture.width !== after.picture.width || before.picture.height !== after.picture.height) return { diff: 'sizes', areas: [] }
  const found = pictureDiff(before.raster, after.raster)
  return { diff: found.kind, areas: found.kind === 'areas' ? found.areas : [] }
}

/** Reads a change's pictures and compares them, or says why it could not. */
const readPair = ([after, before]: readonly [string, string | null]) =>
  Stream.fromEffect(
    KernelClient.use(client =>
      Effect.all({ after: readPicture(client, after), before: before === null ? Effect.succeed(null) : readPicture(client, before) }, { concurrency: 2 }).pipe(
        Effect.map((read): Pair => ({
          after: read.after.picture,
          before: read.before?.picture ?? null,
          error: '',
          ...(read.before === null ? { diff: 'none', areas: [] } : compared(read.before, read.after)),
        })),
        Effect.catch(error => Effect.succeed<Pair>({ after: null, before: null, diff: 'none', areas: [], error: describeError(error) })),
        Effect.map(pair => VisualReviewMessage.PairRead({ key: `${after}|${before ?? ''}`, pair })),
      ),
    ),
  )

/** `questions.mark` for one change. */
export class SaveMark extends Command.Service<SaveMark>()('visual-review/SaveMark', {
  args: { id: Schema.String, change: Schema.Int, ...Wanted.fields },
  success: VisualReviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input =>
        client.invoke(questionsMark, input).pipe(
          Effect.match({
            onSuccess: question => {
              const mark = question.review?.changes[input.change]?.mark ?? null
              return mark === null
                ? VisualReviewMessage.SaveFailed({ message: 'the server did not confirm this answer' })
                : VisualReviewMessage.Saved({
                    index: input.change,
                    mark: { verdict: mark.verdict, words: mark.words, after: mark.after, before: mark.before, at: mark.at },
                  })
            },
            onFailure: error =>
              error._tag === 'QuestionRefused'
                ? VisualReviewMessage.Refused({
                    index: input.change,
                    verdict: input.verdict,
                    words: input.words,
                    after: input.after,
                    before: input.before,
                    message: describeError(error),
                  })
                : VisualReviewMessage.SaveFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `questions.sendReview`, shown settled at once in every view of the question. */
export class SendReview extends Command.Service<SendReview>()('visual-review/SendReview', {
  args: {
    id: Schema.String,
    threadId: Schema.NullOr(Schema.String),
    callId: Schema.NullOr(Schema.String),
    seen: Schema.Array(Schema.NullOr(Schema.Int)),
    selected: Schema.String,
    custom: Schema.NullOr(Schema.String),
    comment: Schema.String,
    refuse: Schema.Boolean,
  },
  success: VisualReviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, threadId, callId, seen, selected, custom, comment, refuse }) =>
        AnswerOverlay.answerOptimistically({
          client,
          answers: [{ id, threadId, callId, selected: [selected], custom: custom ?? '' }],
          write: client.invoke(questionsSendReview, { id, seen, ...(comment === '' ? {} : { comment }), ...(refuse ? { refuse } : {}) }),
        }).pipe(
          Effect.match({
            onSuccess: () => VisualReviewMessage.Sent(),
            onFailure: error => VisualReviewMessage.SendFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Typed words are saved once typing rests, so a closed laptop loses at most the last word. */
export const SaveSoon = Command.make('VisualReviewSaveSoon', { args: {}, mode: 'switch' }, () =>
  Effect.sleep('600 millis').pipe(Effect.as(VisualReviewMessage.SaveNow())),
)

/** The list's small pictures, each shown as it arrives; one that cannot be read keeps its empty box. */
const readThumbnails = ([ids]: readonly [string]) =>
  Stream.unwrap(
    KernelClient.use(client =>
      Effect.succeed(
        Stream.fromIterable(ids.split(' ')).pipe(
          Stream.mapEffect(
            id =>
              client.invokeById('artifacts.get', { id, include: 'thumbnail' }, { readOnly: true }).pipe(
                Effect.flatMap(answer => Schema.decodeUnknownEffect(StoredThumbnail)(answer)),
                Effect.map(({ thumbnail, base64 }) => (thumbnail === null || base64 === null ? '' : `data:${thumbnail.mediaType};base64,${base64}`)),
                Effect.orElseSucceed(() => ''),
                Effect.map(src => VisualReviewMessage.Thumbnail({ id, src })),
              ),
            { concurrency: 4 },
          ),
        ),
      ),
    ),
  )

/** The words field: it takes the focus on the press that opens it, never on walking past. */
const Words = Html.ref('VisualReviewWords', 'textarea')
const focusWords = HtmlCommand.focus(Words, () => VisualReviewMessage.Focused())

/** The words about the whole review: a press on the comment or on Refuse puts the focus in them. */
const Comment = Html.ref('VisualReviewComment', 'textarea')
const focusComment = HtmlCommand.focus(Comment, () => VisualReviewMessage.Focused())

/** The pictures: where the focus goes when a strip closes, so the keys go on working in a tab too. */
const Pictures = Html.ref('VisualReviewPictures', 'div')
const focusPictures = HtmlCommand.focus(Pictures, () => VisualReviewMessage.Focused())

/** A tab that opens takes the focus, unless the person is writing somewhere. */
const writing = () => globalThis.document?.activeElement?.matches('input, textarea, select, [contenteditable]') === true

/** "Send review": the answer that fills the last change leaves the focus here, so Enter or Space sends it. */
const SendButton = Html.ref('VisualReviewSend', 'button')
const focusSend = HtmlCommand.focus(SendButton, () => VisualReviewMessage.Focused())

/**
 * Enter or Space on "Send review" as the person holds it: the repeat of the key that answered the last change, or of a
 * mark key, presses nothing. A first press is left to the button, which the browser presses on its own.
 */
const sendKeyDown = (key: { readonly key: string; readonly repeat: boolean }) =>
  key.repeat && (key.key === 'Enter' || key.key === ' ') ? VisualReviewMessage.Held() : undefined

/**
 * The pictures' own scroll: a press on one asks for real size around that place, and each change opens at `spot` (its
 * first difference) when that is out of sight, or at the top.
 */
export const Stage = Mount.makeStream(
  'VisualReviewStage',
  { args: { view: Schema.String, spot: Schema.NullOr(Spot), centre: Schema.Boolean } },
  (stage: HTMLElement, _, changes) =>
    Stream.callback<ReturnType<typeof VisualReviewMessage.ToggledZoom> | ReturnType<typeof VisualReviewMessage.Drew>>(queue =>
      Effect.gen(function* () {
        const pressed = (event: MouseEvent) => {
          const picture = event.target instanceof Element ? event.target.closest('[data-review-picture]') : null
          if (picture === null) return
          const box = picture.getBoundingClientRect()
          const spot = { x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height }
          Queue.offerUnsafe(queue, VisualReviewMessage.ToggledZoom({ spot }))
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => stage.addEventListener('click', pressed)),
          () => Effect.sync(() => stage.removeEventListener('click', pressed)),
        )
        let shown = ''
        yield* Stream.runForEach(changes, ({ view, spot, centre }) =>
          Effect.sync(() => {
            if (view === shown) return
            shown = view
            const picture = stage.querySelector<HTMLElement>('[data-review-picture]')
            const real = Number(picture?.style.getPropertyValue('--natural') ?? 0)
            if (picture !== null && real > 0)
              Queue.offerUnsafe(queue, VisualReviewMessage.Drew({ percent: Math.round((picture.getBoundingClientRect().width / real) * 100) }))
            const show = (left: number, top: number) => {
              stage.scrollLeft = left
              ScrollPlace.to(stage, top)
            }
            if (picture === null || spot === null) return show(0, 0)
            const box = picture.getBoundingClientRect()
            const frame = stage.getBoundingClientRect()
            const left = stage.scrollLeft + box.left - frame.left + spot.x * box.width
            const top = stage.scrollTop + box.top - frame.top + spot.y * box.height
            const away = top > stage.clientHeight * 0.85 || left > stage.clientWidth
            if (centre || away) show(left - stage.clientWidth / 2, top - stage.clientHeight / 2)
            else show(0, 0)
          }),
        )
        return yield* Effect.never
      }),
    ),
)

const styles = {
  ...windowStyles,
  /**
   * In a tab the page is the panel's own box: no layer, no safe area of the window. A panel docked beside another is
   * narrower than the window it is in, so what folds there asks this box (`paneCompact`) and not only the screen.
   */
  tab: css.class({
    containerType: 'inline-size',
    $raw: { containerName: 'review-tab' },
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100%',
    minWidth: 0,
    minHeight: 0,
    backgroundColor: 'bg',
    color: 'fg',
  }),
  barTitle: css.class({ flex: '1 1 0', margin: 0, fontSize: 'base', fontWeight: 'semibold', phone: { display: 'none' }, paneCompact: { display: 'none' } }),
  /** On a phone the list hides behind "2 of 14", in the bar's middle, with how many are answered under it. */
  listButton: css.class({
    display: 'none',
    phone: { display: 'inline-flex', flex: '1 1 0', minWidth: 0, paddingInline: 0.5 },
    paneCompact: { display: 'inline-flex', flex: '1 1 0', minWidth: 0, paddingInline: 0.5 },
  }),
  place: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    minWidth: 0,
    lineHeight: 'snug',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  }),
  placeLine: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5 }),
  placeAnswered: css.class({ fontSize: 'xs', fontWeight: 'normal', color: 'fg-muted' }),
  /** Which review of how many: a press in a tab, where it opens their list, only words over the window. */
  which: css.class({ flex: 'none', fontVariantNumeric: 'tabular-nums', phone: { display: 'none' }, paneCompact: { display: 'none' } }),
  whichWords: css.class({
    flex: 'none',
    fontSize: 'sm',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    phone: { display: 'none' },
  }),
  /** "Send review" is "Send" where the bar has no room for more. */
  wide: css.class({ phone: { display: 'none' } }),
  onlyPhone: css.class({ display: 'none', phone: { display: 'inline-flex' } }),
  /** The phone's list starts with the way to the thread's other reviews. */
  allReviews: css.class({
    display: 'none',
    phone: { display: 'flex', flex: 'none', justifyContent: 'space-between', margin: 0.5 },
    paneCompact: { display: 'flex', flex: 'none', justifyContent: 'space-between', margin: 0.5 },
  }),
  /** On a phone the bar has no room for the question the review asks, so it stands over the picture's title; the tab's box is named, the nearer one is the picture's. */
  asks: css.class({
    display: 'none',
    margin: 0,
    fontSize: 'xs',
    color: 'fg-muted',
    phone: { display: 'block' },
    '@container review-tab (inline-size < 42rem)': { display: 'block' },
  }),
  small: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, margin: 0, fontSize: 'sm', color: 'warning', fontVariantNumeric: 'tabular-nums' }),
  smallIcon: css.class({ flex: 'none', width: '14px', height: '14px' }),
  /** Above the list and always in sight: how far the sitting is, and the way to what is left. */
  progress: css.class({
    flex: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    paddingInline: 1.75,
    paddingBlock: 1.25,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  progressLine: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, minHeight: '28px', fontSize: 'sm' }),
  progressCount: css.class({ fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  position: css.class({
    fontSize: 'sm',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    phone: { display: 'none' },
    paneNarrow: { display: 'none' },
  }),
  keys: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    fontSize: 'xs',
    color: 'fg-muted',
    whiteSpace: 'nowrap',
    phone: { display: 'none' },
    touch: { display: 'none' },
    paneTable: { display: 'none' },
  }),
  /**
   * "Send review": its ring is there to be seen, so it paints on focus however the focus got there — the preset's ring
   * (`outlineColor: 'focus'`, 2 px, a 2 px gap) belongs to `:focus-visible`, which a browser withholds after a mouse press,
   * and the last answer that puts the focus here may well be one.
   */
  send: css.class({ _focus: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' } }),
  /** A tool that is on has a ticked box; only the chosen view is filled, so the two never look the same. */
  tick: css.class({
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    width: '14px',
    height: '14px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'fg-muted',
    borderRadius: 'xs',
    '&[data-on="true"]': { backgroundColor: 'fg', borderColor: 'fg', color: 'bg' },
  }),
  tickMark: css.class({ width: '10px', height: '10px' }),
  main: css.class({ position: 'relative', display: 'flex', flex: '1 1 0', minHeight: 0 }),
  list: css.class({ flex: '1 1 0', minHeight: 0, margin: 0, padding: 1, listStyle: 'none', overflowY: 'auto' }),
  side: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    flex: 'none',
    width: '288px',
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: 'border',
    backgroundColor: 'bg',
    phone: { display: 'none', '&[data-open="true"]': { display: 'flex', position: 'absolute', inset: 0, zIndex: 2, width: '100%', borderInlineEndWidth: 0 } },
    paneCompact: {
      display: 'none',
      '&[data-open="true"]': { display: 'flex', position: 'absolute', inset: 0, zIndex: 2, width: '100%', borderInlineEndWidth: 0 },
    },
  }),
  item: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '56px',
    padding: 0.75,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-current="true"]': { backgroundColor: 'bg-hover', fontWeight: 'semibold' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
  }),
  thumbnail: css.class({
    flex: 'none',
    width: '64px',
    height: '44px',
    objectFit: 'cover',
    objectPosition: 'top',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
  }),
  itemText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 0' }),
  itemTitle: css.class({ $raw: { display: '-webkit-box', WebkitLineClamp: '2', WebkitBoxOrient: 'vertical', overflow: 'hidden' }, lineHeight: 'snug' }),
  state: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    fontSize: 'xs',
    fontWeight: 'normal',
    color: 'fg-muted',
    '&[data-state="good"]': { color: 'success' },
    '&[data-state="change"]': { color: 'warning' },
    '&[data-state="again"]': { color: 'accent' },
  }),
  stateIcon: css.class({ width: '12px', height: '12px' }),
  /** The person's own words, so a look at the list says what they asked for. */
  itemWords: css.class({
    $raw: { display: '-webkit-box', WebkitLineClamp: '2', WebkitBoxOrient: 'vertical', overflow: 'hidden' },
    fontSize: 'xs',
    fontWeight: 'normal',
    lineHeight: 'snug',
    color: 'fg-muted',
    overflowWrap: 'anywhere',
  }),
  /** The room beside the list decides how the tools under the picture stand. */
  change: css.class({ containerType: 'inline-size', display: 'flex', flexDirection: 'column', flex: '1 1 0', minWidth: 0, minHeight: 0 }),
  about: css.class({
    flex: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    paddingInline: 2,
    paddingBlock: 1,
    phone: { paddingInline: 1.5, paddingBlock: 0.75 },
  }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold', lineHeight: 'snug' }),
  drawn: css.class({ flex: 'none', whiteSpace: 'nowrap' }),
  note: css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted', maxHeight: '4.5em', overflowY: 'auto' }),
  replaced: css.class({ margin: 0, fontSize: 'sm', color: 'accent' }),
  /** The pictures' box: their sizes are counted from it, so nothing is measured in script. */
  stage: css.class({
    flex: '1 1 0',
    minHeight: 0,
    overflow: 'auto',
    containerType: 'size',
    backgroundColor: 'bg-muted',
    outline: 'none',
    _focusVisible: { $raw: { boxShadow: 'inset 0 0 0 1px var(--notre-color-accent)' } },
  }),
  columns: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    justifyContent: 'safe center',
    alignItems: 'flex-start',
    gap: 2,
    minHeight: '100%',
    width: 'max-content',
    minWidth: '100%',
    padding: 2,
    phone: { padding: 0, flexDirection: 'column', justifyContent: 'flex-start', alignItems: 'center', gap: 0 },
  }),
  figure: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, flex: 'none' }),
  caption: css.class({ fontSize: 'xs', fontWeight: 'semibold', color: 'fg-muted' }),
  /**
   * The picture's width: whole in the stage, but never under 70 % of its own size when the stage is only too short (it
   * scrolls then), and never over its real size. `--notre-review-side` is the room one picture has across.
   */
  picture: css.class({
    position: 'relative',
    cursor: 'zoom-in',
    $raw: {
      '--notre-review-side': 'calc(100cqw - 32px)',
      '--notre-review-fit':
        'min(var(--natural) * 1px, max(min(var(--notre-review-side), (100cqh - 32px) * var(--ratio)), min(var(--notre-review-side), var(--natural) * 0.7px)))',
      width: 'var(--notre-review-fit)',
      aspectRatio: 'var(--ratio)',
    },
    '&[data-both="true"]': {
      $raw: {
        '--notre-review-side': 'calc(50cqw - 24px)',
        '--notre-review-fit':
          'min(var(--natural) * 1px, max(min(var(--notre-review-side), (100cqh - 56px) * var(--ratio)), min(var(--notre-review-side), var(--natural) * 0.7px)))',
      },
    },
    phone: { $raw: { '--notre-review-fit': 'min(100cqw, var(--natural) * 1px)' } },
    '&[data-zoomed="true"]': { cursor: 'zoom-out', $raw: { width: 'max(var(--natural) * 1px, var(--notre-review-fit) * 1.6)' } },
  }),
  /** Before and after lie on each other, so switching never blinks or moves. */
  image: css.class({ position: 'absolute', inset: 0, display: 'block', width: '100%', height: '100%', '&[data-shown="false"]': { visibility: 'hidden' } }),
  /** On a phone a wide picture is small: the change at its real size fills the room under it. */
  closeUp: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    flex: '1 0 200px',
    alignSelf: 'stretch',
    margin: 0,
    padding: 1,
  }),
  closeUpBox: css.class({ position: 'relative', flex: '1 1 0', overflow: 'hidden' }),
  /** The whole picture at its real size, moved until the change is in the middle, and never past its own edge. */
  closeUpSheet: css.class({
    position: 'absolute',
    $raw: {
      width: 'calc(var(--natural) * 1px)',
      height: 'calc(var(--tall) * 1px)',
      left: 'min(0px, max(100% - var(--natural) * 1px, 50% - var(--x) * var(--natural) * 1px))',
      top: 'min(0px, max(100% - var(--tall) * 1px, 50% - var(--y) * var(--tall) * 1px))',
    },
  }),
  outline: css.class({
    position: 'absolute',
    boxSizing: 'border-box',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'sm',
    pointerEvents: 'none',
    // A light edge outside it, so it shows on a picture of the accent's own colour.
    $raw: { boxShadow: '0 0 0 1px var(--notre-color-bg)' },
  }),
  waiting: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1,
    height: '100%',
    padding: 2,
    fontSize: 'sm',
    color: 'fg-muted',
    textAlign: 'center',
  }),
  words: css.class({ flex: 'none', display: 'flex', alignItems: 'flex-end', gap: 1, paddingInline: 2, paddingTop: 1, phone: { paddingInline: 1 } }),
  /** Under the bar, over its whole width: the field, what it does beside it, and what happens to it on the line below. */
  strip: css.class({
    flex: 'none',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: 1,
    rowGap: 0.5,
    paddingInline: 1.5,
    paddingBlock: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', rowGap: 1, paddingInline: 1 },
  }),
  /** The field is the first thing in the strip; without a button beside it, it takes the whole line. */
  stripAlone: css.class({ gridColumn: '1 / -1' }),
  stripSays: css.class({ gridColumn: '1 / -1', margin: 0, fontSize: 'xs', color: 'fg-muted' }),
  /** The one filled red button: what it does is not taken back. */
  refuse: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 0.75,
    minHeight: '32px',
    paddingInline: 1.5,
    border: 'none',
    borderRadius: 'md',
    backgroundColor: 'danger',
    color: 'bg',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { opacity: 0.9 },
    _disabled: { backgroundColor: 'bg-muted', color: 'fg-subtle', cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { minHeight: 'tap' },
  }),
  field: css.class({
    boxSizing: 'border-box',
    flex: '1 1 0',
    minWidth: 0,
    minHeight: '56px',
    maxHeight: '160px',
    padding: 1,
    resize: 'vertical',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'field-edge',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    phone: { fontSize: 'field' },
  }),
  /**
   * Two groups on one line while both fit, at any width: where they do not, the answers take the next line instead of
   * running under the tools (the owner, 29 December: "overlapping text"), and a tool that still finds no room wraps too.
   */
  tools: css.class({
    flex: 'none',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    paddingInline: 2,
    paddingBlock: 1,
    phone: { paddingInline: 1, paddingBlock: 0.75, gap: 0.5 },
    paneTable: { gap: 0.5 },
  }),
  /**
   * Never narrower than its widest tool, so nothing in it is drawn over the answers. A phone keeps it on one line, where
   * "Shown at N %" gives way a little instead of taking a line of its own.
   */
  look: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    flex: '1 1 auto',
    phone: { flex: '1 0 100%', flexWrap: 'nowrap', minWidth: 0, gap: 0.5 },
    paneTable: { flex: '1 0 100%' },
  }),
  answers: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    marginInlineStart: 'auto',
    phone: { flex: '1 0 100%', gap: 0.5 },
    paneTable: { flex: '1 0 100%' },
  }),
  answer: css.class({
    phone: { flex: '1 1 0' },
    paneTable: { flex: '1 1 0' },
    // The given answer has the colour it has in the list; the accent is left to "Send review".
    '&[aria-pressed="true"][data-review-answer="good"]': { borderColor: 'success', color: 'success' },
    '&[aria-pressed="true"][data-review-answer="change"]': { borderColor: 'warning', color: 'warning' },
  }),
  says: css.class({ fontSize: 'xs', color: 'fg-muted', minWidth: 0 }),
  message: css.class({
    flex: 'none',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    margin: 0,
    paddingInline: 2,
    paddingBlock: 0.75,
    fontSize: 'sm',
    backgroundColor: 'bg-muted',
    '&[data-tone="problem"]': { color: 'danger-ink' },
  }),
  sent: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1.5,
    flex: '1 1 0',
    padding: 3,
    textAlign: 'center',
  }),
} as const

const stateWords = { good: 'Good', change: 'Change this', again: 'New picture, look again', none: 'Not answered' } as const
const stateIcons = { good: iconMasks.check, change: iconMasks.pencil, again: iconMasks.refresh, none: '' } as const

const stateOf = (model: VisualReviewModel, change: ReviewChange, index: number): keyof typeof stateWords =>
  standing(model, change, index)?.verdict ?? (change.replaced === null ? 'none' : 'again')

const diffWords = {
  none: 'New: there is no picture before',
  sizes: 'Sizes differ, so nothing is outlined',
  same: 'No visible difference found',
  most: 'Most of the picture changed',
  areas: '',
} as const

const shapeOf = (pair: Pair | undefined): 'wide' | 'tall' =>
  pair !== undefined && pair.after !== null && pair.after.height > pair.after.width ? 'tall' : 'wide'

/** Before and after beside each other suits tall pictures on a wide window; anything else is larger in one place. */
const drawnSide = (model: VisualReviewModel, pair: Pair | undefined): Side => {
  if (pair?.before === null || pair?.before === undefined) return 'after'
  const side = model.sides[shapeOf(pair)]
  return side === 'both' && (model.zoom !== null || onPhone()) ? 'after' : side
}

const percent = (part: number) => `${String(part * 100)}%`
/** An outline's distance from the picture's edge: a little outside the change, never outside the picture. */
const around = (part: number) => `max(0px, ${percent(part)} - 6px)`

const centreOf = (area: ChangedArea | undefined) => (area === undefined ? null : { x: area.x + area.width / 2, y: area.y + area.height / 2 })

const plural = (count: number, one: string, many: string) => `${String(count)} ${count === 1 ? one : many}`

/** The keys of a review, wherever it is drawn. */
const shortcuts: ReadonlyArray<{ readonly key: string; readonly message: VisualReviewMessage }> = [
  { key: 'ArrowDown', message: VisualReviewMessage.Stepped({ by: 1 }) },
  { key: 'ArrowUp', message: VisualReviewMessage.Stepped({ by: -1 }) },
  { key: 'j', message: VisualReviewMessage.Stepped({ by: 1 }) },
  { key: 'k', message: VisualReviewMessage.Stepped({ by: -1 }) },
  { key: 'n', message: VisualReviewMessage.SteppedToMissing() },
  { key: 'ArrowLeft', message: VisualReviewMessage.Showed({ side: 'before' }) },
  { key: 'ArrowRight', message: VisualReviewMessage.Showed({ side: 'after' }) },
  { key: 'o', message: VisualReviewMessage.ToggledOutlines() },
  { key: 'z', message: VisualReviewMessage.ToggledZoom({ spot: null }) },
  { key: 'g', message: VisualReviewMessage.Answered({ verdict: 'good' }) },
  { key: 'c', message: VisualReviewMessage.Answered({ verdict: 'change' }) },
]

export const VisualReviewNoDeps = VisualReviewDef.make({
  init: $ => {
    const wanted = $.props.open ? readUnsaved($.props.id, $.props.changes) : {}
    const first = $.props.changes.findIndex((change, index) => change.mark === null && wanted[index] === undefined)
    const started = $.set({
      index: Math.max(0, first),
      sides: { wide: 'after', tall: 'both' },
      outlines: true,
      zoom: null,
      list: false,
      pairs: {},
      thumbnails: {},
      wanted,
      stored: {},
      words: {},
      comment: $.props.open ? readComment($.props.id) : $.props.comment,
      strip: $.props.refused ? 'refuse' : 'none',
      saving: null,
      refused: [],
      problem: '',
      notice: '',
      after: 'nothing',
      sending: false,
      sent: false,
      drawn: 100,
    })
    const focused = $.props.shell === 'tab' && !writing() ? started.run(focusPictures) : started
    return Object.keys(wanted).length === 0 ? focused : focused.run(SaveSoon.make())
  },
  update: ($, message) => {
    const { changes } = $.props
    type Patch = Partial<VisualReviewModel>
    /** Moves to a change: fitted again. */
    /** A change opens on its new picture, never on the "before" the last one was left on. */
    const opened = (side: Side): Side => (side === 'before' ? 'after' : side)
    const at = (index: number): Patch => ({
      index,
      sides: { wide: opened($.model.sides.wide), tall: opened($.model.sides.tall) },
      zoom: null,
      list: false,
      notice: '',
    })
    /**
     * Applies `patch`, then does what is due: saves one answer the server does not hold (one at a time, so each names the
     * one before it), and once none is left, sends or closes when that waits.
     */
    const settle = (patch: Patch) => {
      const model = { ...$.model, ...patch }
      if (model.saving !== null || model.sending) {
        keepUnsaved($.props.id, $.model, model)
        return $.evolve(patch)
      }
      const due = Object.entries(model.wanted)[0]
      if (due !== undefined) {
        const [index, wanted] = due
        const saving = { index: Number(index), verdict: wanted.verdict, words: wanted.words }
        keepUnsaved($.props.id, $.model, { ...model, saving })
        return $.evolve({ ...patch, saving, problem: '' }).run(SaveMark.make({ id: $.props.id, change: Number(index), ...wanted }))
      }
      keepUnsaved($.props.id, $.model, model)
      if (model.after === 'close') return $.evolve({ ...patch, after: 'nothing' }).emit(VisualReviewEvents.Closed())
      if (model.after === 'nothing') return $.evolve(patch)
      const refuse = model.after === 'refuse'
      const marks = changes.map((change, index) => savedMark(model, change, index))
      const said = (refuse ? VisualReviews.refusal : VisualReviews.summary)(
        changes.map((change, index) => ({ title: change.title, mark: marks[index] ?? null })),
        model.comment,
      )
      return $.evolve({ ...patch, after: 'nothing', sending: true, problem: '' }).run(
        SendReview.make({
          id: $.props.id,
          threadId: $.props.threadId,
          callId: $.props.callId,
          seen: marks.map(mark => mark?.at ?? null),
          selected: said.selected,
          custom: said.custom,
          comment: model.comment.trim(),
          refuse,
        }),
      )
    }
    const busy = !$.props.open || $.model.sending || $.model.sent
    /** The strip put away, or back to the comment it holds. */
    const unstripped = () => $.evolve({ strip: 'none' }).run(focusPictures)
    /** The answer `verdict` with `words` for a change, on top of the saved one the person sees. */
    const wanting = (index: number, verdict: Wanted['verdict'], words: string): VisualReviewModel['wanted'] => {
      const change = changes[index]
      if (change === undefined) return $.model.wanted
      const saved = savedMark($.model, change, index)
      const { [index]: held, ...rest } = $.model.wanted
      if ($.model.saving === null && saved?.verdict === verdict && saved.words === words.trim()) return rest
      return { ...rest, [index]: { verdict, words, seen: held?.seen ?? saved?.at ?? null, after: change.after, before: change.before } }
    }
    const wordsAt = (index: number) => {
      const change = changes[index]
      return $.model.words[index] ?? (change === undefined ? '' : (standing($.model, change, index)?.words ?? ''))
    }

    return Match.valueTags(message, {
      Closed: () => settle({ after: 'close' }),
      Next: () => ($.props.next === '' ? $ : $.emit(VisualReviewEvents.Next({ id: $.props.next }))),
      Picked: ({ index }) => settle(at(index)),
      Stepped: ({ by }) => {
        const index = Math.min(changes.length - 1, Math.max(0, $.model.index + by))
        return index === $.model.index ? $ : settle(at(index))
      },
      SteppedToMissing: () => settle(at(nextMissing($.model, changes, $.model.index))),
      Showed: ({ side }) => {
        const change = changes[$.model.index]
        const shape = shapeOf(change === undefined ? undefined : $.model.pairs[pairKey(change)])
        return $.evolve({ sides: { ...$.model.sides, [shape]: side }, zoom: side === 'both' ? null : $.model.zoom })
      },
      ToggledOutlines: () => $.evolve({ outlines: !$.model.outlines }),
      ToggledZoom: ({ spot }) => {
        if ($.model.zoom !== null) return $.evolve({ zoom: null })
        const change = changes[$.model.index]
        const area = change === undefined ? undefined : $.model.pairs[pairKey(change)]?.areas[0]
        return $.evolve({ zoom: spot ?? centreOf(area) ?? { x: 0.5, y: 0 } })
      },
      ToggledList: () => $.evolve({ list: !$.model.list }),
      Answered: ({ verdict }) => {
        if (busy) return $
        const index = $.model.index
        if (verdict === 'change') return settle({ wanted: wanting(index, 'change', wordsAt(index)), notice: '' }).run(focusWords)
        const change = changes[index]
        // Words typed for this change stay with the page: "Change this" brings them back.
        const words = change === undefined ? $.model.words : { ...$.model.words, [index]: wordsAt(index) }
        const wanted = wanting(index, 'good', '')
        const answers = { stored: $.model.stored, wanted }
        const step = settle({ ...at(nextMissing(answers, changes, index)), wanted, words })
        // Nothing waits any more: the person's next press is the review's, so the focus goes on it.
        return missingOf(answers, changes).length === 0 ? step.run(focusSend) : step
      },
      Focused: () => $,
      Held: () => $,
      Typed: ({ text }) => {
        const index = $.model.index
        const patch = { words: { ...$.model.words, [index]: text }, wanted: wanting(index, 'change', text) }
        keepUnsaved($.props.id, $.model, { ...$.model, ...patch })
        return $.evolve(patch).run(SaveSoon.make())
      },
      Commenting: () => ($.model.strip === 'comment' && $.model.comment === '' ? unstripped() : $.evolve({ strip: 'comment' }).run(focusComment)),
      Refusing: () => {
        if (busy) return $
        return $.model.strip === 'refuse' ? unstripped() : $.evolve({ strip: 'refuse', notice: '' }).run(focusComment)
      },
      Commented: ({ text }) => {
        keepComment($.props.id, text)
        // Emptied again, the field stays: it never leaves under the caret.
        return $.evolve({ comment: text, strip: $.model.strip === 'none' ? 'comment' : $.model.strip })
      },
      Refuse: () => {
        if (busy) return $
        return $.model.comment.trim() === '' ? $.run(focusComment) : settle({ after: 'refuse', notice: '' })
      },
      Escaped: () => {
        if (!busy && ($.model.strip === 'refuse' || ($.model.strip === 'comment' && $.model.comment === ''))) return unstripped()
        if ($.props.shell === 'window') return settle({ after: 'close' })
        return $.evolve({ list: false }).run(focusPictures)
      },
      Listed: () => $.evolve({ list: false }).emit(VisualReviewEvents.Listed()),
      Drew: ({ percent }) => (percent === $.model.drawn ? $ : $.evolve({ drawn: percent })),
      Done: () => {
        const step = settle(at(nextMissing($.model, changes, $.model.index)))
        return missingOf($.model, changes).length === 0 ? step.run(focusSend) : step
      },
      SaveNow: () => settle({}),
      Saved: ({ index, mark }) => {
        const held = $.model.wanted[index]
        const { [index]: _, ...rest } = $.model.wanted
        const agrees = held === undefined || (held.verdict === mark.verdict && held.words.trim() === mark.words)
        // Changed again while it was being saved: the next save goes on top of this one.
        const wanted = agrees ? rest : { ...rest, [index]: { ...held, seen: mark.at } }
        return settle({ saving: null, stored: { ...$.model.stored, [index]: mark }, wanted, problem: '' })
      },
      Refused: ({ index, verdict, words, after, before, message }) => {
        const { [index]: _, ...wanted } = $.model.wanted
        const refused = [...$.model.refused.filter(each => each.index !== index), { index, verdict, words, after, before, message }]
        return settle({ saving: null, wanted, after: 'nothing', refused }).emit(VisualReviewEvents.Changed({ sent: false }))
      },
      SaveFailed: ({ message }) => $.evolve({ saving: null, after: 'nothing', problem: message }),
      SaveMine: () => {
        const [mine, ...refused] = $.model.refused
        if (mine === undefined) return $
        const change = changes[mine.index]
        const words = { ...$.model.words, [mine.index]: mine.words }
        // An answer is only ever about pictures the person saw: with a new one, they look first and answer again.
        if (change === undefined || !samePictures(change, mine))
          return settle({ ...at(mine.index), refused, words, notice: 'This picture is new: look at it, then answer again.' })
        return settle({ ...at(mine.index), refused, words, wanted: wanting(mine.index, mine.verdict, mine.words) })
      },
      DroppedMine: () => {
        const [mine, ...refused] = $.model.refused
        if (mine === undefined) return $
        const { [mine.index]: _, ...words } = $.model.words
        return settle({ ...at(mine.index), refused, words })
      },
      Left: () => {
        keepUnsaved($.props.id, $.model, { ...$.model, wanted: {} })
        return $.evolve({ wanted: {} }).emit(VisualReviewEvents.Closed())
      },
      Send: () => {
        if (busy) return $
        const missing = missingOf($.model, changes)
        const first = missing[0]
        if (first !== undefined)
          return settle({
            ...at(missing.find(index => index >= $.model.index) ?? first),
            notice: `${plural(missing.length, 'change has', 'changes have')} no answer yet: press Good or Change this on each, then send.`,
          })
        return settle({ after: 'send', notice: '' })
      },
      Sent: () => {
        keepComment($.props.id, '')
        return $.evolve({ sending: false, sent: true, list: false }).emit(VisualReviewEvents.Changed({ sent: true }))
      },
      SendFailed: ({ message }) => $.evolve({ sending: false, problem: message }).emit(VisualReviewEvents.Changed({ sent: false })),
      PairRead: ({ key, pair }) => $.evolve({ pairs: { ...$.model.pairs, [key]: pair } }),
      ReadAgain: ({ key }) => {
        const { [key]: _, ...pairs } = $.model.pairs
        return $.evolve({ pairs })
      },
      Thumbnail: ({ id, src }) => (src === '' ? $ : $.evolve({ thumbnails: { ...$.model.thumbnails, [id]: src } })),
    })
  },
  subscriptions: ({ model, props }) => {
    const { changes } = props
    // The change on screen, then its neighbours, one read at a time: walking on finds the next pictures ready.
    const near = [model.index, model.index + 1, model.index - 1].flatMap(index => changes[index] ?? [])
    const unread = near.find(change => model.pairs[pairKey(change)] === undefined)
    return [
      Subscription.make('thumbnails', [[...new Set(changes.map(change => change.after))].join(' ')] as const, readThumbnails),
      unread !== undefined && Subscription.make('pictures', [unread.after, unread.before] as const, readPair),
      // A tab shares the page with others: its keys work where its focus is (`view`).
      props.shell === 'window' && !model.sent && HtmlSubscription.shortcuts(shortcuts),
    ]
  },
  view: (h, model) => {
    const { changes, title, open, next, place } = h.props
    const tab = h.props.shell === 'tab'
    const strip = model.sent ? 'none' : stripOf(model)
    const change = changes[model.index]
    const pair = change === undefined ? undefined : model.pairs[pairKey(change)]
    const answered = changes.length - missingOf(model, changes).length
    const icon = (glyph: string) => h.span.class(glyph).attr('aria-hidden', 'true')
    const key = (name: string) => h.span.class(styles.key).attr('aria-hidden', 'true').children(name)
    const press = (kind: keyof typeof buttonClasses, message: VisualReviewMessage) =>
      h.button.attr('type', 'button').class(buttonClasses[kind]).on('click', message)

    const tick = (on: boolean) =>
      h.span
        .class(styles.tick)
        .attr('data-on', String(on))
        .attr('aria-hidden', 'true')
        .children(on && icon(`${iconMasks.check} ${styles.tickMark}`))

    const itemView = (each: ReviewChange, index: number) => {
      const state = stateOf(model, each, index)
      const small = model.thumbnails[each.after]
      const words = state === 'change' ? (standing(model, each, index)?.words.trim() ?? '') : ''
      return h.li.key(String(index)).children(
        h.button
          .attr('type', 'button')
          .class(styles.item)
          .attr('data-review-item', String(index))
          .attr('aria-current', index === model.index ? 'true' : undefined)
          .on('click', VisualReviewMessage.Picked({ index }))
          .children(
            small === undefined
              ? h.span.key('empty').class(styles.thumbnail).attr('aria-hidden', 'true')
              : h.img.key('small').class(styles.thumbnail).attr('src', small).attr('alt', ''),
            h.span.class(styles.itemText).children(
              h.span.class(styles.itemTitle).children(each.title),
              h.span
                .class(styles.state)
                .attr('data-state', state)
                .children(stateIcons[state] !== '' && icon(`${stateIcons[state]} ${styles.stateIcon}`), stateWords[state]),
              words !== '' && h.span.class(styles.itemWords).attr('data-review-item-words', '').children(words),
            ),
          ),
      )
    }

    const outlinesView = (pictures: Pair, marker: 'data-review-area' | 'data-review-close-up-area') =>
      model.outlines
        ? pictures.areas.map((area, index) =>
            h.span
              .key(`area-${String(index)}`)
              .class(styles.outline)
              .attr(marker, String(index))
              .attr('aria-hidden', 'true')
              .style({ left: around(area.x), top: around(area.y), right: around(1 - area.x - area.width), bottom: around(1 - area.y - area.height) }),
          )
        : []

    const pictureView = (side: 'before' | 'after', drawn: Side, pictures: Pair) => {
      const shown = side === 'before' ? pictures.before : pictures.after
      if (shown === null || change === undefined) return null
      // In one place both pictures of the same size are there, one hidden: switching moves nothing.
      const under = side === 'before' ? pictures.after : pictures.before
      const together = drawn !== 'both' && under !== null && under.width === shown.width && under.height === shown.height
      const image = (picture: Picture, which: 'before' | 'after') =>
        h.img
          .key(which)
          .class(styles.image)
          .attr('src', picture.src)
          .attr('alt', `${change.title}, ${which}`)
          .attr('data-review-side', which)
          .attr('data-shown', String(which === side))
          .attr('draggable', 'false')
      return h.figure
        .key(drawn === 'both' ? side : 'one')
        .class(styles.figure)
        .children(
          drawn === 'both' && h.figcaption.class(styles.caption).children(side === 'before' ? 'Before' : 'After'),
          h.div
            .class(styles.picture)
            .style({ '--natural': String(shown.width), '--ratio': String(shown.width / shown.height) })
            .attr('data-review-picture', side)
            .attr('data-both', String(drawn === 'both'))
            .attr('data-zoomed', String(model.zoom !== null))
            .children(
              ...(together ? [image(side === 'before' ? shown : under, 'before'), image(side === 'before' ? under : shown, 'after')] : [image(shown, side)]),
              ...outlinesView(pictures, 'data-review-area'),
            ),
        )
    }

    /** The first difference at its real size, under a wide picture on a phone; Before and After switch it too. */
    const closeUpView = (side: 'before' | 'after', pictures: Pair) => {
      const spot = centreOf(pictures.areas[0])
      const { before, after } = pictures
      if (!onPhone() || model.zoom !== null || spot === null || before === null || after === null || after.width <= after.height) return null
      return h.figure
        .key('close-up')
        .class(styles.closeUp)
        .attr('data-review-close-up', side)
        .children(
          h.figcaption.class(styles.caption).children('The change at its real size'),
          h.div.class(styles.closeUpBox).children(
            h.div
              .class(styles.closeUpSheet)
              .style({ '--natural': String(after.width), '--tall': String(after.height), '--x': String(spot.x), '--y': String(spot.y) })
              .children(
                ...(['before', 'after'] as const).map(which =>
                  h.img
                    .key(which)
                    .class(styles.image)
                    .attr('src', (which === 'before' ? before : after).src)
                    .attr('alt', '')
                    .attr('data-shown', String(which === side))
                    .attr('draggable', 'false'),
                ),
                ...outlinesView(pictures, 'data-review-close-up-area'),
              ),
          ),
        )
    }

    const stageView = (each: ReviewChange) => {
      const drawn = drawnSide(model, pair)
      const first = centreOf(pair?.areas[0])
      return h.div
        .key('stage')
        .class(styles.stage)
        .attr('data-review-stage', '')
        .ref(Pictures)
        .attr('tabindex', '0')
        .attr('role', 'group')
        .attr('aria-label', `Pictures of ${each.title}`)
        .onMount(
          Stage({
            view: `${pairKey(each)} ${pair === undefined ? 'reading' : 'read'} ${model.zoom === null ? 'fit' : `${String(model.zoom.x)},${String(model.zoom.y)}`}`,
            spot: model.zoom ?? first,
            centre: model.zoom !== null,
          }),
        )
        .children(
          pair === undefined
            ? PanelParts.loading(h, { label: 'Reading the pictures…', rows: 4, marker: 'data-pictures-loading' }).key('reading')
            : pair.error !== ''
              ? h.div
                  .key('error')
                  .class(styles.waiting)
                  .attr('role', 'alert')
                  .children(
                    `These pictures could not be read: ${pair.error}`,
                    press('secondarySm', VisualReviewMessage.ReadAgain({ key: pairKey(each) }))
                      .attr('data-review-retry', '')
                      .children('Retry'),
                  )
              : h.div
                  .key(pairKey(each))
                  .class(styles.columns)
                  .children(
                    drawn !== 'after' && pictureView('before', drawn, pair),
                    drawn !== 'before' && pictureView('after', drawn, pair),
                    drawn !== 'both' && closeUpView(drawn, pair),
                  ),
        )
    }

    /** What the person is told besides the pictures: a refused answer first, then a failed save, then what is still missing. */
    const messageView = () => {
      const mine = model.refused[0]
      const about = mine === undefined ? undefined : changes[mine.index]
      if (mine !== undefined)
        return h.div
          .key('refused')
          .class(styles.message)
          .attr('role', 'alert')
          .attr('data-review-refused', '')
          .children(
            `${about?.title ?? 'This change'}: ${mine.message} Your answer was “${stateWords[mine.verdict]}”${mine.words === '' ? '' : `: ${mine.words}`}.`,
            open &&
              press('secondarySm', VisualReviewMessage.SaveMine())
                .attr('data-review-mine', '')
                .children(about !== undefined && samePictures(about, mine) ? 'Save mine instead' : 'Look at the new picture'),
            press('ghostSm', VisualReviewMessage.DroppedMine()).attr('data-review-theirs', '').children('Keep the saved one'),
          )
      if (model.problem !== '')
        return h.div
          .key('problem')
          .class(styles.message)
          .attr('data-tone', 'problem')
          .attr('role', 'alert')
          .attr('data-review-problem', '')
          .children(
            Object.keys(model.wanted).length > 0 ? `Your last answer is not saved yet: ${model.problem}` : `Not sent: ${model.problem}`,
            Object.keys(model.wanted).length > 0 && press('secondarySm', VisualReviewMessage.SaveNow()).children('Retry'),
            Object.keys(model.wanted).length > 0 && press('ghostSm', VisualReviewMessage.Left()).children('Close without saving it'),
          )
      return model.notice === '' ? null : h.div.key('notice').class(styles.message).attr('role', 'status').attr('data-review-notice', '').children(model.notice)
    }

    const aboutView = (each: ReviewChange) => {
      const again = each.replaced
      const earlier = again?.earlier ?? null
      const shown = pair?.after ?? null
      return h.div.class(styles.about).children(
        h.p.class(styles.asks).children(title),
        h.h3.class(styles.title).attr('data-review-title', '').children(each.title),
        each.note !== '' && h.p.class(styles.note).children(each.note),
        shown !== null &&
          PictureSizes.small(shown) &&
          h.p
            .class(styles.small)
            .attr('data-review-small', '')
            .children(
              icon(`${iconMasks.triangleAlert} ${styles.smallIcon}`),
              // Zoom enlarges it, and the bar then says by how much: the note must not still claim its real size.
              model.zoom !== null && model.drawn > 100
                ? `Small picture: ${String(shown.width)} × ${String(shown.height)} px.`
                : `Small picture: ${String(shown.width)} × ${String(shown.height)} px, shown at its real size.`,
            ),
        again !== null &&
          h.p
            .class(styles.replaced)
            .attr('data-review-replaced', '')
            .children(
              `Picture replaced: ${again.why}`,
              earlier !== null && ` You answered “${stateWords[earlier.verdict]}” about the earlier one${earlier.words === '' ? '' : `: ${earlier.words}`}.`,
            ),
      )
    }

    const wordsView = (index: number, verdict: Mark['verdict'] | undefined, words: string) =>
      verdict === 'change' &&
      h.div
        .key(`words-${String(index)}`)
        .class(styles.words)
        .children(
          h.textarea
            .class(styles.field)
            .attr('aria-label', 'What should change')
            .attr('placeholder', 'What should change? (optional)')
            .attr('data-review-words', '')
            .attr('readonly', open ? undefined : '')
            .value(model.words[index] ?? words)
            .ref(Words)
            .on('input', ({ value }) => VisualReviewMessage.Typed({ text: value }))
            .on('keydown', ({ key: name, shift, composing }) => (name === 'Enter' && !shift && !composing ? VisualReviewMessage.Done() : undefined), {
              preventDefault: true,
            }),
          open && press('secondary', VisualReviewMessage.Done()).attr('data-review-done', '').children('Close'),
        )

    const counted = plural(changes.length, 'picture', 'pictures')
    /** What becomes of the words in the strip, said under them. */
    const stripWords = () => {
      if (strip === 'refuse') {
        if (!open) return 'You refused this review.'
        const whole = changes.length === 1 ? 'Refuses the picture.' : `Refuses all ${counted}.`
        return answered === 0 ? whole : `${whole} Your ${answered === 1 ? 'answer goes' : `${String(answered)} answers go`} with it.`
      }
      return open ? 'Goes with your answers.' : 'Your comment on the whole review.'
    }
    /** GitHub's review comment and its verdict in one place: ⌘Enter does what the strip is for, Enter writes a line. */
    const stripView = () =>
      strip !== 'none' &&
      h.div
        .key('strip')
        .class(styles.strip)
        .attr('data-review-strip', strip)
        .children(
          h.textarea
            .class(classes(styles.field, (strip !== 'refuse' || !open) && styles.stripAlone))
            .attr('rows', '1')
            .attr('maxlength', '4000')
            .attr('aria-label', strip === 'refuse' ? 'Why you refuse the whole visual review' : 'Comment on the whole visual review')
            .attr('placeholder', strip === 'refuse' ? 'Why not? The agent reads this.' : 'Comment on the whole visual review (optional)')
            .attr('data-review-comment', '')
            .attr('readonly', open && !model.sending ? undefined : '')
            .value(model.comment)
            .ref(Comment)
            .on('input', ({ value }) => VisualReviewMessage.Commented({ text: value }))
            .on(
              'keydown',
              ({ key: name, ctrl, meta, composing }) =>
                name !== 'Enter' || !(ctrl || meta) || composing ? undefined : strip === 'refuse' ? VisualReviewMessage.Refuse() : VisualReviewMessage.Send(),
              { preventDefault: true },
            ),
          open &&
            strip === 'refuse' &&
            h.button
              .attr('type', 'button')
              .class(styles.refuse)
              .attr('data-review-refuse', '')
              .disabled(model.sending || model.comment.trim() === '')
              .on('click', VisualReviewMessage.Refuse())
              .children(model.sending ? 'Refusing…' : 'Refuse visual review', key(ShortcutKeys.sendNow())),
          h.p
            .class(styles.stripSays)
            .attr('data-review-strip-says', '')
            .children(
              stripWords(),
              // A phone has neither ⌘ nor Ctrl.
              open && strip === 'comment' && h.span.class(styles.wide).children(` ${ShortcutKeys.sendNow()} sends the visual review.`),
            ),
        )

    const toolsView = (index: number, verdict: Mark['verdict'] | undefined) => {
      const drawn = drawnSide(model, pair)
      const enlarged = model.zoom !== null && model.drawn > 100
      const sides: ReadonlyArray<{ readonly value: Side; readonly label: string }> = [
        { value: 'before', label: 'Before' },
        { value: 'after', label: 'After' },
        ...(onPhone() ? [] : [{ value: 'both' as const, label: 'Side by side' }]),
      ]
      // In a tab this bar owns the panel's bottom: a phone's New button would stand on "Good".
      return h.div
        .class(styles.tools)
        .attr('data-review-tools', '')
        .attr('data-panel-bottom-bar', h.props.shell === 'tab' ? '' : undefined)
        .children(
          h.div
            .class(styles.look)
            .attr('data-review-look', '')
            .children(
              pair !== undefined &&
                pair.before !== null &&
                PanelParts.segmented(h, {
                  label: 'Picture',
                  value: drawn,
                  options: sides,
                  onPick: side => VisualReviewMessage.Showed({ side }),
                  marker: 'data-review-show',
                }),
              pair !== undefined &&
                pair.before !== null &&
                drawn !== 'both' &&
                // The bar has room for one of the two: how far a picture is enlarged matters more than a hint already read.
                !enlarged &&
                h.span.class(styles.keys).attr('aria-hidden', 'true').children(key('←'), key('→'), 'to switch'),
              pair?.diff === 'areas' &&
                press('ghostSm', VisualReviewMessage.ToggledOutlines())
                  .attr('aria-pressed', String(model.outlines))
                  .attr('data-review-outlines', '')
                  .children(tick(model.outlines), 'Outlines', key('O')),
              pair !== undefined &&
                pair.error === '' &&
                press('ghostSm', VisualReviewMessage.ToggledZoom({ spot: null }))
                  .attr('aria-pressed', String(model.zoom !== null))
                  .attr('data-review-zoom', '')
                  .children(tick(model.zoom !== null), 'Zoom', key('Z')),
              enlarged &&
                h.span
                  .class(classes(styles.says, styles.drawn))
                  .attr('data-review-drawn', '')
                  .attr('data-tip', 'In percent of the picture’s real size')
                  .children(`Shown at ${String(model.drawn)} %`),
              pair !== undefined && diffWords[pair.diff] !== '' && h.span.class(styles.says).attr('data-review-diff', pair.diff).children(diffWords[pair.diff]),
            ),
          h.div
            .class(styles.answers)
            .attr('data-review-answers', '')
            .children(
              press('icon', VisualReviewMessage.Stepped({ by: -1 }))
                .attr('aria-label', 'Previous change')
                .attr('data-tip', 'Previous change (↑)')
                .children(icon(iconMasks.arrowUp)),
              h.span.class(styles.position).children(`Picture ${String(index + 1)} of ${String(changes.length)}`),
              press('icon', VisualReviewMessage.Stepped({ by: 1 }))
                .attr('aria-label', 'Next change')
                .attr('data-tip', 'Next change (↓)')
                .children(icon(iconMasks.arrowDown)),
              open &&
                h.button
                  .attr('type', 'button')
                  .class(classes(buttonClasses.secondary, styles.answer))
                  .attr('aria-pressed', String(verdict === 'change'))
                  .attr('data-review-answer', 'change')
                  .on('click', VisualReviewMessage.Answered({ verdict: 'change' }))
                  .children(icon(iconMasks.pencil), 'Change this', key('C')),
              open &&
                h.button
                  .attr('type', 'button')
                  .class(classes(verdict === undefined ? buttonClasses.primary : buttonClasses.secondary, styles.answer))
                  .attr('aria-pressed', String(verdict === 'good'))
                  .attr('data-review-answer', 'good')
                  .on('click', VisualReviewMessage.Answered({ verdict: 'good' }))
                  .children(icon(iconMasks.check), 'Good', key('G')),
              !open && verdict !== undefined && h.span.class(styles.says).children(`Your answer: ${stateWords[verdict]}`),
            ),
        )
    }

    const progressView = () =>
      h.div.class(styles.progress).children(
        h.div.class(styles.progressLine).children(
          h.span
            .class(styles.progressCount)
            .attr('data-review-progress', '')
            .children(`${String(answered)} of ${String(changes.length)} answered`),
          nextMissing(model, changes, model.index) !== model.index &&
            press('ghostSm', VisualReviewMessage.SteppedToMissing())
              .attr('data-tip', 'Next change without an answer (N)')
              .attr('data-review-missing', '')
              .children('Next unanswered', key('N')),
        ),
        meterBar(h, {
          value: answered,
          max: changes.length,
          role: 'progressbar',
          label: 'Changes answered',
          tone: answered === changes.length ? 'success' : 'accent',
        }),
      )

    const sentView = () => {
      const wanted = changes.filter((each, index) => standing(model, each, index)?.verdict === 'change').length
      const good = `${plural(changes.length - wanted, 'change is', 'changes are')} good`
      const verdicts = wanted === 0 ? `${good}.` : `${good}, ${String(wanted)} to change.`
      const outcome = model.strip === 'refuse' ? `The agent reads why${answered === 0 ? '' : ', with what you had answered'}.` : verdicts

      return h.div
        .key('sent')
        .class(styles.sent)
        .attr('role', 'status')
        .attr('data-review-sent', '')
        .children(
          h.h3.class(styles.title).children(model.strip === 'refuse' ? 'Review refused' : 'Review sent'),
          h.p.class(styles.note).children(outcome, model.strip !== 'refuse' && model.comment.trim() !== '' && ' Your comment went with them.'),
          next !== '' && press('primary', VisualReviewMessage.Next()).attr('data-review-next', '').children('Next visual review'),
          press(next === '' ? 'primary' : 'secondary', VisualReviewMessage.Closed())
            .attr('data-review-close', '')
            .children('Close'),
        )
    }

    /** The whole review. In a dialog its parts name it and say where the focus starts; a tab has neither. */
    const bodyView = (dialog?: AlertDialogParts) => {
      // "Send review": a button of its own, so Enter and Space press it once the last change is answered, and a key
      // still held presses nothing. Opened with everything answered, it is where the focus starts.
      const all = answered === changes.length
      const sendButton = () => {
        const button = h.button
          .attr('type', 'button')
          .class(classes(all ? buttonClasses.primary : buttonClasses.secondary, styles.send))
          .attr('data-review-send', '')
          .ref(SendButton)
          .on('click', VisualReviewMessage.Send())
          .on('keydown', sendKeyDown, { preventDefault: true })
          .children(
            model.sending ? 'Sending…' : h.span.children('Send', h.span.class(styles.wide).children(' visual review')),
            // The hint says what the focus is for, so it comes with the focus: only once no change waits.
            all && h.span.class(styles.key).attr('aria-hidden', 'true').attr('data-review-enter', '').children('↵'),
            h.span.class(srOnly).children(`, ${String(answered)} of ${String(changes.length)} answered`),
          )

        return all && dialog !== undefined ? dialog.initialFocus(button) : button
      }
      const heading = () => h.h2.class(classes(styles.barTitle, truncate)).children(title)
      const reviewPlace = place === null ? '' : `Visual review ${String(place.at)} of ${String(place.of)}`
      const picturePlace = `Picture ${String(model.index + 1)} of ${String(changes.length)}`

      return [
        h.header
          .key('bar')
          .class(styles.bar)
          .children(
            // A tab has its own × on a desk; on a phone this is the way back to the thread.
            h.span
              .key('close')
              .class(tab ? styles.onlyPhone : '')
              .children(
                closeButton(h, { onPress: VisualReviewMessage.Closed(), label: tab ? 'Back to the thread, and go on later' : 'Close, and go on later' }),
              ),
            place !== null &&
              (tab
                ? press('ghost', VisualReviewMessage.Listed())
                    .class(classes(buttonClasses.ghost, styles.which))
                    .attr('data-review-all', '')
                    .attr('aria-haspopup', 'dialog')
                    .children(reviewPlace, icon(iconMasks.chevronDown))
                : h.span.class(styles.whichWords).attr('data-review-place', '').children(reviewPlace)),
            dialog === undefined ? heading() : dialog.title(heading()),
            !model.sent &&
              press('ghost', VisualReviewMessage.ToggledList())
                .class(classes(buttonClasses.ghost, styles.listButton))
                .attr('aria-expanded', String(model.list))
                .attr('data-review-list', '')
                .children(
                  h.span.class(styles.place).children(
                    h.span.class(styles.placeLine).children(reviewPlace === '' ? picturePlace : reviewPlace, icon(iconMasks.chevronDown)),
                    h.span
                      .class(styles.placeAnswered)
                      .attr('data-review-answered', '')
                      .children(`${reviewPlace === '' ? '' : `${picturePlace} · `}${String(answered)} answered`),
                  ),
                ),
            open &&
              !model.sent && [
                press('icon', VisualReviewMessage.Commenting())
                  .key('comment')
                  .attr('aria-label', 'Comment on the whole visual review')
                  .attr('aria-expanded', String(strip === 'comment'))
                  .attr('data-tip', 'Comment on the whole visual review')
                  .attr('data-review-comment-open', '')
                  .children(icon(iconMasks.chat)),
                press('ghost', VisualReviewMessage.Refusing())
                  .key('refuse')
                  .attr('aria-expanded', String(strip === 'refuse'))
                  .attr('data-tip', 'Refuse the whole visual review, with a reason')
                  .attr('data-review-refuse-open', '')
                  .children('Refuse'),
              ],
            open && !model.sent && strip !== 'refuse' && sendButton(),
          ),
        stripView(),
        model.sent
          ? sentView()
          : h.div
              .key('main')
              .class(styles.main)
              .children(
                h.div
                  .class(styles.side)
                  .attr('data-open', String(model.list))
                  .children(
                    tab &&
                      place !== null &&
                      press('ghost', VisualReviewMessage.Listed())
                        .class(classes(buttonClasses.ghost, styles.allReviews))
                        .attr('data-review-all-phone', '')
                        .children(place.of === 1 ? 'The visual review' : `All ${String(place.of)} visual reviews`, icon(iconMasks.chevron)),
                    progressView(),
                    h.ol
                      .class(styles.list)
                      .attr('aria-label', 'Changes')
                      .children(...changes.map(itemView)),
                  ),
                change !== undefined &&
                  h.div.class(styles.change).children(
                    aboutView(change),
                    // Every change answered: the focus starts on Send review instead (the button above).
                    (all && open) || dialog === undefined ? stageView(change) : dialog.initialFocus(stageView(change)),
                    messageView(),
                    wordsView(model.index, standing(model, change, model.index)?.verdict, standing(model, change, model.index)?.words ?? ''),
                    toolsView(model.index, standing(model, change, model.index)?.verdict),
                  ),
              ),
      ]
    }

    if (tab)
      return h.section
        .class(styles.tab)
        .attr('data-visual-review', h.props.id)
        .attr('aria-label', title)
        .on(
          'keydown',
          ({ key: name, ctrl, meta, alt, editable, composing }) => {
            if (composing || ctrl || meta || alt) return undefined
            if (name === 'Escape') return VisualReviewMessage.Escaped()
            return editable || model.sent ? undefined : shortcuts.find(each => each.key === name)?.message
          },
          { preventDefault: true },
        )
        .children(...bodyView())

    return windowView(h, {
      id: `visual-review-${h.props.id}`,
      marker: 'data-visual-review',
      name: h.props.id,
      closed: VisualReviewMessage.Escaped(),
      body: bodyView,
    })
  },
})

export const VisualReview = VisualReviewNoDeps.pipe(Component.provide([SaveMark.layer, SendReview.layer], { local: true }))
