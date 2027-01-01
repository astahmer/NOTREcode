import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { type AlertDialogParts, Dialog } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { threadsTitles } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { describeError } from '@notrecode/web-plugin/errors'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Schema, Stream } from 'effect'
import { QuestionLine } from '../question-board.ts'
import { Question, questionsBoard, questionsGet, questionsPending } from '../question-contracts.ts'
import { questionChanges } from './question-changes.ts'
import { ReviewGroup } from './review-group.ts'
import { reviewProps, VisualReview } from './visual-review.ts'

/**
 * The visual reviews of one thread in a tab, one after the other, oldest first: the one that is sent or refused makes
 * room for the next, and the bar says which of how many it is. It draws the same review as the window over the thread
 * (`visual-review.ts`, `shell: 'tab'`), so an answer given in one is there in the other.
 *
 * What it counts is this sitting: the reviews that waited when it opened, and those asked since, at the end. A review
 * keeps its number when it is sent, so "3 of 10" never becomes "2 of 9" under the person. After the last one the tab says
 * what became of each, and one asked later waits for a press instead of taking the screen.
 *
 * That screen also lists the reviews other threads ask for (the owner, 29 December: "i dont see the older ones here"),
 * from the same `questions.board` read the Questions panel makes across threads: one press opens it in this tab.
 */

export const reviewsUrl = PanelUrl.make({
  plugin: 'reviews',
  fields: { thread: Schema.String, review: Schema.String },
  defaults: { thread: '', review: '' },
})

/** A review another thread waits on: what the end screen lists of it before it is opened. */
const Elsewhere = Schema.Struct({ id: Schema.String, thread: Schema.String, threadTitle: Schema.String, title: Schema.String, pictures: Schema.Int })
type Elsewhere = typeof Elsewhere.Type

const ReviewsMessage = UiSchema.TaggedEnum({
  ReadUrl: { thread: Schema.String, review: Schema.String },
  Opened: { thread: Schema.String },
  /** The reviews that wait on the person now, oldest first, and the thread's title. */
  Loaded: { waiting: Schema.Array(Question), title: Schema.String },
  /** What became of reviews that no longer wait. */
  Settled: { questions: Schema.Array(Question) },
  Failed: { message: Schema.String },
  Picked: { id: Schema.String },
  /** The reviews that wait on the person in every thread, from the Questions panel's read across threads. */
  Others: { reviews: Schema.Array(Elsewhere) },
  /** One of them pressed: read whole, then on screen. */
  Visited: { id: Schema.String },
  /** The one pressed, read whole. */
  Fetched: { question: Question },
  /** The review on screen was sent or refused, or the server holds something else than it draws. */
  Changed: { id: Schema.String, sent: Schema.Boolean },
  Listed: { open: Schema.Boolean },
  /** On to the next one that waits, from the last screen. */
  WentOn: {},
  Left: {},
  Focused: {},
})
type ReviewsMessage = typeof ReviewsMessage.Type

const ReviewsModel = Schema.Struct({
  thread: Schema.String,
  /** The thread the panel was opened with: it wins over an address read late. */
  opening: Schema.String,
  title: Schema.String,
  /** The reviews of this sitting, in the order they are done; a settled one keeps its place. */
  reviews: Schema.Array(Question),
  /** The one on screen; '' is the screen after the last. */
  current: Schema.String,
  /** The one the address named before the reviews were read. */
  wanted: Schema.String,
  loaded: Schema.Boolean,
  error: Schema.String,
  listing: Schema.Boolean,
  asked: Schema.Int,
  /** The reviews other threads wait on; the end screen leaves out those of this sitting. */
  elsewhere: Schema.Array(Elsewhere),
})
type ReviewsModel = typeof ReviewsModel.Type

const waits = (question: Question) => question.status === 'open'

/** The next that waits after `id`, else the oldest that does; '' when none is left. */
const nextAfter = (reviews: ReadonlyArray<Question>, id: string): string => {
  const at = reviews.findIndex(each => each.id === id)
  return (reviews.slice(at + 1).find(waits) ?? reviews.find(each => waits(each) && each.id !== id))?.id ?? ''
}

