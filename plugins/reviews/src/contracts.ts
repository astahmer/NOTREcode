import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

const humansOnly = 'Runs only when the person asked; agents and triggers are refused.'

/** Where a gated run lands when its agent stops: `off` completes as before; the others hold it in review. */
export const ReviewMode = Schema.Literals(['off', 'human', 'agent', 'agent-then-human'])
export type ReviewMode = typeof ReviewMode.Type

/**
 * `reviewing`: the reviewer agent has it. `pending`: waiting for a human. `accepted`, `changes-requested` and `rejected`
 * are final for this round; a request for changes opens a new review when the agent stops again.
 */
export const ReviewStatus = Schema.Literals(['reviewing', 'pending', 'accepted', 'changes-requested', 'rejected'])
export type ReviewStatus = typeof ReviewStatus.Type

export const DiffLine = Schema.Struct({
  kind: Schema.Literals(['context', 'add', 'delete']),
  text: Schema.String,
  /** Line number on the old side; null for an added line. */
  oldLine: Schema.NullOr(Schema.Int),
  /** Line number on the new side; null for a deleted line. */
  newLine: Schema.NullOr(Schema.Int),
})
export type DiffLine = typeof DiffLine.Type

export const DiffHunk = Schema.Struct({
  header: Schema.String,
  oldStart: Schema.Int,
  oldLines: Schema.Int,
  newStart: Schema.Int,
  newLines: Schema.Int,
  lines: Schema.Array(DiffLine),
})
export type DiffHunk = typeof DiffHunk.Type

const FileStatus = Schema.Literals(['added', 'modified', 'deleted', 'renamed'])

export const DiffFile = Schema.Struct({
  path: Schema.String,
  /** The path before a rename; null otherwise. */
  oldPath: Schema.NullOr(Schema.String),
  status: FileStatus,
  additions: Schema.Int,
  deletions: Schema.Int,
  binary: Schema.Boolean,
  /** Empty when the source only knows which files changed (`tool-calls`). */
  hunks: Schema.Array(DiffHunk),
})
export type DiffFile = typeof DiffFile.Type

export const ChangeSet = Schema.Struct({
  /** `jj`: the thread workspace against its base; `checkpoint`: the checkpoint recorded at this run's turn; `tool-calls`: the files the run's tool calls wrote (no hunks); `none`. */
  source: Schema.Literals(['jj', 'checkpoint', 'tool-calls', 'none']),
  files: Schema.Array(DiffFile),
  /** The patch was larger than the plugin keeps; the files after the cut are missing. */
  truncated: Schema.Boolean,
})
export type ChangeSet = typeof ChangeSet.Type

export const CommandRun = Schema.Struct({
  command: Schema.String,
  /** Looks like a test runner (vitest, jest, pytest, `cargo test`, `go test`, `… test`). */
  isTest: Schema.Boolean,
  /** Exit code when the call finished in the foreground; null for a background job or a failed call. */
  exitCode: Schema.NullOr(Schema.Int),
})
export type CommandRun = typeof CommandRun.Type

const CommentSide = Schema.Literals(['new', 'old'])

export const ReviewComment = Schema.Struct({
  id: Schema.String,
  file: Schema.String,
  line: Schema.Int,
  side: CommentSide,
  body: Schema.String,
  /** Text the comment cites; a reviewer agent's quotes were checked to be exact substrings of the file. */
  quote: Schema.NullOr(Schema.String),
  author: Schema.String,
  at: Schema.Number,
  /** Posted to the agent with a thread message (`messages.send` carries undelivered comments). */
  delivered: Schema.Boolean,
})
export type ReviewComment = typeof ReviewComment.Type

const AgentVerdict = Schema.Struct({
  decision: Schema.Literals(['accept', 'request-changes', 'reject']),
  summary: Schema.String,
  by: Schema.String,
  at: Schema.Number,
})
type AgentVerdict = typeof AgentVerdict.Type

/** One repository's integration inside a multi-repo workspace. */
const RepoIntegration = Schema.Struct({
  name: Schema.String,
  baseAdvanced: Schema.Boolean,
  upToDate: Schema.Boolean,
  conflicts: Schema.Int,
})

const Integration = Schema.Struct({
  baseAdvanced: Schema.Boolean,
  upToDate: Schema.Boolean,
  conflicts: Schema.Int,
  note: Schema.NullOr(Schema.String),
  /** One entry per member repository; absent for a single-repo workspace, whose three fields above describe it. */
  repos: Schema.optionalKey(Schema.Array(RepoIntegration)),
})

