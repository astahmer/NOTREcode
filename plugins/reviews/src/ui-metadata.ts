import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The pending-reviews panel (`plans/work/plugin-ui.md` §4, row G `reviews`). Its own kind, next to the per-thread
 * `review` app island: this one lists every review waiting for a decision and opens that thread's `review` panel.
 * A single instance, because it lists the whole installation rather than one thread.
 */
export const pendingReviewsPanel = {
  _tag: 'PanelKind',
  plugin: 'reviews',
  id: 'reviews',
  title: 'Reviews',
  category: 'code',
  description: 'Runs held for a person to accept or send back.',
  icon: 'branch',
  multiple: false,
  // The reviews waiting for a decision (99+ past a hundred). A review asked for or settled is an inbox notice, so the
  // inbox's stream is when the count changes.
  badge: { operation: 'reviews.list', input: { status: 'pending', limit: 100 }, watch: 'inbox.watch' },
  source: { _tag: 'Island', module: '@notrecode/reviews/ui/pending' },
} satisfies UiContribution

/**
 * DSH's diff stat in the thread's top bar (owner round 5): "+386 −347", opening the Review panel on the thread's change
 * set. In `thread.header.actions`, before the workspace chip it describes.
 */
export const diffStatChip = {
  _tag: 'SlotItem',
  plugin: 'reviews',
  slot: 'thread.header.actions',
  id: 'reviews.diff-stat',
  // Owner round 44's bar: presence, the model, the diff, Land, then Share last before the ⋯.
  before: ['workspace.chip', 'invites.share'],
  title: 'Changes',
  // Owner round 38: the bar's first claim, on a phone too; it draws nothing until the thread changed something.
  placement: 'bar',
  source: { _tag: 'Island', module: '@notrecode/reviews/ui/diff-stat' },
} satisfies UiContribution

/**
 * The thread's review waiting for a decision, as a context card that needs the person: the web column draws it, and the
 * TUI draws it as its thread card with the decisions on ctrl+1..3.
 */
export const reviewCard = {
  _tag: 'ContextCard',
  plugin: 'reviews',
  id: 'review',
  title: 'Review',
  icon: 'branch',
  rank: 300,
  query: { operation: 'reviews.waiting', input: { threadId: '{threadId}' }, watch: 'inbox.watch' },
  has: { field: 'review' },
  needs: { field: 'review', reason: ['{review.agent} · round {review.round} · {review.files} files · {review.comments} comments'] },
  summary: ['{review.files} files · {review.comments} comments'],
  actions: [
    { id: 'accept', title: 'Accept', command: 'page.reviews.accept', input: { reviewId: '{review.id}' }, primary: true, places: false },
    { id: 'changes', title: 'Request changes', command: 'page.reviews.requestchanges', input: { reviewId: '{review.id}' }, places: false },
    { id: 'reject', title: 'Reject', command: 'page.reviews.reject', input: { reviewId: '{review.id}' }, places: false },
  ],
} satisfies UiContribution

/** Review: one change set per thread, read from the panel’s `threadId`, so two threads’ panels stay apart. */
export const reviewPanel = {
  _tag: 'PanelKind',
  plugin: 'reviews',
  id: 'review',
  workSurface: true,
  title: 'Review',
  category: 'code',
  icon: 'branch',
  multiple: true,
  params: ['threadId', 'revision'],
  threadLauncher: true,
  description: 'What this thread changed, file by file, with comments.',
  source: { _tag: 'Island', module: '@notrecode/reviews/ui/review' },
} satisfies UiContribution

/** The review card in the thread's body, where the shell's own card stood: after the run's card, before the holds. */
export const reviewCardItem = {
  _tag: 'SlotItem',
  plugin: 'reviews',
  slot: 'thread.body',
  id: 'reviews.card',
  title: 'Review',
  rank: 500,
  source: { _tag: 'Island', module: '@notrecode/reviews/ui/review-card' },
} satisfies UiContribution

const ReviewIdInput = Schema.Struct({ reviewId: Schema.NonEmptyString })

/** The focused thread's reviews waiting for a decision, one palette row each (`reviews.list` with the thread). */
const pendingRows = (input: { readonly keywords: string; readonly label: string }) => ({
  operation: 'reviews.list',
  input: { threadId: '{threadId}', status: 'pending' },
  keywords: input.keywords,
  label: [input.label] as const,
  runWith: { reviewId: '{id}' },
})

/**
 * The review card's three decisions as page commands: the palette lists them for the focused thread's pending review,
 * and WebMCP, replay and tests run the same operation the card's buttons call. A person decides; an agent never does.
 */
export const reviewPageCommands = [
  {
    _tag: 'PageCommand',
    plugin: 'reviews',
    id: 'page.reviews.accept',
    title: 'Accept the review',
    description:
      "Accepts the review `reviewId` (`reviews.list` lists the focused thread's), as the review card's Accept button does: its changes land. Run only when the user asked.",
    input: PageCommands.input(ReviewIdInput),
    authority: 'human',
    needsThread: true,
    run: { _tag: 'Operation', operation: 'reviews.accept', input: { reviewId: '{input.reviewId}' } },
    rows: pendingRows({ keywords: 'accept review approve merge land', label: 'Accept review by {agent}' }),
  },
  {
    _tag: 'PageCommand',
    plugin: 'reviews',
    id: 'page.reviews.requestchanges',
    title: 'Request changes on the review',
    description:
      "Sends the review `reviewId` back with `text` and its undelivered line comments, as the review card's Request changes button does. Needs text or a comment. Run only when the user asked.",
    input: PageCommands.input(Schema.Struct({ ...ReviewIdInput.fields, text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8000))) })),
    authority: 'human',
    needsThread: true,
    run: { _tag: 'Operation', operation: 'reviews.requestChanges', input: { reviewId: '{input.reviewId}', text: '{input.text}' } },
    rows: pendingRows({ keywords: 'request changes review revise fix', label: 'Request changes from {agent}' }),
  },
  {
    _tag: 'PageCommand',
    plugin: 'reviews',
    id: 'page.reviews.reject',
    title: 'Reject the review',
    description:
      "Rejects the review `reviewId`, as the review card's Reject button does: its changes do not land, with `reason` if given. Run only when the user asked.",
    input: PageCommands.input(Schema.Struct({ ...ReviewIdInput.fields, reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))) })),
    authority: 'human',
    destructive: true,
    needsThread: true,
    run: { _tag: 'Operation', operation: 'reviews.reject', input: { reviewId: '{input.reviewId}', reason: '{input.reason}' } },
    rows: pendingRows({ keywords: 'reject review deny decline discard', label: 'Reject review by {agent}' }),
  },
] satisfies ReadonlyArray<UiContribution>
