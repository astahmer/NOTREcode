import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { messagesWatch } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema, Stream } from 'effect'
import {
  type DiffFile,
  type DiffLine,
  Review,
  type ReviewComment,
  reviewPartKind,
  reviewsAccept,
  reviewsComment,
  reviewsGet,
  reviewsList,
  reviewsReject,
  reviewsRequestChanges,
} from '../contracts.ts'

/**
 * The review card in a thread's body (`thread.body`, where the run's card ends): the thread's newest review — its diff,
 * the commands the agent ran, its summary — with line comments and the decision. The card owns its review, its drafts
 * and its decision state, so two thread tabs on two threads keep their own; the page's `page.reviews.*` commands decide
 * through the same operations.
 */

const Side = Schema.Literals(['new', 'old'])
const Decision = Schema.Literals(['accept', 'changes', 'reject'])
type Decision = typeof Decision.Type
const Draft = Schema.Struct({ file: Schema.String, line: Schema.Int, side: Side, text: Schema.String })
type Draft = typeof Draft.Type

export const ReviewCardMessage = UiSchema.TaggedEnum({
  Loaded: { threadId: Schema.String, review: Schema.NullOr(Review) },
  Refreshed: {},
  OpenedLine: { file: Schema.String, line: Schema.Int, side: Side },
  TypedComment: { text: Schema.String },
  CancelledComment: {},
  SubmittedComment: {},
  Commented: { review: Review },
  TypedChanges: { text: Schema.String },
  Decided: { decision: Decision },
  Answered: { review: Review },
  Failed: { message: Schema.String, tag: Schema.String },
})
type ReviewCardMessage = typeof ReviewCardMessage.Type

const ReviewCardModel = Schema.Struct({
  threadId: Schema.String,
  /** The thread's newest review; null until one exists. */
  review: Schema.NullOr(Review),
  /** The line comment being written. */
  draft: Schema.NullOr(Draft),
  /** What to change, sent with a request for changes or as the reason of a rejection. */
  changes: Schema.String,
  /** A decision or comment is on its way: the actions wait for it. */
  busy: Schema.Boolean,
  /** What a failed call said, in the page's words. */
  error: Schema.String,
  /** The wire tag behind `error`, drawn as `data-error-tag`; empty when nothing failed. */
  errorTag: Schema.String,
})
type ReviewCardModel = typeof ReviewCardModel.Type

const failed = (error: unknown) => {
  const said = explainError(error)
  return Effect.succeed(ReviewCardMessage.Failed({ message: said.text, tag: said.tag }))
}

export class LoadReview extends Command.Service<LoadReview>()('review-card/LoadReview', { args: {}, success: ReviewCardMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(ReviewCardMessage.Loaded({ threadId, review: null }))
          : Effect.flatMap(client.invoke(reviewsList, { threadId, limit: 1 }), ([newest]) =>
              newest === undefined ? Effect.succeed(null) : client.invoke(reviewsGet, { reviewId: newest.id }),
            ).pipe(
              Effect.map(review => ReviewCardMessage.Loaded({ threadId, review })),
              Effect.catch(failed),
            )
    }),
  )
}

export class AddReviewComment extends Command.Service<AddReviewComment>()('review-card/AddReviewComment', {
  args: { reviewId: Schema.String, draft: Draft },
  success: ReviewCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ reviewId, draft }) =>
        Effect.andThen(
          client.invoke(reviewsComment, { reviewId, file: draft.file, line: draft.line, side: draft.side, body: draft.text }),
          client.invoke(reviewsGet, { reviewId }),
        ).pipe(
          Effect.map(review => ReviewCardMessage.Commented({ review })),
          Effect.catch(failed),
        )
    }),
  )
}

export class DecideReview extends Command.Service<DecideReview>()('review-card/DecideReview', {
  args: { reviewId: Schema.String, decision: Decision, text: Schema.String },
  success: ReviewCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ reviewId, decision, text }) => {
        const said = text.trim()
        const decided =
          decision === 'accept'
            ? client.invoke(reviewsAccept, { reviewId })
            : decision === 'reject'
              ? client.invoke(reviewsReject, said === '' ? { reviewId } : { reviewId, reason: said })
              : client.invoke(reviewsRequestChanges, said === '' ? { reviewId } : { reviewId, text: said })
        return decided.pipe(
          Effect.map(review => ReviewCardMessage.Answered({ review })),
          Effect.catch(failed),
        )
      }
    }),
  )
}

const isOpen = (review: Review | null) => review !== null && (review.status === 'pending' || review.status === 'reviewing')

/** Every undelivered line comment goes with a request for changes: one is reason enough to send. */
const mayRequestChanges = (model: ReviewCardModel) =>
  model.review !== null && (model.changes.trim() !== '' || model.review.comments.some(comment => !comment.delivered))