/**
 * The test commands the run started, each counted once and judged by its last run: `passed` is false when one ended
 * red, null when none ran or an exit code is unknown.
 */
const ReviewTests = Schema.Struct({
  count: Schema.Int,
  passed: Schema.NullOr(Schema.Boolean),
})

/**
 * The totals computed when the review opened, kept in its document so `reviews.list` reads them without its hunks;
 * absent on a review stored before they were kept, whose summary reads null.
 */
const ReviewStats = Schema.Struct({
  additions: Schema.Int,
  deletions: Schema.Int,
  tests: ReviewTests,
})

export const Review = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  threadId: Schema.String,
  /** The agent whose work is reviewed. */
  agent: Schema.String,
  /** The project the run acts on when the review opened; null for one stored before this field or with no project. */
  project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  mode: ReviewMode,
  status: ReviewStatus,
  /** 1 for the first review of a run; +1 after each request for changes. */
  round: Schema.Int,
  createdAt: Schema.Number,
  decidedAt: Schema.NullOr(Schema.Number),
  decidedBy: Schema.NullOr(Schema.String),
  /** The reason of a rejection or the text of a request for changes. */
  note: Schema.NullOr(Schema.String),
  /** The agent's last message of the run. */
  summary: Schema.String,
  changes: ChangeSet,
  commands: Schema.Array(CommandRun),
  stats: Schema.optionalKey(ReviewStats),
  comments: Schema.Array(ReviewComment),
  reviewer: Schema.NullOr(Schema.Struct({ agent: Schema.String, threadId: Schema.String, runId: Schema.NullOr(Schema.String) })),
  agentVerdict: Schema.NullOr(AgentVerdict),
  integration: Schema.NullOr(Integration),
  /** The REVIEW.md files the review follows, relative to the workspace: the root one, then the folders above the changes. */
  guidelines: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type Review = typeof Review.Type

export const ReviewSummary = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  threadId: Schema.String,
  agent: Schema.String,
  project: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  mode: ReviewMode,
  status: ReviewStatus,
  round: Schema.Int,
  createdAt: Schema.Number,
  files: Schema.Int,
  additions: Schema.NullOr(Schema.Int).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  deletions: Schema.NullOr(Schema.Int).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  comments: Schema.Int,
  tests: Schema.NullOr(ReviewTests).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  decidedAt: Schema.NullOr(Schema.Number).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  decidedBy: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
})
export type ReviewSummary = typeof ReviewSummary.Type

export class ReviewNotFound extends Schema.TaggedError<ReviewNotFound>()('ReviewNotFound', { reviewId: Schema.String, hint: Schema.String }) {}

export class ReviewClosed extends Schema.TaggedError<ReviewClosed>()('ReviewClosed', {
  reviewId: Schema.String,
  status: ReviewStatus,
  hint: Schema.String,
}) {}

/** A comment anchored to a line the reviewed diff does not hold, or a request that needs text. */
export class ReviewInvalid extends Schema.TaggedError<ReviewInvalid>()('ReviewInvalid', { message: Schema.String, hint: Schema.String }) {}

/** A reviewer agent cited text that is not in the file it names: the verdict is refused, nothing is recorded. */
export class QuoteNotFound extends Schema.TaggedError<QuoteNotFound>()('QuoteNotFound', {
  /** Each refused quote as `file:line: "quote"`. */
  quotes: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

export class ReviewsFailure extends Schema.TaggedError<ReviewsFailure>()('ReviewsFailure', { message: Schema.String, hint: Schema.String }) {}

const ReviewError = Schema.Union([ReviewNotFound, ReviewClosed, ReviewInvalid, ReviewsFailure])
const ReviewId = Schema.String.annotate({ description: 'A review id from reviews.list.' })

export const reviewsList = defineOperation({
  id: 'reviews.list',
  kind: 'query',
  exposure: ['default'],
  description: 'Reviews of agent work, newest first: what waits for a decision (`status: "pending"`), per thread, run or project.',
  input: Schema.Struct({
    status: Schema.optionalKey(ReviewStatus),
    threadId: Schema.optionalKey(Schema.String),
    runId: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Schema.String).annotate({ description: "Only this project's reviews (the project the thread worked in)." }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Array(ReviewSummary),
  error: ReviewsFailure,
})

/** The thread's Review card reads this: one object, so the card's templates and actions name `review.<field>`. */
export const reviewsWaiting = defineOperation({
  id: 'reviews.waiting',
  kind: 'query',
  exposure: ['default'],
  description: "The thread's newest review waiting for a decision, or `review: null` when none waits. Read-only.",
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'The thread whose waiting review to read.' }) }),
  output: Schema.Struct({ review: Schema.NullOr(ReviewSummary) }),
  error: ReviewsFailure,
})

