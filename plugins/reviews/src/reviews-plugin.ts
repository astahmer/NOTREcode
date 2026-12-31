import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { contribute } from '@notrecode/kernel/contribution'
import { Participants, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { configResolve, type ResolvedSetting, resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { runsCancel, runsSignal, runsWatch } from '@notrecode/runs/contracts'
import { type MessagePart, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { threadsFactsNotify } from '@notrecode/threads/facts'
import { Clock, Effect, FileSystem, Match, Option, Path, Schema, Stream } from 'effect'
import { RunChanges } from './changes.ts'
import { catalogEntries as catalogRows } from './exposures.ts'
import { ReviewGuidelines } from './guidelines.ts'
import { Humans } from './guards.ts'
import {
  type GateOutcome,
  QuoteNotFound,
  type Review,
  type ReviewAcceptOutcome,
  ReviewClosed,
  type ReviewComment,
  reviewCommentsPartKind,
  ReviewInvalid,
  ReviewMode,
  ReviewNotFound,
  reviewOperations,
  reviewPartKind,
  reviewsAccept,
  reviewsChanges,
  reviewsComment,
  reviewsDecision,
  ReviewsFailure,
  reviewsGet,
  reviewsList,
  reviewsMode,
  reviewsOpen,
  reviewsReject,
  reviewsRequestChanges,
  type ReviewStatus,
  reviewsSubmit,
  type ReviewSummary,
  reviewsWaiting,
} from './contracts.ts'
import { reviewsMarkViewed, reviewsThreadDiff, threadDiffOperations, type ThreadDiff } from './thread-diff.ts'
import { reviewExposures } from './exposures.ts'
import { ReviewNotices } from './notification.ts'
import { anchorExists } from './diff.ts'
import { resolveMode, type ReviewsSettings } from './settings.ts'
import { makeReviewStore, type ReviewListFilter } from './store.ts'
import { reviewWaitContributions } from './thread-facts.ts'
import { diffStatChip, reviewCard, reviewCardItem, reviewDecideItem, reviewPageCommands, reviewPanel } from './ui-metadata.ts'
import { testsOf } from './test-verdict.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** `ReviewListFilter` with writable fields, so a narrowing is added only when the caller asked for it. */
type ReviewFilterFields = { -readonly [Key in keyof ReviewListFilter]: ReviewListFilter[Key] }

/** The folder the reviewed thread works in, read as whoever the review is made for: they read its messages and changes too. */
const rootOf = Effect.fn('review root')(function* (thread: string) {
  const kernel = yield* Kernel
  const invocation = yield* CurrentInvocation

  return yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation({ ...invocation, scope: { ...invocation.scope, thread } }))
})

const openStatuses: ReadonlyArray<ReviewStatus> = ['reviewing', 'pending']
const reviewEvent = (reviewId: string) => `review:${reviewId}`

const decodeMode = Schema.decodeUnknownOption(ReviewMode)

/** The review rules as the current configuration holds them, so a run pinned to an older plugin generation still applies today's settings. */
const liveRules = Effect.fn('live review rules')(function* (options: ReviewsSettings) {
  const modes = Schema.Record(Schema.String, ReviewMode)
  const [mode, agents, projects, triggers, delegated] = yield* Effect.all(
    [
      resolveSetting({ key: 'reviews.mode', schema: ReviewMode }),
      resolveSetting({ key: 'reviews.agents', schema: modes }),
      resolveSetting({ key: 'reviews.projects', schema: modes }),
      resolveSetting({ key: 'reviews.triggers', schema: modes }),
      resolveSetting({ key: 'reviews.delegated', schema: ReviewMode }),
    ],
    { concurrency: 'unbounded' },
  )

  return {
    ...options,
    ...(Option.isSome(mode) ? { mode: mode.value } : {}),
    ...(Option.isSome(agents) ? { agents: agents.value } : {}),
    ...(Option.isSome(projects) ? { projects: projects.value } : {}),
    ...(Option.isSome(triggers) ? { triggers: triggers.value } : {}),
    ...(Option.isSome(delegated) ? { delegated: delegated.value } : {}),
  }
})

const summarize = (review: Review): ReviewSummary => ({
  id: review.id,
  runId: review.runId,
  threadId: review.threadId,
  agent: review.agent,
  project: review.project ?? null,
  mode: review.mode,
  status: review.status,
  round: review.round,
  createdAt: review.createdAt,
  files: review.changes.files.length,
  additions: review.stats?.additions ?? null,
  deletions: review.stats?.deletions ?? null,
  comments: review.comments.length,
  tests: review.stats?.tests ?? null,
  decidedAt: review.decidedAt,
  decidedBy: review.decidedBy,
})

/** A change set's content, ignoring the line numbers a rebased base shifts: equal keys mean the work changed nothing. */
const changeContent = (changes: Review['changes']): string =>
  JSON.stringify(
    changes.files.map(file => ({
      path: file.path,
      oldPath: file.oldPath,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      binary: file.binary,
      hunks: file.hunks.map(hunk => hunk.lines.map(line => [line.kind, line.text])),
    })),
  )

/** The text an agent reads for line comments: one bullet per comment, with the quoted line when there is one. */
const formatComments = (reviewId: string, comments: ReadonlyArray<ReviewComment>) =>
  [
    `Review comments (review ${reviewId}):`,
    ...comments.map(
      comment =>
        `- ${comment.file}:${comment.line}${comment.side === 'old' ? ' (old)' : ''}: ${comment.body}${comment.quote === null ? '' : `\n  > ${comment.quote}`}`,
    ),
  ].join('\n')

const commentsPart = (deliveries: ReadonlyArray<{ readonly reviewId: string; readonly ids: ReadonlyArray<string> }>): MessagePart => ({
  _tag: 'Extension',
  kind: reviewCommentsPartKind,
  data: { deliveries: deliveries.map(delivery => ({ reviewId: delivery.reviewId, ids: [...delivery.ids] })) },
})

const Deliveries = Schema.Struct({ deliveries: Schema.Array(Schema.Struct({ reviewId: Schema.String, ids: Schema.Array(Schema.String) })) })
const decodeDeliveries = Schema.decodeUnknownOption(Deliveries)
const decodeStartedRun = Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.String }))

