import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Schema, Stream } from 'effect'
import { ReviewSummary, reviewsWaiting } from '../contracts.ts'
import { reviewsThreadDiff } from '../thread-diff.ts'
import { reviewMoved } from './review-moved.ts'

/**
 * The review waiting for a decision, in the viewer's `viewer.review` sheet: its thread read from `IslandParams`, the
 * review and how much of its diff was read from `reviews.waiting` and `reviews.threadDiff`, its tests, and the three
 * human decisions as the page's own commands (`reviews.accept`, `reviews.requestchanges`, `reviews.reject`). Request
 * changes needs its text: a review's undelivered line comments do not ride along from the viewer. A decision made here or
 * anywhere else is read back when the thread's review card moves.
 */

/** How much of the reviewed diff was read; null when its diff could not be. */
const Progress = Schema.Struct({ viewed: Schema.Int, files: Schema.Int })

export const ReviewDecideMessage = UiSchema.TaggedEnum({
  Loaded: { threadId: Schema.String, review: Schema.NullOr(ReviewSummary), progress: Schema.NullOr(Progress) },
  /** The thread's review moved (decided, or a new round): read it again. */
  Refreshed: {},
  Failed: { message: Schema.String },
  Typed: { text: Schema.String },
  Retried: {},
  Accepted: {},
  Rejected: {},
  RequestedChanges: {},
})
type ReviewDecideMessage = typeof ReviewDecideMessage.Type

const Model = Schema.Struct({
  /** The thread whose review is decided, from `reviews.waiting`'s answer. */
  threadId: Schema.String,
  /** The review waiting for a decision; null when none does. */
  review: Schema.NullOr(ReviewSummary),
  progress: Schema.NullOr(Progress),
  /** The request-changes text being written. */
  text: Schema.String,
  /** The read finished: true after the answer or a failure. */
  loaded: Schema.Boolean,
  error: Schema.String,
})
type Model = typeof Model.Type

const failed = (message: string) => ReviewDecideMessage.Failed({ message })

/** The thread's waiting review and its viewed count; no pending review answers null. */
export class Load extends Command.Service<Load>()('review-decide/Load', { args: {}, success: ReviewDecideMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(ReviewDecideMessage.Loaded({ threadId, review: null, progress: null }))
          : client.invoke(reviewsWaiting, { threadId }).pipe(
              Effect.flatMap(({ review }) =>
                review === null
                  ? Effect.succeed(ReviewDecideMessage.Loaded({ threadId, review, progress: null }))
                  : client.invoke(reviewsThreadDiff, { threadId }).pipe(
                      Effect.map(diff => ({ viewed: diff.files.filter(file => file.viewed).length, files: diff.files.length })),
                      // The decision never waits on the count: an unreadable diff says so and keeps the buttons.
                      Effect.orElseSucceed(() => null),
                      Effect.map(progress => ReviewDecideMessage.Loaded({ threadId, review, progress })),
                    ),
              ),
              Effect.catch(error => Effect.succeed(failed(`The review could not be read (${describeError(error)}).`))),
            )
    }),
  )
}

const styles = {
  card: css.class({ display: 'grid', gap: 1, minWidth: 0 }),
  title: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  field: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    minHeight: '4.5em',
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    resize: 'vertical',
  }),
  actions: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 1, flexWrap: 'wrap' }),
}

const testsText = (tests: ReviewSummary['tests']) =>
  tests === null
    ? 'Tests unknown: this review kept no totals'
    : tests.count === 0
      ? 'No tests'
      : `${tests.count} ${tests.count === 1 ? 'test' : 'tests'} ${tests.passed === false ? 'failed' : tests.passed === true ? 'passed' : 'ran'}`

const viewedText = (progress: typeof Progress.Type | null) =>
  progress === null
    ? 'Files viewed unknown: the diff could not be read'
    : `${progress.viewed} of ${progress.files} ${progress.files === 1 ? 'file' : 'files'} viewed`

const Def = Html.component({ name: 'ReviewDecide', model: Model, message: ReviewDecideMessage, events: IslandEvents })