export const reviewsGet = defineOperation({
  id: 'reviews.get',
  kind: 'query',
  exposure: ['default'],
  description: 'One review: the changes (files, hunks), commands and tests the run ran, the agent summary, line comments and the decision.',
  input: Schema.Struct({ reviewId: ReviewId }),
  output: Review,
  error: ReviewError,
})

export const ReviewAcceptOutcome = Schema.Union([
  Schema.TaggedStruct('Accepted', { review: Review }),
  Schema.TaggedStruct('Refused', {
    reviewId: Schema.String,
    /** The error tag, e.g. `ReviewNotFound` or `ReviewClosed`. */
    tag: Schema.String,
    message: Schema.String,
    hint: Schema.String,
  }),
])
export type ReviewAcceptOutcome = typeof ReviewAcceptOutcome.Type

export const reviewsAccept = defineOperation({
  id: 'reviews.accept',
  kind: 'mutation',
  exposure: ['default'],
  approval: true,
  description: `Accepts the reviewed work: each held run completes. Takes one or several review ids and answers one outcome per id in the same order (\`Accepted\` with the review, or \`Refused\` with why it was not accepted). With \`integrate: true\` (or the plugin's \`integrateOnAccept\`) each thread workspace is queued for landing (landing.enqueue). ${humansOnly}`,
  input: Schema.Struct({
    reviewIds: Schema.Array(ReviewId)
      .check(Schema.isMinLength(1), Schema.isMaxLength(500))
      .annotate({ description: 'The reviews to accept, as reviews.list prints their ids.' }),
    integrate: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Also enqueue a landing for the thread (landing.enqueue). Default: the plugin setting.',
    }),
  }),
  output: Schema.Struct({ outcomes: Schema.Array(ReviewAcceptOutcome) }),
  error: ReviewError,
})

export const reviewsRequestChanges = defineOperation({
  id: 'reviews.requestChanges',
  kind: 'mutation',
  exposure: ['default'],
  description: `Sends the work back: \`text\` and every undelivered line comment are posted to the thread as your message and the held turn continues with them. Needs text or at least one comment. ${humansOnly}`,
  input: Schema.Struct({ reviewId: ReviewId, text: Schema.optionalKey(Schema.String) }),
  output: Review,
  error: ReviewError,
})

export const reviewsReject = defineOperation({
  id: 'reviews.reject',
  kind: 'mutation',
  exposure: ['default'],
  description: `Rejects the work: the held turn ends (stop reason \`rejected\`) and nothing is integrated. ${humansOnly}`,
  input: Schema.Struct({ reviewId: ReviewId, reason: Schema.optionalKey(Schema.String) }),
  output: Review,
  error: ReviewError,
})

export const reviewsComment = defineOperation({
  id: 'reviews.comment',
  kind: 'mutation',
  exposure: ['default'],
  description: `Adds a comment anchored to \`file:line\` of the reviewed changes (\`side: "old"\` for a deleted line). It reaches the agent with the next message to the thread (a request for changes, or any message you send). ${humansOnly}`,
  input: Schema.Struct({
    reviewId: ReviewId,
    file: Schema.NonEmptyString,
    line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    side: Schema.optionalKey(CommentSide),
    body: Schema.NonEmptyString,
  }),
  output: ReviewComment,
  error: ReviewError,
})

const ReviewerComment = Schema.Struct({
  file: Schema.NonEmptyString,
  line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  quote: Schema.NonEmptyString.annotate({ description: 'Exact text copied from the file at that line; it is checked against the file.' }),
  body: Schema.NonEmptyString,
})