/** The sitting after a read: settled ones stay settled and in place, new ones join at the end. */
const joined = (reviews: ReadonlyArray<Question>, waiting: ReadonlyArray<Question>): ReadonlyArray<Question> => {
  const fresh = new Map(waiting.map(question => [question.id, question]))
  const known = new Set(reviews.map(question => question.id))
  return [...reviews.map(question => (waits(question) ? (fresh.get(question.id) ?? question) : question)), ...waiting.filter(each => !known.has(each.id))]
}

const readWaiting = ([thread]: readonly [string, number]) =>
  LiveRead.follow({
    changes: questionChanges(thread),
    read: KernelClient.use(client =>
      Effect.all(
        [
          client.invoke(questionsPending, { threadId: thread }),
          client.invoke(threadsTitles, { threads: [thread] }).pipe(
            Effect.map(page => page.threads[0]?.title ?? ''),
            Effect.orElseSucceed(() => ''),
          ),
        ],
        { concurrency: 2 },
      ),
    ).pipe(Effect.map(([pending, title]) => ReviewsMessage.Loaded({ waiting: pending.filter(question => question.review !== undefined), title }))),
    failed: error => ReviewsMessage.Failed({ message: describeError(error) }),
  })

/** The open reviews of every thread, oldest first: `questions.board` across threads, with each thread's title. */
const readElsewhere = () =>
  LiveRead.follow({
    changes: questionChanges(''),
    read: KernelClient.use(client =>
      client.invoke(questionsBoard, { group: 'open', direction: 'reviews', limit: 200 }).pipe(
        Effect.flatMap(board => {
          // Oldest first, as this thread's own are done: the board reads newest first, and keeps that order on a tie.
          const rows = board.rows
            .filter(row => row.source === 'question' && row.review !== undefined && row.needsPerson && row.threadId !== null)
            .toReversed()
            .toSorted((one, other) => (one.askedAt ?? 0) - (other.askedAt ?? 0))
          const threads = [...new Set(rows.flatMap(row => (row.threadId === null ? [] : [row.threadId])))].slice(0, 100)
          return (threads.length === 0 ? Effect.succeed({ threads: [] }) : client.invoke(threadsTitles, { threads })).pipe(
            Effect.map(page => new Map(page.threads.map(each => [each.id, each.title]))),
            Effect.orElseSucceed(() => new Map<string, string>()),
            Effect.map(titles =>
              ReviewsMessage.Others({
                reviews: rows.map(row => ({
                  id: row.id.replace(/^q:/, ''),
                  thread: row.threadId ?? '',
                  threadTitle: titles.get(row.threadId ?? '') ?? '',
                  title: QuestionLine.of(row.text),
                  pictures: row.review?.changes.length ?? 0,
                })),
              }),
            ),
          )
        }),
      ),
    ),
    failed: error => ReviewsMessage.Failed({ message: describeError(error) }),
  })