export const ReviewDecideNoDeps = Def.make({
  init: $ =>
    $.set({
      threadId: '',
      review: null,
      progress: null,
      text: '',
      loaded: false,
      error: '',
    }).run(Load.make()),
  subscriptions: ({ model }) => [
    model.threadId === ''
      ? false
      : Subscription.make('reviews', model.threadId, threadId => Stream.map(reviewMoved(threadId), () => ReviewDecideMessage.Refreshed())),
  ],
  update: {
    Loaded: ($, { threadId, review, progress }) =>
      $.evolve({
        threadId,
        review,
        progress,
        loaded: true,
        error: '',
        text: review?.id === $.model.review?.id ? $.model.text : '',
      }),
    Refreshed: $ => $.run(Load.make()),
    Failed: ($, { message }) => $.evolve({ loaded: true, error: message }),
    Retried: $ => $.evolve({ loaded: false, error: '' }).run(Load.make()),
    Typed: ($, { text }) => $.evolve({ text }),
    Accepted: $ => ($.model.review === null ? $ : $.emit(IslandEvents.RunCommand({ command: 'reviews.accept', input: { reviewIds: [$.model.review.id] } }))),
    Rejected: $ => ($.model.review === null ? $ : $.emit(IslandEvents.RunCommand({ command: 'reviews.reject', input: { reviewId: $.model.review.id } }))),
    RequestedChanges: $ => {
      const review = $.model.review
      const text = $.model.text.trim()
      if (review === null || text === '') return $
      return $.emit(IslandEvents.RunCommand({ command: 'reviews.requestchanges', input: { reviewId: review.id, text } }))
    },
  },
  view: (h, model) => {
    if (!model.loaded) return h.p.attr('data-review-decide', 'loading').class(styles.note).children('Reading the review…')
    if (model.error !== '')
      return h.div
        .attr('data-review-decide', 'failed')
        .class(styles.card)
        .children(
          h.p.attr('role', 'alert').class(inlineError).children(model.error),
          h.div.class(styles.actions).children(
            h.button
              .attr('type', 'button')
              .attr('data-review-decide-action', 'retry')
              .class(buttonClasses.secondarySm)
              .on('click', () => ReviewDecideMessage.Retried())
              .children('Retry'),
          ),
        )
    const review = model.review
    if (review === null) return h.p.attr('data-review-decide', 'none').class(styles.note).children('No review waits for a decision.')

    const empty = model.text.trim() === ''
    return h.div
      .attr('data-review-decide', review.id)
      .class(styles.card)
      .children(
        h.p.class(styles.title).children(`Review · ${review.agent}`),
        h.p.attr('data-review-decide-viewed', '').class(styles.note).children(viewedText(model.progress)),
        h.p.attr('data-review-decide-tests', '').class(styles.note).children(testsText(review.tests)),
        h.textarea
          .attr('data-review-decide-text', '')
          .attr('aria-label', 'Changes to request')
          .attr('placeholder', 'Changes to request')
          .class(styles.field)
          .value(model.text)
          .on('input', ({ value }) => ReviewDecideMessage.Typed({ text: value })),
        h.div.class(classes(styles.actions, phoneTargets)).children(
          h.button
            .attr('type', 'button')
            .attr('data-review-decide-action', 'reject')
            .class(buttonClasses.secondarySm)
            .on('click', () => ReviewDecideMessage.Rejected())
            .children('Reject'),
          h.button
            .attr('type', 'button')
            .attr('data-review-decide-action', 'requestchanges')
            .attr('disabled', empty ? '' : undefined)
            .class(buttonClasses.secondarySm)
            .on('click', () => ReviewDecideMessage.RequestedChanges())
            .children('Request changes'),
          h.button
            .attr('type', 'button')
            .attr('data-review-decide-action', 'accept')
            .class(buttonClasses.primarySm)
            .on('click', () => ReviewDecideMessage.Accepted())
            .children('Accept'),
        ),
      )
  },
})

export const ReviewDecide = ReviewDecideNoDeps.pipe(Component.provide([Load.layer], { local: true }))

export default { component: ReviewDecide, events: IslandEvents } satisfies IslandModule