const EnqueuedIntegration = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  note: Schema.NullOr(Schema.String),
  conflicts: Schema.Array(Schema.String),
})
const EnqueuedLanding = Schema.Struct({ integration: Schema.NullOr(EnqueuedIntegration) })
const decodeEnqueuedLanding = Schema.decodeUnknownEffect(EnqueuedLanding)

const reviewerPrompt = (review: Review, guidelines: string) =>
  [
    ...(guidelines === '' ? [] : [guidelines, '']),
    `Review the work agent ${review.agent} did in thread ${review.threadId} (review ${review.id}, round ${review.round}).`,
    '',
    `The agent's summary: ${review.summary.length === 0 ? '(none)' : review.summary}`,
    '',
    review.commands.length === 0
      ? 'It ran no shell commands.'
      : `Commands it ran:\n${review.commands.map(command => `- ${command.command} (exit ${command.exitCode ?? '?'})${command.isTest ? ' [test]' : ''}`).join('\n')}`,
    '',
    review.changes.files.length === 0 ? 'No file changes were found.' : `Changes (${review.changes.source}):\n${RunChanges.render(review.changes)}`,
    '',
    `When done, call reviews_submit once with reviewId "${review.id}", a decision (accept, request-changes or reject), a summary, and comments on file:line. Each comment's quote must be text copied exactly from that file; read the file with fs_read first.`,
  ].join('\n')

export interface ReviewsPluginOptions extends ReviewsSettings {
  /** A thread's own mode (`config.set reviews.mode … --thread`); default reads `config.resolve` when it is registered. */
  readonly threadMode?: (threadId: string) => Effect.Effect<Option.Option<ReviewMode>, never, Kernel>
}

/**
 * The thread's own `reviews.mode` through `config.resolve`, the owner's contract: `None` when the config plugin is not
 * loaded, no layer set the key for the thread, or the value is not a review mode (logged with the fix). A typed failure
 * of that plugin is a setting that cannot be read, so it is warned and answered `None` too; a defect is a bug in it and
 * stays a defect, because a gate that quietly falls back to the default mode reviews with rules the user did not pick.
 */
export const configThreadMode = Effect.fn('config thread mode')(function* (threadId: string) {
  const kernel = yield* Kernel
  const resolved: Option.Option<ResolvedSetting> = yield* Effect.matchEffect(kernel.invoke(configResolve, { key: 'reviews.mode', threadId }), {
    onFailure: error =>
      error._tag === 'ResolutionError' && error.kind === 'UnknownOperation'
        ? Effect.succeed(Option.none())
        : Effect.as(Effect.logWarning(`reviews: config.resolve reviews.mode failed (${error._tag}); using the plugin's own rules`, error), Option.none()),
    onSuccess: setting => Effect.succeed(Option.some(setting)),
  })

  return Option.flatMap(resolved, setting => (setting.source === 'thread' ? decodeMode(setting.value) : Option.none()))
})

/**
 * Review gates: a run body calls `reviews.open` when its agent stops; unless the resolved mode is `off`, the review
 * holds the run until a human (or the reviewer agent) accepts, requests changes or rejects. Line comments ride the next
 * message to the thread; a reviewer agent's quotes are checked against the cited files.
 */