export const reviewsSubmit = defineOperation({
  id: 'reviews.submit',
  kind: 'mutation',
  description:
    'Reviewer agents only: your verdict on the review you were given. Every comment cites `quote`, exact text from the cited file; a quote that is not in the file refuses the whole verdict (QuoteNotFound) so you can fix it. Runs only when you were asked to review it.',
  input: Schema.Struct({
    reviewId: ReviewId,
    decision: Schema.Literals(['accept', 'request-changes', 'reject']),
    summary: Schema.NonEmptyString,
    comments: Schema.optionalKey(Schema.Array(ReviewerComment).check(Schema.isMaxLength(50))),
  }),
  output: Review,
  error: Schema.Union([ReviewNotFound, ReviewClosed, ReviewInvalid, ReviewsFailure, QuoteNotFound]),
})

export const GateOutcome = Schema.Union([Schema.TaggedStruct('Off', {}), Schema.TaggedStruct('Gated', { reviewId: Schema.String, event: Schema.String })])
export type GateOutcome = typeof GateOutcome.Type

/** The seam a run body calls when its work is done (the agent loop does at a turn's end). */
export const reviewsOpen = defineOperation({
  id: 'reviews.open',
  kind: 'mutation',
  description:
    'Internal: called by a run body when its agent stops. Resolves the review mode for the run (thread, trigger, delegated, agent, project, default) and, unless it is `off`, records a review of what changed and returns the event the body waits on. Runs only when a run body reaches its end.',
  input: Schema.Struct({
    runId: Schema.String,
    threadId: Schema.String,
    agent: Schema.String,
    /** Who started the run: `trigger:<id>` for a trigger, an agent for a delegated child. */
    startedBy: Schema.Struct({ id: Schema.String, kind: Schema.String }),
    project: Schema.NullOr(Schema.String),
    round: Schema.Int,
  }),
  output: GateOutcome,
  error: ReviewsFailure,
})

export const reviewsDecision = defineOperation({
  id: 'reviews.decision',
  kind: 'query',
  description: 'Internal: the stored decision of a review, read by the held run after its event; a forged event finds it still open.',
  input: Schema.Struct({ reviewId: Schema.String }),
  output: Schema.Struct({ status: ReviewStatus }),
  error: Schema.Union([ReviewNotFound, ReviewsFailure]),
})

export const reviewsChanges = defineOperation({
  id: 'reviews.changes',
  kind: 'query',
  description:
    "What a run changed in its thread: the JJ workspace changes against its base when the thread has one (workspaces.diff), else the changes since the checkpoint recorded at this run's turn (checkpoints.diff), else the files its tool calls wrote. Replace the impl to review another VCS.",
  input: Schema.Struct({ threadId: Schema.String, runId: Schema.String }),
  output: ChangeSet,
  error: ReviewsFailure,
})

/**
 * The seam that decides a run's gate. The default impl applies the configured rules (`resolveMode`); a plugin that owns a
 * kind of work (the backlog's item runs) adds a `finalize` that raises the mode for its threads, without forking reviews.
 */
export const reviewsMode = defineOperation({
  id: 'reviews.mode',
  kind: 'query',
  description:
    'The review mode a run that just stopped gets: the thread setting, then trigger, delegation, agent, project and default rules, then any plugin finalize. Read-only.',
  input: reviewsOpen.input,
  output: Schema.Struct({ mode: ReviewMode }),
  error: ReviewsFailure,
})

export const reviewOperations = [
  reviewsList,
  reviewsWaiting,
  reviewsGet,
  reviewsAccept,
  reviewsRequestChanges,
  reviewsReject,
  reviewsComment,
  reviewsSubmit,
  reviewsOpen,
  reviewsDecision,
  reviewsChanges,
  reviewsMode,
]

/** Extension part a gate posts to the thread, so a timeline draws the review card. */
export const reviewPartKind = 'review.card'
/** Extension part `messages.send` gains when line comments ride a message to the agent. */
export const reviewCommentsPartKind = 'review.comments'

// ── Approval envelopes ────────────────────────────────────────────────────────────────────────────────────

export const EnvelopeScope = Schema.Struct({
  /** Operation ids or `prefix.*`; `!pattern` excludes. A call outside every pattern still asks. */
  operations: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  /** Globs (`src/**`, `*.md`) every path-like input field (`path`, `cwd`, a patch's file headers) must match. Omitted: any path. */
  paths: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Globs a shell command (`shell.run`, `processes.start`) must match (`pnpm test*`). Omitted: any command the operations allow. */
  commands: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Calls the envelope admits before it is used up. */
  maxCalls: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))),
  /** A budget the run is meant to stay inside (a `budgets` entry), recorded with the envelope for the record. */
  budget: Schema.optionalKey(Schema.String),
})
export type EnvelopeScope = typeof EnvelopeScope.Type