/** A review of another thread, read whole to be drawn here. */
class ReadReview extends Command.Service<ReadReview>()('reviews-panel/ReadReview', { args: { id: Schema.String }, success: ReviewsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }) =>
        client.invoke(questionsGet, { id }).pipe(
          Effect.match({
            onSuccess: question => ReviewsMessage.Fetched({ question }),
            onFailure: error => ReviewsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Those of `elsewhere` this sitting does not hold yet. */
const othersOf = (model: Pick<ReviewsModel, 'elsewhere' | 'reviews'>): ReadonlyArray<Elsewhere> => {
  const held = new Set(model.reviews.map(question => question.id))
  return model.elsewhere.filter(each => !held.has(each.id))
}

class ReadOpening extends Command.Service<ReadOpening>()('reviews-panel/ReadOpening', { args: {}, success: ReviewsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(ReviewsMessage.Opened({ thread: params['thread'] ?? '' }))
    }),
  )
}

/** What became of reviews that no longer wait: answered here, in another window, or withdrawn by the agent. */
class ReadSettled extends Command.Service<ReadSettled>()('reviews-panel/ReadSettled', {
  args: { ids: Schema.Array(Schema.String) },
  success: ReviewsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) =>
        Effect.forEach(ids, id => client.invoke(questionsGet, { id }), { concurrency: 4 }).pipe(
          Effect.match({
            onSuccess: questions => ReviewsMessage.Settled({ questions }),
            onFailure: error => ReviewsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * Which review this is: of this thread's, in this sitting; of another thread's, in the list across threads it was
 * opened from (one opened from there is the sitting's only one, and "Review 1 of 1" said nothing).
 */
const placeOf = (model: ReviewsModel, question: Question) => {
  const across = model.elsewhere.filter(each => each.thread !== model.thread)
  const at = question.threadId === model.thread ? -1 : across.findIndex(each => each.id === question.id)
  return at === -1 ? { at: model.reviews.indexOf(question) + 1, of: model.reviews.length } : { at: at + 1, of: across.length }
}

/** What the screen after the last review says. */
const endWords = (model: ReviewsModel) => {
  const { length } = model.reviews
  const others = othersOf(model).length
  if (model.thread === '')
    return others > 0
      ? { title: 'Visual reviews', note: 'Other threads wait on the reviews below.' }
      : { title: 'No thread', note: 'Open this from a thread that asks for a visual review.' }
  if (length === 0)
    return others > 0
      ? { title: 'No visual review waits in this thread', note: 'Other threads wait on the reviews below.' }
      : { title: 'No visual review waits', note: 'When an agent asks for one in this thread, it opens here.' }
  const left = model.reviews.filter(waits).length
  if (left > 0)
    return { title: left === 1 ? 'One more visual review waits' : `${String(left)} more visual reviews wait`, note: 'Asked since you sent the last one.' }
  if (!model.reviews.every(question => question.status === 'answered'))
    return { title: 'No visual review waits any more', note: 'The agent took back what you had not answered.' }
  return { title: length === 1 ? 'The visual review is sent' : `All ${String(length)} visual reviews are sent`, note: 'The agent reads your answers now.' }
}

/** The last screen's one press: Enter goes back to the thread, or on to a review asked meanwhile. */
const EndPress = Html.ref('ReviewsEndPress', 'button')
const focusEnd = HtmlCommand.focus(EndPress, () => ReviewsMessage.Focused())

const styles = {
  panel: css.class({ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minWidth: 0, minHeight: 0, backgroundColor: 'bg', color: 'fg' }),
  end: css.class({ flex: '1 1 0', minHeight: 0, overflowY: 'auto', padding: 4, phone: { padding: 2 } }),
  column: css.class({ display: 'flex', flexDirection: 'column', gap: 2, width: '100%', maxWidth: '616px', marginInline: 'auto' }),
  words: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold', lineHeight: 'snug' }),
  note: css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted' }),
  reading: css.class({ margin: 0, padding: 2, fontSize: 'sm', color: 'fg-muted' }),
  error: css.class({ margin: 0, paddingInline: 2, paddingBlock: 1, fontSize: 'sm', color: 'danger-ink' }),
  /** Under a title a hairline parts the lines, as in every list of the page. */
  rows: css.class({
    display: 'flex',
    flexDirection: 'column',
    '& > button': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border', borderRadius: 0 },
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', minHeight: 0, overflowY: 'auto' }),
  group: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'semibold', color: 'fg-muted' }),
  /** A review of another thread: its question on one line, its thread and pictures under it. */
  other: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    width: '100%',
    minWidth: 0,
    minHeight: '44px',
    paddingInline: 1,
    paddingBlock: 0.75,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  otherTitle: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  otherMeta: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'xs', color: 'fg-muted' }),
  key: css.class({ fontSize: 'xs', opacity: 0.6, phone: { display: 'none' }, touch: { display: 'none' } }),
} as const

const ReviewsDef = Html.component({ name: 'Reviews', model: ReviewsModel, message: ReviewsMessage, events: IslandEvents })

export const ReviewsNoDeps = ReviewsDef.make({
  init: $ =>
    $.set({
      thread: '',
      opening: '',
      title: '',
      reviews: [],
      current: '',
      wanted: '',
      loaded: false,
      error: '',
      listing: false,
      asked: 0,
      elsewhere: [],
    }).run(
      reviewsUrl.load(values => ReviewsMessage.ReadUrl(values)),
      ReadOpening.make(),
    ),
  update: ($, message) => {
    /** Puts `id` on screen and in the address, so a reload or a link comes back to it. */
    const show = (patch: Partial<ReviewsModel>, id: string) => {
      const shown = $.evolve({ ...patch, current: id, listing: false }).run(reviewsUrl.save({ review: id }))
      return id === '' ? shown.run(focusEnd) : shown
    }
    return ReviewsMessage.match(message, {
      ReadUrl: ({ thread, review }) => {
        const named = $.model.opening === '' && thread !== '' ? thread : $.model.thread
        if (!$.model.loaded || named !== $.model.thread) return $.evolve({ thread: named, wanted: review })
        // Back or Forward to a review of this sitting.
        return $.model.reviews.some(each => each.id === review) ? $.evolve({ current: review }) : $
      },
      Opened: ({ thread }) => (thread === '' ? $ : $.evolve({ thread, opening: thread }).run(reviewsUrl.save({ thread }))),
      Loaded: ({ waiting, title }) => {
        const reviews = joined($.model.reviews, waiting)
        const still = new Set(waiting.map(question => question.id))
        const gone = reviews.filter(question => waits(question) && !still.has(question.id)).map(question => question.id)
        const read = { reviews, title, loaded: true, error: '' }
        const start = (reviews.find(each => each.id === $.model.wanted && waits(each)) ?? reviews.find(waits))?.id ?? ''
        const shown = $.model.loaded || start === '' ? $.evolve(read) : show(read, start)
        const asked = gone.length === 0 ? shown : shown.run(ReadSettled.make({ ids: gone }))
        return title === $.model.title ? asked : asked.emit(IslandEvents.TitleChanged({ title: title === '' ? '' : `Reviews · ${title}` }))
      },
      Settled: ({ questions }) => {
        const settled = new Map(questions.map(question => [question.id, question]))
        return $.evolve({ reviews: $.model.reviews.map(question => settled.get(question.id) ?? question) })
      },
      Failed: ({ message: error }) => $.evolve({ error }),
      Picked: ({ id }) => show({}, id),
      Others: ({ reviews }) => $.evolve({ elsewhere: reviews }),
      Visited: ({ id }) => ($.model.reviews.some(each => each.id === id) ? show({}, id) : $.run(ReadReview.make({ id }))),
      Fetched: ({ question }) =>
        question.review === undefined || $.model.reviews.some(each => each.id === question.id)
          ? $
          : show({ reviews: [...$.model.reviews, question] }, question.id),
      Changed: ({ id, sent }) => {
        if (!sent) return $.evolve({ asked: $.model.asked + 1 })
        const reviews = $.model.reviews.map(question => (question.id === id ? { ...question, status: 'answered' as const } : question))
        return ($.model.current === id ? show({ reviews }, nextAfter(reviews, id)) : $.evolve({ reviews })).run(ReadSettled.make({ ids: [id] }))
      },
      Listed: ({ open }) => $.evolve({ listing: open }),
      // After the last of this thread, on through those of the others.
      WentOn: () => {
        const next = nextAfter($.model.reviews, '')
        const other = othersOf($.model)[0]
        return next === '' && other !== undefined ? $.run(ReadReview.make({ id: other.id })) : show({}, next)
      },
      Left: () => $.emit(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: $.model.thread } })),
      Focused: () => $,
    })
  },
  subscriptions: $ => [
    Subscription.make('reviewsUrl', reviewsUrl.changes.pipe(Stream.map(values => ReviewsMessage.ReadUrl(values)))),
    $.model.thread !== '' && Subscription.make('waiting', [$.model.thread, $.model.asked] as const, readWaiting),
    // Read only while the end screen, which lists them, is on.
    $.model.current === '' && Subscription.make('elsewhere', [] as const, readElsewhere),
  ],
  view: (h, model) => {
    const current = model.reviews.find(each => each.id === model.current)
    const rows = () =>
      model.reviews.map(question =>
        ReviewGroup.row(h, { question, ...ReviewGroup.standing(question), press: ReviewsMessage.Picked({ id: question.id }) }).attr(
          'aria-current',
          question.id === model.current ? 'true' : undefined,
        ),
      )

    const reviewView = (question: Question) =>
      question.review !== undefined &&
      VisualReview(h, {
        key: `visual-review:${question.id}`,
        props: reviewProps({
          id: question.id,
          title: QuestionLine.of(question.question),
          threadId: question.threadId ?? null,
          callId: null,
          review: question.review,
          open: waits(question),
          next: '',
          shell: 'tab',
          place: placeOf(model, question),
        }),
        onEmit: {
          Closed: () => ReviewsMessage.Left(),
          Changed: ({ sent }) => ReviewsMessage.Changed({ id: question.id, sent }),
          Next: () => ReviewsMessage.WentOn(),
          Listed: () => ReviewsMessage.Listed({ open: true }),
        },
      })

    const listView = () =>
      Dialog(h, {
        props: { open: model.listing, id: 'reviews-list' },
        onEmit: { RequestedOpen: () => undefined, RequestedClose: () => ReviewsMessage.Listed({ open: false }), Settled: () => undefined },
        view: (dialog: AlertDialogParts) =>
          h.div.children(
            dialog.portal(h.dialog)?.children(
              dialog.backdrop(h.div.class(dialogClasses.backdrop)),
              dialog.viewport(h.div.class(dialogClasses.layer)).children(
                dialog
                  .popup(h.div.class(dialogClasses.sheet))
                  .attr('data-reviews-list', '')
                  .children(
                    h.div
                      .class(dialogClasses.head)
                      .children(
                        dialog.title(h.h2.class(dialogClasses.title)).children(TextKit.plural({ count: model.reviews.length, one: 'visual review' })),
                        closeButton(h, { onPress: ReviewsMessage.Listed({ open: false }) }),
                      ),
                    h.div.class(styles.list).children(...rows()),
                  ),
              ),
            ),
          ),
      })

    /** After the last review, or with none that waits: what became of each, and the way back. */
    const endView = () => {
      const others = othersOf(model)
      const left = model.reviews.filter(waits).length + others.length
      const { title, note } = endWords(model)
      return h.div
        .key('end')
        .class(styles.end)
        .attr('data-reviews-end', '')
        .children(
          h.div.class(styles.column).children(
            h.div.class(styles.words).attr('role', 'status').children(h.h2.class(styles.title).children(title), h.p.class(styles.note).children(note)),
            model.reviews.length > 0 && h.div.class(styles.rows).children(...rows()),
            others.length > 0 &&
              h.div
                .class(styles.words)
                .attr('data-reviews-others', '')
                .children(
                  h.h3.class(styles.group).children('In other threads'),
                  h.div.class(styles.rows).children(
                    ...others.map(each =>
                      h.button
                        .attr('type', 'button')
                        .key(`other:${each.id}`)
                        .class(styles.other)
                        .attr('data-reviews-other', each.id)
                        .on('click', ReviewsMessage.Visited({ id: each.id }))
                        .children(
                          h.span.class(styles.otherTitle).children(each.title),
                          h.span
                            .class(styles.otherMeta)
                            .children(
                              [
                                each.threadTitle === '' ? 'A thread without a title' : each.threadTitle,
                                TextKit.plural({ count: each.pictures, one: 'picture' }),
                              ].join(' · '),
                            ),
                        ),
                    ),
                  ),
                ),
            (model.thread !== '' || others.length > 0) &&
              h.div
                .class(dialogClasses.actions)
                .children(
                  left > 0 &&
                    h.button
                      .key('next')
                      .attr('type', 'button')
                      .class(buttonClasses.primary)
                      .attr('data-reviews-next', '')
                      .ref(EndPress)
                      .on('click', ReviewsMessage.WentOn())
                      .children('Open the next visual review'),
                  left === 0 &&
                    model.thread !== '' &&
                    h.button
                      .key('back')
                      .attr('type', 'button')
                      .class(buttonClasses.primary)
                      .attr('data-reviews-back', '')
                      .ref(EndPress)
                      .on('click', ReviewsMessage.Left())
                      .children('Back to the thread', h.span.class(styles.key).attr('aria-hidden', 'true').children('↵')),
                ),
          ),
        )
    }

    const mainView = () => {
      if (model.loaded || model.thread === '') return current === undefined ? endView() : reviewView(current)
      return model.error === '' && PanelParts.loading(h, { label: 'Reading the visual reviews…', marker: 'data-reviews-loading' }).key('reading')
    }

    return h.section
      .class(styles.panel)
      .attr('data-reviews-panel', model.thread)
      .attr('aria-label', 'Visual reviews')
      .children(model.error !== '' && h.p.key('error').class(styles.error).attr('role', 'alert').children(model.error), mainView(), listView())
  },
})

export const Reviews = ReviewsNoDeps.pipe(Component.provide([ReadOpening.layer, ReadSettled.layer, ReadReview.layer], { local: true }))

export default { component: Reviews, events: IslandEvents } satisfies IslandModule