export const reviewsPlugin = (options: ReviewsPluginOptions = {}) =>
  definePlugin({
    id: 'reviews',
    version: '0.1.0',
    operations: [...reviewOperations, ...threadDiffOperations],
    setup: Effect.gen(function* () {
      const store = yield* makeReviewStore
      const reviewChanged = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel
            .invoke(threadsFactsNotify, { thread: threadId })
            .pipe(Effect.catchCause(cause => Effect.logWarning(`review change of thread ${threadId} was not announced to lists`, cause)))
        })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const reviewer = options.reviewer ?? 'reviewer'
      const maxPatchBytes = options.maxPatchBytes ?? 60_000
      const forkScope = yield* Effect.scope
      const threadMode = options.threadMode ?? configThreadMode

      const load = (reviewId: string) =>
        Effect.flatMap(store.find(reviewId), found =>
          Option.match(found, {
            onNone: () => Effect.fail(new ReviewNotFound({ reviewId, hint: 'List reviews with reviews.list (`notre review list`).' })),
            onSome: Effect.succeed,
          }),
        )

      const requireOpen = (review: Review) =>
        openStatuses.includes(review.status)
          ? Effect.succeed(review)
          : Effect.fail(
              new ReviewClosed({
                reviewId: review.id,
                status: review.status,
                hint: 'This review was already decided; a request for changes opens a new review when the agent stops again (reviews.list { runId }).',
              }),
            )

      /** Applies a decision once (in a transaction), then wakes the held run; a lost wake is redelivered by deciding again. */
      const decide = (reviewId: string, change: (review: Review) => Effect.Effect<Review, ReviewClosed | ReviewInvalid | ReviewsFailure>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const updated = yield* store.update(reviewId, review => Effect.flatMap(requireOpen(review), change))
          if (Option.isNone(updated)) return yield* new ReviewNotFound({ reviewId, hint: 'List reviews with reviews.list (`notre review list`).' })
          yield* reviewChanged(updated.value.threadId)
          yield* kernel.invoke(runsSignal, { event: reviewEvent(reviewId), runId: updated.value.runId }).pipe(
            Effect.mapError(
              error =>
                new ReviewsFailure({
                  message: `the decision was recorded but the held run was not woken: ${error._tag}`,
                  hint: `Resume it with \`notre runs resume ${updated.value.runId}\`; it reads the recorded decision.`,
                }),
            ),
          )
          // A settled review waits on nobody: its inbox row closes, so the count a person sees drops with it.
          if (updated.value.status === 'accepted' || updated.value.status === 'rejected')
            yield* ReviewNotices.resolve({ reviewId, threadId: updated.value.threadId, round: updated.value.round }).pipe(
              Effect.flatMap(receipt =>
                receipt._tag === 'Failed'
                  ? Effect.logWarning(`review ${reviewId}: its inbox row stays open until it is read`, { message: receipt.message })
                  : Effect.void,
              ),
            )

          return updated.value
        })

      const decidedBy = Effect.map(Effect.service(CurrentInvocation), invocation => invocation.participant.id)

      /** A cancelled run has nobody left to decide its open review: reject it with the reason so it leaves the pending list. */
      const closeCancelledRun = Effect.fn('close cancelled run reviews')(function* (runId: string, reason: string | undefined) {
        const by = yield* decidedBy
        const now = yield* Clock.currentTimeMillis
        const note = reason === undefined || reason.trim() === '' ? 'The run was cancelled.' : `The run was cancelled: ${reason}`
        const open = (yield* store.list({ runId, limit: 100 })).filter(review => openStatuses.includes(review.status))
        yield* Effect.forEach(
          open,
          review =>
            Effect.gen(function* () {
              const updated = yield* store.update(review.id, current =>
                openStatuses.includes(current.status)
                  ? Effect.succeed({ ...current, status: 'rejected' as const, decidedAt: now, decidedBy: by, note })
                  : Effect.succeed(current),
              )
              if (Option.isNone(updated) || updated.value.status !== 'rejected') return
              yield* reviewChanged(updated.value.threadId)
              yield* ReviewNotices.resolve({ reviewId: updated.value.id, threadId: updated.value.threadId, round: updated.value.round }).pipe(
                Effect.flatMap(receipt =>
                  receipt._tag === 'Failed'
                    ? Effect.logWarning(`review ${updated.value.id}: its inbox row stays open until it is read`, { message: receipt.message })
                    : Effect.void,
                ),
              )
            }),
          { discard: true },
        )
      })

      /** Posts `text` plus the review's undelivered comments to the reviewed thread as the caller; marks them delivered. */
      const sendBack = (review: Review, text: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const pending = review.comments.filter(comment => !comment.delivered)
          const parts: Array<MessagePart> = [{ _tag: 'Text', text }]
          if (pending.length > 0)
            parts.push(
              { _tag: 'Text', text: formatComments(review.id, pending) },
              commentsPart([{ reviewId: review.id, ids: pending.map(comment => comment.id) }]),
            )
          const [first, ...rest] = parts
          if (first === undefined) return
          yield* kernel
            .invoke(messagesSend, { thread: review.threadId, parts: [first, ...rest] })
            .pipe(
              Effect.mapError(
                error => new ReviewsFailure({ message: `posting the request failed: ${error._tag}`, hint: 'Check the thread, then request changes again.' }),
              ),
            )
        })

      const markDelivered = (reviewId: string, ids: ReadonlySet<string>) =>
        store.update(reviewId, review =>
          Effect.succeed({ ...review, comments: review.comments.map(comment => (ids.has(comment.id) ? { ...comment, delivered: true } : comment)) }),
        )

      /** Enqueues the thread workspace for landing when asked; a failure is reported in the review, never a reason to keep the run held. */
      const integrateIfAsked = (review: Review, integrate: boolean): Effect.Effect<Review['integration'], never, Kernel> =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (!integrate) return null
          if (Option.isNone(yield* Effect.option(kernel.operation('landing.enqueue'))))
            return { baseAdvanced: false, upToDate: false, conflicts: 0, note: 'the landing queue is not loaded; nothing was enqueued.' }
          const result = yield* Effect.result(
            Participants.asPartOf('reviews')(kernel.invokeEncoded('landing.enqueue', { source: 'thread', thread: review.threadId })),
          )

          if (result._tag === 'Failure')
            return {
              baseAdvanced: false,
              upToDate: false,
              conflicts: 0,
              note: `landing.enqueue failed (${result.failure._tag}); enable the integration queue or run \`notre landing enqueue ${review.threadId}\` after fixing it.`,
            }
          const decoded = yield* Effect.result(decodeEnqueuedLanding(result.success))
          if (decoded._tag === 'Failure' || decoded.success.integration === null)
            return {
              baseAdvanced: false,
              upToDate: false,
              conflicts: 0,
              note: 'landing.enqueue answered no integration entry; nothing was enqueued. Read the queue with `notre landing queue`.',
            }
          const entry = decoded.success.integration

          return {
            baseAdvanced: entry.status === 'landed',
            upToDate: false,
            conflicts: entry.conflicts.length,
            note: entry.note ?? `queued for landing as integration ${entry.id.slice(0, 8)} (${entry.status})`,
          }
        })

      /**
       * Reads a file of the reviewed thread's workspace, refusing paths that leave it. `undefined` when it cannot be
       * read: a quote check that cannot read the file is not a rejected review. Typed failures are logged; a defect or
       * an interrupt in `workspace.root` or the file system stays one, so a broken workspace is never read as "no file".
       */
      const readWorkspaceFile = (threadId: string, file: string) =>
        Effect.gen(function* () {
          const root = yield* rootOf(threadId)
          const absolute = path.resolve(root.root, file)
          const relative = path.relative(root.root, absolute)
          if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined
          return yield* fs.readFileString(absolute)
        }).pipe(
          Effect.catch(error =>
            Effect.as(Effect.logWarning(`reviews: reading ${file} of ${threadId} failed (${error._tag}); its quotes are unchecked`, error), undefined),
          ),
        )

      /** A REVIEW.md of the reviewed workspace, or `undefined` when there is none there; a read that fails is logged. */
      const readGuideline = (threadId: string, file: string) =>
        Effect.gen(function* () {
          const root = yield* rootOf(threadId)
          const absolute = path.join(root.root, file)
          if (!(yield* fs.exists(absolute))) return undefined
          return yield* fs.readFileString(absolute)
        }).pipe(
          Effect.catch(error =>
            Effect.as(Effect.logWarning(`reviews: reading ${file} of ${threadId} failed (${error._tag}); the review goes on without it`), undefined),
          ),
        )

      /** The REVIEW.md files that exist for a change, root first, closest folder last. */
      const guidelinesOf = (threadId: string, changes: Review['changes']) =>
        Effect.filter(ReviewGuidelines.candidatesOf(changes), file => Effect.map(readGuideline(threadId, file), text => text !== undefined))

      /** A comment needs an anchor in the diff; without hunks (tool-call source) it needs a file the run touched. */
      const checkAnchor = (review: Review, comment: { readonly file: string; readonly line: number; readonly side: 'new' | 'old' }) => {
        const file = review.changes.files.find(candidate => candidate.path === comment.file || candidate.oldPath === comment.file)
        if (file === undefined)
          return Effect.fail(
            new ReviewInvalid({
              message: `${comment.file} is not in the reviewed changes`,
              hint: `Comment on one of: ${review.changes.files.map(candidate => candidate.path).join(', ') || '(no files changed)'}.`,
            }),
          )
        if (file.hunks.length > 0 && !anchorExists(file, comment.line, comment.side))
          return Effect.fail(
            new ReviewInvalid({
              message: `${comment.file}:${comment.line} (${comment.side}) is not a line the diff shows`,
              hint: 'Anchor the comment to an added, deleted or context line of the diff (reviews.get shows the hunks).',
            }),
          )
        return Effect.void
      }

      const startReviewer = (review: Review) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation('agent.run'))))
            return yield* new ReviewsFailure({ message: 'agent.run is not registered', hint: 'Enable the agent loop, or set the review mode to `human`.' })
          const thread = yield* kernel.invoke(threadsCreate, { title: `Review ${review.id.slice(0, 8)} of ${review.threadId.slice(0, 8)}` })
          const guidelines = yield* Effect.forEach(review.guidelines ?? [], file =>
            Effect.map(readGuideline(review.threadId, file), text => (text === undefined ? [] : [{ path: file, text }])),
          )
          yield* kernel.invoke(messagesSend, {
            thread: thread.id,
            parts: [{ _tag: 'Text', text: reviewerPrompt(review, ReviewGuidelines.render(guidelines.flat())) }],
          })
          const started = yield* kernel.invokeEncoded('agent.run', { threadId: thread.id, agent: reviewer })

          const runId = Option.getOrNull(Option.map(decodeStartedRun(started), value => value.runId))
          return { agent: reviewer, threadId: thread.id, runId }
        }).pipe(
          Effect.catch(error =>
            Effect.fail(
              error instanceof ReviewsFailure
                ? error
                : new ReviewsFailure({
                    message: `starting reviewer agent ${reviewer} failed: ${error._tag}`,
                    hint: `Configure an agent \`${reviewer}\` with reviews.submit and fs.read in its tools, or set reviews mode to \`human\`.`,
                  }),
            ),
          ),
        )

      const notify = (review: Review, recipient: { readonly id: string }) =>
        Effect.gen(function* () {
          // One neutral event: a center stores it if one is loaded, and nothing happens when it is not.
          yield* ReviewNotices.publish({
            participant: recipient.id,
            reviewId: review.id,
            threadId: review.threadId,
            round: review.round,
            files: review.changes.files.length,
            title: `Review: ${review.agent} finished (${review.changes.files.length} files)`,
            body: review.summary || 'Work is waiting for your review.',
          })
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`review ${review.id}: the inbox notification failed; reviews.list still shows it`, cause)))

      /** The reviewer agent's own threads are never gated, or a reviewer would wait for a review of its review. */
      const isReviewerThread = (threadId: string) => Effect.map(store.list({ limit: 1, reviewerThread: threadId }), rows => rows.length > 0)

      /**
       * What opening a review says on its own: the timeline card, and a human's inbox row. Awaited by `reviews.open`, so
       * it lands before the gate returns: forked from there, it was cut whenever the command that parks the turn closed
       * its runtime as soon as the run reported `waiting`, and a loaded machine lost the card and the row that way.
       */
      const announce = (draft: Review, startedBy: { readonly id: string; readonly kind: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel
            .invoke(messagesSend, {
              thread: draft.threadId,
              parts: [{ _tag: 'Extension', kind: reviewPartKind, data: { reviewId: draft.id, status: draft.status, round: draft.round } }],
            })
            .pipe(AskedAddress.ownRow(messagesSend.id, draft.threadId))
          if (draft.mode === 'human') return yield* startedBy.kind === 'human' ? notify(draft, startedBy) : Effect.void
        }).pipe(
          Effect.catchCause(cause =>
            Effect.logWarning(`review ${draft.id}: announcing it failed; reviews.list still shows it, and \`notre review\` decides it`, cause),
          ),
          Effect.withSpan('review announce', { attributes: { reviewId: draft.id } }),
        )

      /**
       * The agent modes hand the parked run to a reviewer: waiting for the park means no decision can arrive before the
       * run listens for it.
       */
      const beginReview = (draft: Review) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const event = reviewEvent(draft.id)
          yield* kernel.stream(runsWatch, { runId: draft.runId }).pipe(
            Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waiting' && entry.event.pendingWait?.event === event),
            Stream.runHead,
          )
          const started = yield* startReviewer(draft)
          yield* store.update(draft.id, review => Effect.succeed({ ...review, reviewer: started }))
        }).pipe(
          Effect.timeout('1 hour'),
          Effect.catchCause(cause =>
            Effect.logWarning(
              `review ${draft.id}: starting the reviewer failed; decide it with \`notre review\` (reviews.accept / requestChanges / reject)`,
              cause,
            ),
          ),
          Effect.withSpan('review begin', { attributes: { reviewId: draft.id } }),
        )

      const open = (input: typeof reviewsOpen.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const id = `${input.runId}-r${input.round}`
          const existing = yield* store.find(id)
          if (Option.isSome(existing)) return { _tag: 'Gated', reviewId: id, event: reviewEvent(id) } satisfies GateOutcome
          if (yield* isReviewerThread(input.threadId)) return { _tag: 'Off' } satisfies GateOutcome
          const { mode } = yield* kernel.invoke(reviewsMode, input)
          if (mode === 'off') return { _tag: 'Off' } satisfies GateOutcome
          const changes = yield* kernel.invoke(reviewsChanges, { threadId: input.threadId, runId: input.runId })
          // Only a read that came back empty skips the gate; a failed read above keeps it.
          if (changes.files.length === 0) return { _tag: 'Off' } satisfies GateOutcome
          if (input.round > 1) {
            const earlier = (yield* store.list({ runId: input.runId, limit: 100 })).filter(review => review.round < input.round)
            const previous = earlier.toSorted((left, right) => right.round - left.round)[0]
            if (
              previous !== undefined &&
              (previous.status === 'accepted' || previous.status === 'rejected') &&
              changeContent(previous.changes) === changeContent(changes)
            )
              return { _tag: 'Off' } satisfies GateOutcome
          }
          const messages = yield* RunChanges.messages(input.threadId, input.runId)
          const commands = RunChanges.commands(messages)
          const draft: Review = {
            id,
            runId: input.runId,
            threadId: input.threadId,
            agent: input.agent,
            project: input.project,
            mode,
            status: mode === 'human' ? 'pending' : 'reviewing',
            round: input.round,
            createdAt: yield* Clock.currentTimeMillis,
            decidedAt: null,
            decidedBy: null,
            note: null,
            summary: RunChanges.summary(messages),
            changes,
            commands,
            stats: {
              additions: changes.files.reduce((total, file) => total + file.additions, 0),
              deletions: changes.files.reduce((total, file) => total + file.deletions, 0),
              tests: testsOf(commands),
            },
            comments: [],
            reviewer: null,
            agentVerdict: null,
            integration: null,
            guidelines: yield* guidelinesOf(input.threadId, changes),
          }
          yield* store.save(draft)
          if (draft.status === 'pending') yield* reviewChanged(draft.threadId)
          yield* announce(draft, input.startedBy)
          if (draft.mode !== 'human') yield* Effect.forkIn(beginReview(draft), forkScope)

          return { _tag: 'Gated', reviewId: id, event: reviewEvent(id) } satisfies GateOutcome
        }).pipe(
          Effect.catch(error =>
            Effect.fail(
              error instanceof ReviewsFailure
                ? error
                : new ReviewsFailure({
                    message: `opening the review failed: ${error._tag}`,
                    hint: 'Check the threads and runs plugins, then resume the run (`notre runs resume`).',
                  }),
            ),
          ),
          Effect.withSpan('review open', { attributes: { runId: input.runId, round: input.round } }),
        )

      const acceptOne = (reviewId: string, integrate: boolean) =>
        Effect.gen(function* () {
          const by = yield* decidedBy
          const now = yield* Clock.currentTimeMillis
          // Integrated before the decision is recorded, outside its transaction: JJ can take seconds.
          const review = yield* Effect.flatMap(load(reviewId), requireOpen)
          const integration = yield* integrateIfAsked(review, integrate)
          return yield* decide(reviewId, current =>
            Effect.succeed({ ...current, status: 'accepted' as const, decidedAt: now, decidedBy: by, integration }),
          )
        })

      const refusalOf = (reviewId: string, error: ReviewNotFound | ReviewClosed | ReviewInvalid | ReviewsFailure): ReviewAcceptOutcome =>
        Match.valueTags(error, {
          ReviewNotFound: () => ({
            _tag: 'Refused',
            reviewId,
            tag: error._tag,
            message: `review ${reviewId} was not found`,
            hint: error.hint,
          }),
          ReviewClosed: () => ({
            _tag: 'Refused',
            reviewId,
            tag: error._tag,
            message: `review ${reviewId} is already ${error.status}`,
            hint: error.hint,
          }),
          ReviewInvalid: () => ({ _tag: 'Refused', reviewId, tag: error._tag, message: error.message, hint: error.hint }),
          ReviewsFailure: () => ({ _tag: 'Refused', reviewId, tag: error._tag, message: error.message, hint: error.hint }),
        })

      const accept = (input: typeof reviewsAccept.input.Type) =>
        Effect.gen(function* () {
          const outcomes = yield* Effect.forEach(
            input.reviewIds,
            reviewId =>
              Effect.map(Effect.result(acceptOne(reviewId, input.integrate ?? options.integrateOnAccept ?? false)), (result): ReviewAcceptOutcome =>
                result._tag === 'Success' ? { _tag: 'Accepted', review: result.success } : refusalOf(reviewId, result.failure),
              ),
            { concurrency: 1 },
          )

          return { outcomes }
        })

      const requestChanges = (input: typeof reviewsRequestChanges.input.Type) =>
        Effect.gen(function* () {
          const by = yield* decidedBy
          const now = yield* Clock.currentTimeMillis
          const text = input.text?.trim() ?? ''
          const review = yield* Effect.flatMap(load(input.reviewId), requireOpen)
          if (text.length === 0 && review.comments.every(comment => comment.delivered))
            return yield* new ReviewInvalid({
              message: 'a request for changes needs text or a line comment',
              hint: 'Pass --text, or add comments with reviews.comment first.',
            })
          yield* sendBack(review, text.length === 0 ? 'Changes requested; see the comments below.' : text)
          return yield* decide(input.reviewId, current =>
            Effect.succeed({
              ...current,
              status: 'changes-requested' as const,
              decidedAt: now,
              decidedBy: by,
              note: text.length === 0 ? null : text,
              comments: current.comments.map(comment => ({ ...comment, delivered: true })),
            }),
          )
        })

      const reject = (input: typeof reviewsReject.input.Type) =>
        Effect.gen(function* () {
          const by = yield* decidedBy
          const now = yield* Clock.currentTimeMillis
          return yield* decide(input.reviewId, review =>
            Effect.succeed({ ...review, status: 'rejected' as const, decidedAt: now, decidedBy: by, note: input.reason ?? null }),
          )
        })

      const comment = (input: typeof reviewsComment.input.Type) =>
        Effect.gen(function* () {
          const by = yield* decidedBy
          const now = yield* Clock.currentTimeMillis
          const side = input.side ?? 'new'
          const added: ReviewComment = {
            id: WallClock.randomId(),
            file: input.file,
            line: input.line,
            side,
            body: input.body,
            quote: null,
            author: by,
            at: now,
            delivered: false,
          }
          const updated = yield* store.update(input.reviewId, review =>
            Effect.as(Effect.andThen(requireOpen(review), checkAnchor(review, { file: input.file, line: input.line, side })), {
              ...review,
              comments: [...review.comments, added],
            }),
          )
          if (Option.isNone(updated))
            return yield* new ReviewNotFound({ reviewId: input.reviewId, hint: 'List reviews with reviews.list (`notre review list`).' })

          return added
        })

      const submit = (input: typeof reviewsSubmit.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const now = yield* Clock.currentTimeMillis
          const review = yield* Effect.flatMap(load(input.reviewId), requireOpen)
          if (
            review.status !== 'reviewing' ||
            review.reviewer === null ||
            invocation.participant.kind !== 'agent' ||
            invocation.participant.id !== `agent:${review.reviewer.agent}` ||
            invocation.scope.thread !== review.reviewer.threadId
          )
            return yield* new ReviewInvalid({
              message: `only the reviewer agent of review ${review.id}, from its review thread, can submit a verdict`,
              hint: 'Decide it as a human with reviews.accept, reviews.requestChanges or reviews.reject.',
            })
          const cited = input.comments ?? []
          yield* Effect.forEach(cited, entry => checkAnchor(review, { file: entry.file, line: entry.line, side: 'new' }), { discard: true })
          const files = [...new Set(cited.map(entry => entry.file))]
          const read = yield* Effect.forEach(files, file => readWorkspaceFile(review.threadId, file), { concurrency: 4 })
          const contents = new Map(files.map((file, index) => [file, read[index]]))
          const unverified = cited.filter(entry => !(contents.get(entry.file)?.includes(entry.quote) ?? false))
          if (unverified.length > 0)
            return yield* new QuoteNotFound({
              quotes: unverified.map(entry => `${entry.file}:${entry.line}: ${JSON.stringify(entry.quote)}`),
              hint: 'Each quote must be copied exactly from the file it cites. Read the file with fs_read, fix or drop those comments, then call reviews_submit again.',
            })
          const comments: ReadonlyArray<ReviewComment> = cited.map(entry => ({
            id: WallClock.randomId(),
            file: entry.file,
            line: entry.line,
            side: 'new',
            body: entry.body,
            quote: entry.quote,
            author: invocation.participant.id,
            at: now,
            delivered: false,
          }))
          const verdict = { decision: input.decision, summary: input.summary, by: invocation.participant.id, at: now }
          const withVerdict: Review = { ...review, agentVerdict: verdict, comments: [...review.comments, ...comments] }
          // agent-then-human: a human has the last word on an accept or a reject; changes go straight back to the agent.
          if (review.mode === 'agent-then-human' && input.decision !== 'request-changes') {
            const pending: Review = { ...withVerdict, status: 'pending' }
            yield* store.save(pending)
            yield* reviewChanged(pending.threadId)
            return pending
          }
          if (input.decision === 'request-changes') {
            yield* sendBack(withVerdict, `Reviewer ${invocation.participant.id} requests changes: ${input.summary}`)
            return yield* decide(review.id, current =>
              Effect.succeed({
                ...current,
                agentVerdict: verdict,
                status: 'changes-requested' as const,
                decidedAt: now,
                decidedBy: invocation.participant.id,
                note: input.summary,
                comments: [...current.comments, ...comments].map(entry => ({ ...entry, delivered: true })),
              }),
            )
          }
          const integration = input.decision === 'accept' ? yield* integrateIfAsked(review, options.integrateOnAccept ?? false) : null
          return yield* decide(review.id, current =>
            Effect.succeed({
              ...current,
              status: input.decision === 'accept' ? ('accepted' as const) : ('rejected' as const),
              integration,
              agentVerdict: verdict,
              decidedAt: now,
              decidedBy: invocation.participant.id,
              note: input.summary,
              comments: [...current.comments, ...comments],
            }),
          )
        })

      /** The whole change set of the thread's workspace, with each file's Viewed mark. */
      const threadDiff = (input: typeof reviewsThreadDiff.input.Type) =>
        Effect.gen(function* () {
          const changes = yield* RunChanges.thread({
            threadId: input.threadId,
            maxBytes: input.maxBytes ?? maxPatchBytes,
            ...(input.revision === undefined ? {} : { revision: input.revision }),
          })
          const viewed = yield* store.viewedFiles(input.threadId)
          const revision = 'revision' in changes && typeof changes.revision === 'string' ? changes.revision : undefined

          const value: ThreadDiff = {
            threadId: input.threadId,
            base: changes.base,
            source: changes.source,
            files: changes.files.map(file => {
              const hunkHash = RunChanges.hunkHash(file)
              return { ...file, hunkHash, viewed: viewed.get(file.path) === hunkHash }
            }),
            stats: changes.stats,
            repos: changes.repos,
            truncated: changes.truncated,
            ...(revision === undefined ? {} : { revision }),
            note: changes.note,
          }
          return value
        })

      /** Viewed marks: each names the version it was read at, so no diff is read here and a stale one never applies. */
      const markViewed = (input: typeof reviewsMarkViewed.input.Type) =>
        Effect.gen(function* () {
          const by = yield* decidedBy
          const at = yield* Clock.currentTimeMillis
          yield* store.markViewed({ threadId: input.threadId, files: input.files, viewed: input.viewed, by, at })

          return input.files.map(file => ({ path: file.path, hunkHash: file.hunkHash, viewed: input.viewed }))
        })

      /** Line comments ride the next message a person sends to the thread; the agent's own messages never carry them. */
      const attachComments = (input: typeof messagesSend.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          if (invocation.participant.kind === 'agent' || invocation.participant.id === 'service:reviews') return input
          if (input.parts.some(part => part._tag === 'Extension' && part.kind === reviewCommentsPartKind)) return input
          const reviews = yield* store.withUndelivered(input.thread).pipe(Effect.orElseSucceed(() => []))

          if (reviews.length === 0) return input
          const deliveries = reviews.map(review => ({ review, pending: review.comments.filter(entry => !entry.delivered) }))
          const texts = deliveries.map(delivery => formatComments(delivery.review.id, delivery.pending))
          const parts: Array<MessagePart> = [
            ...input.parts,
            { _tag: 'Text' as const, text: texts.join('\n\n') },
            commentsPart(deliveries.map(delivery => ({ reviewId: delivery.review.id, ids: delivery.pending.map(entry => entry.id) }))),
          ]
          return { thread: input.thread, parts }
        })

      const markSent = (message: typeof messagesSend.output.Type) =>
        Effect.gen(function* () {
          for (const part of message.parts) {
            if (part._tag !== 'Extension') continue
            if (part.kind !== reviewCommentsPartKind) continue
            const parsed = decodeDeliveries(part.data)
            if (Option.isNone(parsed)) continue
            for (const delivery of parsed.value.deliveries) yield* markDelivered(delivery.reviewId, new Set(delivery.ids))
          }

          return message
        }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning('review comments were sent but not marked delivered', cause), message)))

      return [
        whenLoaded(exposeTools({ name: 'reviews-catalog', defaults: true, entries: catalogRows })),
        ...reviewWaitContributions({ pendingThreads: store.pendingThreads }),
        contribute(reviewsOpen).impl({ name: 'gate', run: open }),
        contribute(reviewsMode).impl({
          name: 'rules',
          strength: 'default',
          run: input =>
            Effect.flatMap(liveRules(options), settings =>
              Effect.map(threadMode(input.threadId), thread => ({
                mode: resolveMode(settings, {
                  threadMode: Option.getOrUndefined(thread),
                  agent: input.agent,
                  startedBy: input.startedBy,
                  project: input.project,
                }),
              })),
            ),
        }),
        contribute(reviewsDecision).impl({ name: 'store', run: input => Effect.map(load(input.reviewId), review => ({ status: review.status })) }),
        contribute(reviewsChanges).impl({
          name: 'default',
          strength: 'default',
          run: input =>
            RunChanges.diff({ ...input, maxBytes: maxPatchBytes }).pipe(
              Effect.catch(error =>
                Effect.fail(
                  new ReviewsFailure({ message: `reading the changes failed: ${error._tag}`, hint: 'Check the thread workspace (`notre workspaces status`).' }),
                ),
              ),
            ),
        }),
        contribute(reviewsList).impl({
          name: 'store',
          run: input => {
            const filter: ReviewFilterFields = { limit: input.limit ?? 50 }
            if (input.status !== undefined) filter.status = input.status
            if (input.threadId !== undefined) filter.threadId = input.threadId
            if (input.runId !== undefined) filter.runId = input.runId
            if (input.project !== undefined) filter.project = input.project
            return Effect.map(store.list(filter), reviews => reviews.map(summarize))
          },
        }),
        contribute(reviewsWaiting).impl({
          name: 'store',
          run: input =>
            Effect.map(store.list({ status: 'pending', threadId: input.threadId, limit: 50 }), reviews => {
              // A zero-file review stored before the gate learned to skip it never asks for a decision.
              const first = reviews.find(review => review.changes.files.length > 0)
              return { review: first === undefined ? null : summarize(first) }
            }),
        }),
        contribute(reviewsGet).impl({ name: 'store', run: input => load(input.reviewId) }),
        contribute(reviewsAccept).impl({ name: 'store', run: accept }),
        contribute(reviewsRequestChanges).impl({ name: 'store', run: requestChanges }),
        contribute(reviewsReject).impl({ name: 'store', run: reject }),
        contribute(reviewsComment).impl({ name: 'store', run: comment }),
        contribute(reviewsThreadDiff).impl({ name: 'workspace', run: threadDiff }),
        contribute(reviewsMarkViewed).impl({ name: 'store', run: markViewed }),
        contribute(reviewsSubmit).impl({ name: 'store', run: submit }),
        contribute(reviewsAccept).admit({ name: 'humans-decide', guard: () => Humans.only('accept a review') }),
        contribute(reviewsRequestChanges).admit({ name: 'humans-decide', guard: () => Humans.only('request changes on a review') }),
        contribute(reviewsReject).admit({ name: 'humans-decide', guard: () => Humans.only('reject a review') }),
        contribute(reviewsComment).admit({ name: 'humans-decide', guard: () => Humans.only('comment on a review') }),
        contribute(messagesSend).prepare({ name: 'review-comments', map: attachComments }),
        contribute(messagesSend).finalize({ name: 'review-comments-sent', map: markSent }),
        contribute(runsCancel).around({
          name: 'cancelled-run',
          wrap: next => input =>
            Effect.tap(next(input), () =>
              closeCancelledRun(input.runId, input.reason).pipe(
                Effect.catchCause(cause => Effect.logWarning(`reviews: closing the reviews of cancelled run ${input.runId} failed`, cause)),
              ),
            ),
        }),
        // The per-thread view, the bar's diff stat, and the cards that carry what waits for a person.
        contributeUi({
          plugin: 'reviews',
          entries: [
            reviewPanel,
            diffStatChip,
            reviewCardItem,
            reviewCard,
            reviewDecideItem,
            ...reviewPageCommands,
            // DSH's `/diffs`: this thread's changes, in the review panel.
            {
              _tag: 'ComposerCommand',
              plugin: 'reviews',
              id: 'reviews.diffs',
              slash: 'diffs',
              title: 'Changes',
              description: "Review this thread's changes",
              icon: 'diff',
              section: 'commands',
              run: { _tag: 'Page', command: 'page.panel.open', input: { kind: 'review' } },
              needsThread: true,
            },
          ],
        }),
        ...[
          exposeTools({
            name: 'reviews',
            entries: reviewExposures,
          }),
        ].map(whenLoaded),
      ]
    }),
  })