/** A message carrying a review card part (in the snapshot or as it arrives) means the thread's newest review moved. */
const watchCards = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(messagesWatch, { thread: threadId, tail: 1 })))).pipe(
    Stream.filter(event =>
      (event._tag === 'Snapshot' ? event.messages : [event.message]).some(message =>
        message.parts.some(part => part._tag === 'Extension' && part.kind === reviewPartKind),
      ),
    ),
    Stream.map(() => ReviewCardMessage.Refreshed()),
    Stream.catchCause(() => Stream.empty),
  )

const styles = {
  card: css.class({
    display: 'grid',
    gap: 1.5,
    marginTop: 1.5,
    paddingBlock: 1.75,
    paddingInline: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    minWidth: 0,
    $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-accent)' },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, flexWrap: 'wrap' }),
  title: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium' }),
  status: css.class({ fontSize: 'xs', color: 'fg-muted', fontFamily: 'mono' }),
  stats: css.class({ marginLeft: 'auto', fontSize: 'sm', color: 'fg-muted' }),
  summary: css.class({ margin: 0, overflowWrap: 'anywhere' }),
  commands: css.class({ display: 'grid', gap: 0.5, margin: 0, paddingLeft: 0, listStyle: 'none', fontSize: 'sm' }),
  command: css.class({ display: 'flex', gap: 1, alignItems: 'baseline', minWidth: 0 }),
  commandText: css.class({ fontFamily: 'mono', overflowWrap: 'anywhere' }),
  badge: css.class({ fontSize: 'xs', color: 'fg-muted', whiteSpace: 'nowrap' }),
  file: css.class({ borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'md', overflow: 'hidden', minWidth: 0 }),
  fileHead: css.class({
    display: 'flex',
    gap: 1,
    alignItems: 'baseline',
    paddingBlock: 0.75,
    paddingInline: 1.25,
    backgroundColor: 'bg-muted',
    fontSize: 'sm',
    minWidth: 0,
  }),
  path: css.class({ fontFamily: 'mono', overflowWrap: 'anywhere' }),
  lines: css.class({ overflowX: 'auto', fontFamily: 'mono', fontSize: 'sm' }),
  hunk: css.class({ paddingBlock: 0.25, paddingInline: 1.25, color: 'fg-muted', backgroundColor: 'bg-code', whiteSpace: 'pre' }),
  line: css.class({ display: 'grid', gridTemplateColumns: 'auto auto 1fr', alignItems: 'center', columnGap: 0.5, minWidth: 'max-content' }),
  added: css.class({ backgroundColor: 'success-subtle' }),
  deleted: css.class({ backgroundColor: 'bg-muted', color: 'danger-ink' }),
  number: css.class({ minWidth: '3.5em', justifyContent: 'flex-end', color: 'fg-subtle', fontFamily: 'mono' }),
  marker: css.class({ width: '1.25em', textAlign: 'center', color: 'fg-muted' }),
  text: css.class({ whiteSpace: 'pre', paddingRight: 1.25 }),
  comments: css.class({ display: 'grid', gap: 0.5, paddingBlock: 0.75, paddingInline: 1.25, backgroundColor: 'bg', fontFamily: 'sans', whiteSpace: 'normal' }),
  comment: css.class({ margin: 0, fontSize: 'sm', overflowWrap: 'anywhere' }),
  author: css.class({ color: 'fg-muted' }),
  field: css.class({
    width: '100%',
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
  row: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 1, flexWrap: 'wrap' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
}

const marker = (line: DiffLine) => (line.kind === 'add' ? '+' : line.kind === 'delete' ? '−' : ' ')

const statusWords = {
  pending: 'waiting for you',
  reviewing: 'reviewer agent at work',
  accepted: 'accepted',
  'changes-requested': 'changes requested',
  rejected: 'rejected',
} satisfies Record<Review['status'], string>

const Def = Html.component({ name: 'ReviewCard', model: ReviewCardModel, message: ReviewCardMessage, events: IslandEvents })

export const ReviewCardNoDeps = Def.make({
  init: $ => $.set({ threadId: '', review: null, draft: null, changes: '', busy: false, error: '', errorTag: '' }).run(LoadReview.make()),
  subscriptions: ({ model }) => [model.threadId === '' ? false : Subscription.make('cards', model.threadId, watchCards)],
  update: {
    Loaded: ($, { threadId, review }) =>
      $.evolve({ threadId, review, error: '', errorTag: '', draft: review?.id === $.model.review?.id ? $.model.draft : null }),
    Refreshed: $ => $.run(LoadReview.make()),
    OpenedLine: ($, { file, line, side }) => (isOpen($.model.review) ? $.evolve({ draft: { file, line, side, text: '' } }) : $),
    TypedComment: ($, { text }) => ($.model.draft === null ? $ : $.evolve({ draft: { ...$.model.draft, text } })),
    CancelledComment: $ => $.evolve({ draft: null }),
    SubmittedComment: $ => {
      const review = $.model.review
      const draft = $.model.draft
      if (review === null || draft === null || draft.text.trim() === '' || $.model.busy) return $
      return $.evolve({ busy: true }).run(AddReviewComment.make({ reviewId: review.id, draft }))
    },
    Commented: ($, { review }) => $.evolve({ review, draft: null, busy: false, error: '', errorTag: '' }),
    TypedChanges: ($, { text }) => $.evolve({ changes: text }),
    Decided: ($, { decision }) => {
      const review = $.model.review
      if (review === null || $.model.busy || (decision === 'changes' && !mayRequestChanges($.model))) return $
      return $.evolve({ busy: true }).run(DecideReview.make({ reviewId: review.id, decision, text: $.model.changes }))
    },
    Answered: ($, { review }) => $.evolve({ review, busy: false, changes: '', draft: null, error: '', errorTag: '' }),
    Failed: ($, { message, tag }) => $.evolve({ busy: false, error: message, errorTag: tag }),
  },
  view: (h, model) => {
    const review = model.review
    if (review === null) return h.div.attr('data-review-card', 'none').attr('hidden', '')
    const open = isOpen(review)
    const additions = review.changes.files.reduce((sum, file) => sum + file.additions, 0)
    const deletions = review.changes.files.reduce((sum, file) => sum + file.deletions, 0)

    const button = (options: {
      readonly label: string
      readonly style: string
      readonly part: string
      readonly busy?: boolean
      readonly disabled?: boolean
      readonly message: ReviewCardMessage
    }) =>
      h.button
        .attr('type', 'button')
        .attr('data-review-action', options.part)
        .attr('aria-busy', options.busy === true ? 'true' : undefined)
        .disabled(options.busy === true || options.disabled === true)
        .class(options.style)
        .on('click', options.message)
        .children(options.label)

    const commentsAt = (file: DiffFile, line: number, side: 'new' | 'old') =>
      review.comments.filter(comment => comment.file === file.path && comment.line === line && comment.side === side)

    const commentView = (comment: ReviewComment) =>
      h.p
        .key(comment.id)
        .class(styles.comment)
        .attr('data-comment', comment.id)
        .children(
          h.span.class(styles.author).children(`${comment.author}: `),
          comment.body,
          ...(comment.delivered ? [h.span.class(styles.author).children(' · sent')] : []),
        )

    const draftView = (draft: Draft) =>
      h.div.class(styles.comments).children(
        h.textarea
          .attr('data-review-part', 'comment-draft')
          .class(styles.field)
          .attr('aria-label', `Comment on ${draft.file}:${draft.line}`)
          .attr('placeholder', `Comment on ${draft.file}:${draft.line}`)
          .value(draft.text)
          .on('input', ({ value }) => ReviewCardMessage.TypedComment({ text: value })),
        h.div.class(classes(styles.row, phoneTargets)).children(
          button({ label: 'Cancel', style: buttonClasses.secondarySm, part: 'comment-cancel', message: ReviewCardMessage.CancelledComment() }),
          button({
            label: 'Add comment',
            style: buttonClasses.primarySm,
            part: 'comment-add',
            busy: model.busy,
            disabled: draft.text.trim() === '',
            message: ReviewCardMessage.SubmittedComment(),
          }),
        ),
      )

    const lineView = (file: DiffFile, line: DiffLine, index: number) => {
      const side = line.kind === 'delete' ? 'old' : 'new'
      const number = side === 'old' ? line.oldLine : line.newLine
      const below = number === null ? [] : commentsAt(file, number, side)
      const draft = model.draft
      const drafting = draft !== null && draft.file === file.path && draft.line === number && draft.side === side
      const numberCell =
        number === null
          ? h.span.class(styles.number)
          : h.button
              .attr('type', 'button')
              .class(classes(buttonClasses.ghostXs, styles.number))
              .attr('aria-label', `Comment on ${file.path}:${number}${side === 'old' ? ' (old)' : ''}`)
              .disabled(!open)
              .on('click', ReviewCardMessage.OpenedLine({ file: file.path, line: number, side }))
              .children(String(number))
      return [
        h.div
          .key(`${file.path}:${index}`)
          .class(classes(styles.line, line.kind === 'add' && styles.added, line.kind === 'delete' && styles.deleted))
          .attr('data-line', `${file.path}:${number ?? ''}`)
          .attr('data-kind', line.kind)
          .children(numberCell, h.span.class(styles.marker).attr('aria-hidden', 'true').children(marker(line)), h.span.class(styles.text).children(line.text)),
        ...(below.length === 0
          ? []
          : [
              h.div
                .key(`${file.path}:${index}:comments`)
                .class(styles.comments)
                .children(...below.map(commentView)),
            ]),
        ...(drafting && draft !== null ? [draftView(draft)] : []),
      ]
    }

    const fileView = (file: DiffFile) =>
      h.div
        .key(file.path)
        .class(styles.file)
        .attr('data-file', file.path)
        .children(
          h.div
            .class(styles.fileHead)
            .children(
              h.span.class(styles.path).children(file.oldPath === null ? file.path : `${file.oldPath} → ${file.path}`),
              h.span.class(styles.badge).children(file.status),
              h.span.class(styles.stats).children(`+${file.additions} −${file.deletions}`),
            ),
          h.div
            .class(styles.lines)
            .children(
              ...file.hunks.flatMap((hunk, at) => [
                h.div.class(styles.hunk).children(hunk.header),
                ...hunk.lines.flatMap((line, index) => lineView(file, line, at * 100_000 + index)),
              ]),
            ),
        )

    return h.section
      .attr('data-review-card', review.id)
      .attr('data-status', review.status)
      .attr('data-error-tag', model.errorTag)
      .attr('aria-label', `Review · ${review.agent}`)
      .class(styles.card)
      .children(
        h.div
          .class(styles.head)
          .children(
            h.h2.attr('data-review-part', 'title').class(styles.title).children(`Review · ${review.agent}`),
            h.span.attr('data-review-part', 'status').class(styles.status).children(statusWords[review.status]),
            h.span.class(styles.stats).children(`${review.changes.files.length} files · +${additions} −${deletions}`),
          ),
        ...(review.summary === '' ? [] : [h.p.attr('data-review-part', 'summary').class(styles.summary).children(review.summary)]),
        ...(review.commands.length === 0
          ? []
          : [
              h.ul
                .class(styles.commands)
                .attr('aria-label', 'Commands the agent ran')
                .children(
                  ...review.commands.map((command, index) =>
                    h.li
                      .key(String(index))
                      .class(styles.command)
                      .children(
                        h.span.class(styles.badge).children(command.isTest ? 'test' : 'cmd', command.exitCode === null ? '' : ` · exit ${command.exitCode}`),
                        h.code.class(styles.commandText).children(command.command),
                      ),
                  ),
                ),
            ]),
        h.div
          .attr('data-review-part', 'diff')
          .class(styles.commands)
          .children(...review.changes.files.map(fileView)),
        ...(review.agentVerdict === null
          ? []
          : [h.p.class(styles.note).children(`${review.agentVerdict.by}: ${review.agentVerdict.decision} — ${review.agentVerdict.summary}`)]),
        ...(open
          ? [
              h.textarea
                .attr('data-review-part', 'changes')
                .class(styles.field)
                .attr('aria-label', 'Changes to request, or why you reject it')
                .attr('placeholder', 'Changes to request')
                .value(model.changes)
                .on('input', ({ value }) => ReviewCardMessage.TypedChanges({ text: value })),
              h.div.class(classes(styles.row, phoneTargets)).children(
                button({
                  label: 'Reject',
                  style: buttonClasses.secondarySm,
                  part: 'reject',
                  busy: model.busy,
                  message: ReviewCardMessage.Decided({ decision: 'reject' }),
                }),
                button({
                  label: 'Request changes',
                  style: buttonClasses.secondarySm,
                  part: 'changes',
                  busy: model.busy,
                  disabled: !mayRequestChanges(model),
                  message: ReviewCardMessage.Decided({ decision: 'changes' }),
                }),
                button({
                  label: 'Accept',
                  style: buttonClasses.primarySm,
                  part: 'accept',
                  busy: model.busy,
                  message: ReviewCardMessage.Decided({ decision: 'accept' }),
                }),
              ),
            ]
          : review.decidedBy === null
            ? []
            : [
                h.p
                  .attr('data-review-part', 'decided')
                  .class(styles.note)
                  .children(`${statusWords[review.status]} by ${review.decidedBy}${review.note === null ? '' : `: ${review.note}`}`),
              ]),
        ...(model.error === '' ? [] : [h.p.attr('data-review-part', 'error').class(inlineError).attr('role', 'alert').children(model.error)]),
      )
  },
})

export const ReviewCard = ReviewCardNoDeps.pipe(Component.provide([LoadReview.layer, AddReviewComment.layer, DecideReview.layer], { local: true }))

export default { component: ReviewCard, events: IslandEvents } satisfies IslandModule