const EnvelopeUse = Schema.Struct({ operationId: Schema.String, runId: Schema.String, at: Schema.Number })

export const Envelope = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  /** Only this run; null for every run on the thread until it expires. */
  runId: Schema.NullOr(Schema.String),
  scope: EnvelopeScope,
  approvedBy: Schema.String,
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  revokedAt: Schema.NullOr(Schema.Number),
  uses: Schema.Array(EnvelopeUse),
})
export type Envelope = typeof Envelope.Type

export class EnvelopeNotFound extends Schema.TaggedError<EnvelopeNotFound>()('EnvelopeNotFound', { envelopeId: Schema.String, hint: Schema.String }) {}

export class EnvelopeInvalid extends Schema.TaggedError<EnvelopeInvalid>()('EnvelopeInvalid', { message: Schema.String, hint: Schema.String }) {}

export class EnvelopesFailure extends Schema.TaggedError<EnvelopesFailure>()('EnvelopesFailure', { message: Schema.String, hint: Schema.String }) {}

const EnvelopeError = Schema.Union([EnvelopeNotFound, EnvelopeInvalid, EnvelopesFailure])

export const envelopesCreate = defineOperation({
  id: 'envelopes.create',
  kind: 'mutation',
  exposure: ['default'],
  description: `Approves a scope once for a thread's runs (or one run): calls inside it that would ask for approval are admitted and recorded with the envelope id; calls outside it still ask. Expires after \`maxDuration\` (default 1 hour, at most 24 hours). ${humansOnly}`,
  input: Schema.Struct({
    threadId: Schema.String,
    runId: Schema.optionalKey(Schema.String),
    scope: EnvelopeScope,
    maxDuration: Schema.optionalKey(Schema.String).annotate({ description: 'How long it stays valid: `30 minutes`, `2 hours`. Default `1 hour`.' }),
  }),
  output: Envelope,
  error: EnvelopeError,
})

export const envelopesGet = defineOperation({
  id: 'envelopes.get',
  kind: 'query',
  exposure: ['default'],
  description: 'One approval envelope: its scope, who approved it, when it expires and every call it admitted.',
  input: Schema.Struct({ envelopeId: Schema.String }),
  output: Envelope,
  error: EnvelopeError,
})

export const envelopesList = defineOperation({
  id: 'envelopes.list',
  kind: 'query',
  exposure: ['default'],
  description: 'Approval envelopes, newest first; `active: true` keeps the unexpired, unrevoked ones.',
  input: Schema.Struct({ threadId: Schema.optionalKey(Schema.String), active: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Array(Envelope),
  error: EnvelopesFailure,
})

export const envelopesRevoke = defineOperation({
  id: 'envelopes.revoke',
  kind: 'mutation',
  exposure: ['default'],
  description: `Ends an approval envelope now: later calls ask again. ${humansOnly}`,
  input: Schema.Struct({ envelopeId: Schema.String }),
  output: Envelope,
  error: EnvelopeError,
})

export const EnvelopeAdmission = Schema.Union([
  Schema.TaggedStruct('Outside', { reason: Schema.String }),
  Schema.TaggedStruct('Admitted', {
    envelopeId: Schema.String,
    /** The call's encoded output, or its encoded error with `isError`; `Asked` when a guard still asks (a different call). */
    outcome: Schema.Union([
      Schema.TaggedStruct('Done', { output: Schema.Json, isError: Schema.Boolean }),
      Schema.TaggedStruct('Asked', { reason: Schema.String }),
    ]),
  }),
])
export type EnvelopeAdmission = typeof EnvelopeAdmission.Type

export const envelopesInvoke = defineOperation({
  id: 'envelopes.invoke',
  kind: 'mutation',
  description:
    "Internal: runs a call that asked for approval as the calling participant, admitted by the active envelope of the caller's thread and run when the call is inside its scope. The grant is minted by the kernel's approval issuer, which only this plugin holds. Runs only when a call asked for approval.",
  input: Schema.Struct({ operationId: Schema.String, input: Schema.Json }),
  output: EnvelopeAdmission,
  error: EnvelopesFailure,
})

export const envelopeOperations = [envelopesCreate, envelopesGet, envelopesList, envelopesRevoke, envelopesInvoke]
