import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import type { ScriptedStep } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsGet, runsSignal, runsWatch } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Stream, type Scope } from 'effect'
import {
  type Review,
  reviewCommentsPartKind,
  reviewPartKind,
  reviewsAccept,
  reviewsChanges,
  reviewsComment,
  reviewsGet,
  reviewsList,
  reviewsOpen,
  reviewsReject,
  reviewsRequestChanges,
  reviewsWaiting,
  ReviewsFailure,
} from '../src/index.ts'
import { makeReviewStore } from '../src/store.ts'
import { lastUserText, messagesOf, scratch, session, startThread, untilState } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)))

const asAgent = (threadId: string) => withInvocation(agent('agent:default', { scope: { thread: threadId }, correlationId: 'self-review' }))

const zeroFileReview = (threadId: string): Review => ({
  id: `legacy-empty-${threadId}`,
  runId: 'legacy-run',
  threadId,
  agent: 'builder',
  project: null,
  mode: 'human',
  status: 'pending',
  round: 1,
  createdAt: 1,
  decidedAt: null,
  decidedBy: null,
  note: null,
  summary: 'Nothing changed.',
  changes: { source: 'none', files: [], truncated: false },
  commands: [],
  comments: [],
  reviewer: null,
  agentVerdict: null,
  integration: null,
})

const pendingReview = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const [summary] = yield* kernel.invoke(reviewsList, { threadId, status: 'pending' })
    if (summary === undefined) return yield* Effect.die('no pending review')
    // The thread's Review card reads the same review through `reviews.waiting`.
    assert.deepStrictEqual(yield* kernel.invoke(reviewsWaiting, { threadId }), { review: summary })
    return yield* kernel.invoke(reviewsGet, { reviewId: summary.id })
  })

/** Only the reviewer agent's prompt names the submit tool; the work agent never sees it. */
const reviewerMarker = 'call reviews_submit once'

/**
 * The two scripted agents around one gate, answering what they were asked rather than a call order, so a reviewer's
 * turns cannot be mistaken for the work agent's when both run at once. The work agent writes `file`, says so, and
 * answers a request for changes; the reviewer agent submits `decide(round)` and then stops.
 */
const gateTurns = (options: {
  readonly file: string
  readonly decide: (round: number) => { readonly decision: 'accept' | 'request-changes'; readonly summary: string }
}): ReadonlyArray<ScriptedStep> => {
  const step = (request: ModelRequest) => {
    const prompt = lastUserText(request)
    if (prompt.includes(reviewerMarker)) {
      const reviewId = /reviewId "([^"]+)"/.exec(prompt)?.[1] ?? 'missing'
      const round = Number(/round (\d+)\)/.exec(prompt)?.[1] ?? '1')
      const submitted = request.messages.some(message => message.role === 'tool' && message.content.some(result => result.name.startsWith('reviews')))
      if (submitted) return { text: ['submitted'] }
      return { toolCalls: [{ name: 'reviews_submit', params: { reviewId, ...options.decide(round) } }] }
    }
    const writes = request.messages.flatMap(message => (message.role === 'tool' ? message.content : [])).filter(result => result.name === 'fs_write')
    if (writes.length === 0) return { toolCalls: [{ name: 'fs_write', params: { path: options.file, content: 'one\ntwo\n' } }] }
    if (prompt.includes('requests changes')) return { text: ['split it into two files'] }
    return { text: [`wrote ${options.file}`] }
  }
  return Array.from({ length: 16 }, () => step)
}

/** Resolves once a run other than `runId` completes: the reviewer agent's own run, whose verdict is then recorded. */
const untilReviewerRunEnds = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, {}).pipe(
      Stream.filter(entry => entry.runId !== runId && entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
      Stream.runHead,
    ),
  )

/** Resolves at the run's first lifecycle event after the park it is in: the decision that woke it. */
const untilResumes = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.dropWhile(entry => !(entry.event._tag === 'Lifecycle' && entry.event.state === 'waiting')),
      Stream.drop(1),
      Stream.runHead,
    ),
  )

/** Resolves at the run's second park: it woke from the first review, ran on, and a new review holds it again. */
const untilSecondPark = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waiting'),
      Stream.drop(1),
      Stream.runHead,
    ),
  )

describe('review gates', () => {
  live('a review with no changed files is never opened: the run completes without a gate', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, reviews: { mode: 'human' }, turns: [{ text: ['nothing to change'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('say hi')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed', 'zero changed files never park the run in review')
          assert.deepStrictEqual(yield* kernel.invoke(reviewsList, { threadId }), [])
          assert.deepStrictEqual(yield* kernel.invoke(reviewsWaiting, { threadId }), { review: null })
          const cards = (yield* messagesOf(threadId)).flatMap(message =>
            message.parts.filter(part => part._tag === 'Extension' && part.kind === reviewPartKind),
          )
          assert.lengthOf(cards, 0, 'no review card was posted')
        }),
      )
    }),
  )

  live('a failed changes read keeps the gate instead of answering Off', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const broken = definePlugin({
        id: 'broken-reviews-changes',
        version: '1.0.0',
        operations: [reviewsChanges],
        setup: Effect.succeed([
          contribute(reviewsChanges).impl({
            name: 'broken',
            strength: 'force',
            run: () =>
              Effect.fail(
                new ReviewsFailure({
                  message: 'reading the changes failed: WorkspaceFailure',
                  hint: 'Check the thread workspace (`notre workspaces status`).',
                }),
              ),
          }),
        ]),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, reviews: { mode: 'human' }, plugins: [broken], turns: [{ text: ['done'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('say hi')
          const failed = yield* Effect.flip(
            kernel.invoke(reviewsOpen, {
              runId: 'run-1',
              threadId,
              agent: 'default',
              startedBy: { id: 'local', kind: 'human' },
              project: null,
              round: 1,
            }),
          )
          assert.strictEqual(failed._tag, 'ReviewsFailure', 'a failed read is never an Off answer')
          assert.include(failed.message, 'reading the changes failed')
          assert.deepStrictEqual(yield* kernel.invoke(reviewsList, { threadId }), [], 'no review was stored on a failed read')
        }),
      )
    }),
  )

  live('list filters by project', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, reviews: { mode: 'human' }, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('projects')
          const review = (id: string, project: string | null): Review => ({
            ...zeroFileReview(threadId),
            id,
            project,
          })
          yield* Effect.gen(function* () {
            const store = yield* makeReviewStore
            yield* store.save(review('review-a', 'project-a'))
            yield* store.save(review('review-b', 'project-b'))
            yield* store.save(review('review-none', null))
          }).pipe(Effect.provide(SqliteClient.layer({ filename: `${dirs.home}/data/notrecode.sqlite`, busyTimeout: '5 seconds' })))

          const alpha = yield* kernel.invoke(reviewsList, { threadId, project: 'project-a' })
          assert.deepStrictEqual(
            alpha.map(summary => [summary.id, summary.project]),
            [['review-a', 'project-a']],
          )
          const beta = yield* kernel.invoke(reviewsList, { threadId, project: 'project-b' })
          assert.deepStrictEqual(
            beta.map(summary => summary.id),
            ['review-b'],
          )
          const all = yield* kernel.invoke(reviewsList, { threadId })
          assert.deepStrictEqual(all.map(summary => summary.id).toSorted(), ['review-a', 'review-b', 'review-none'])
        }),
      )
    }),
  )

  live('summary carries stats and tests', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fixedChanges = definePlugin({
        id: 'fixed-reviews-changes',
        version: '1.0.0',
        operations: [reviewsChanges],
        setup: Effect.succeed([
          contribute(reviewsChanges).impl({
            name: 'fixed',
            strength: 'force',
            run: () =>
              Effect.succeed({
                source: 'tool-calls' as const,
                truncated: false,
                files: [{ path: 'a.txt', oldPath: null, status: 'modified' as const, additions: 4, deletions: 2, binary: false, hunks: [] }],
              }),
          }),
        ]),
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'human' },
          plugins: [fixedChanges],
          turns: [{ toolCalls: [{ name: 'shell_run', params: { command: ': vitest run' } }] }, { text: ['done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'stats', project: dirs.workspace })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
          const held = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(held.state, 'waiting', 'the gate holds the turn')
          const [summary] = yield* kernel.invoke(reviewsList, { threadId: thread.id })
          if (summary === undefined) return yield* Effect.die('no review listed')
          assert.strictEqual(summary.project, dirs.workspace)
          assert.strictEqual(summary.files, 1)
          assert.strictEqual(summary.additions, 4)
          assert.strictEqual(summary.deletions, 2)
          assert.deepStrictEqual(summary.tests, { count: 1, passed: true })
          assert.isNull(summary.decidedAt)
          assert.isNull(summary.decidedBy)

          yield* kernel.invoke(reviewsAccept, { reviewIds: [summary.id] })
          yield* untilState(held.runId, 'completed')
          const [decided] = yield* kernel.invoke(reviewsList, { threadId: thread.id })
          if (decided === undefined) return yield* Effect.die('no decided review listed')
          assert.strictEqual(decided.status, 'accepted')
          assert.isNumber(decided.decidedAt)
          assert.strictEqual(decided.decidedBy, 'local')
          assert.deepStrictEqual(decided.tests, { count: 1, passed: true })
        }),
      )
    }),
  )

  live('a stored zero-file review stays hidden from the context card query', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, reviews: { mode: 'human' }, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('legacy')
          yield* Effect.gen(function* () {
            const store = yield* makeReviewStore
            yield* store.save(zeroFileReview(threadId))
          }).pipe(Effect.provide(SqliteClient.layer({ filename: `${dirs.home}/data/notrecode.sqlite`, busyTimeout: '5 seconds' })))
          assert.deepStrictEqual(yield* kernel.invoke(reviewsWaiting, { threadId }), { review: null })
        }),
      )
    }),
  )

  live('an agent participant calling reviews.accept is still denied', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'human' },
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'g.txt', content: 'hello\n' } }] }, { text: ['wrote g.txt'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write g.txt')
          const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(held.state, 'waiting')
          const review = yield* pendingReview(threadId)
          const denied = yield* Effect.flip(kernel.invoke(reviewsAccept, { reviewIds: [review.id] }).pipe(asAgent(threadId)))
          assert.strictEqual(denied._tag, 'OperationDenied')
        }),
      )
    }),
  )

  live('a gated turn is held in review, not completed; a forged wake or an agent cannot release it; accept completes it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'human' },
          turns: [
            { toolCalls: [{ name: 'fs_write', params: { path: 'new.txt', content: 'hello\n' } }] },
            { toolCalls: [{ name: 'shell_run', params: { command: ': vitest run' } }] },
            { text: ['wrote new.txt and ran the tests'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('create new.txt')
          const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(held.state, 'waiting', 'the run is held, not completed')
          yield* untilState(held.runId, 'waiting')

          const review = yield* pendingReview(threadId)
          assert.strictEqual(review.runId, held.runId)
          assert.deepStrictEqual(
            review.changes.files.map(file => file.path),
            ['new.txt'],
          )
          assert.strictEqual(review.changes.source, 'tool-calls')
          assert.strictEqual(review.summary, 'wrote new.txt and ran the tests')
          assert.deepStrictEqual(
            review.commands.map(command => [command.command, command.isTest]),
            [[': vitest run', true]],
          )

          // A wake without a decision (any caller can signal the event) finds the review open and keeps waiting.
          yield* kernel.invoke(runsSignal, { event: `review:${review.id}`, runId: held.runId })
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'waiting')

          const denied = yield* Effect.flip(kernel.invoke(reviewsAccept, { reviewIds: [review.id] }).pipe(asAgent(threadId)))
          assert.strictEqual(denied._tag, 'OperationDenied')

          const accepted = (yield* kernel.invoke(reviewsAccept, { reviewIds: [review.id], integrate: true })).outcomes[0]
          assert.strictEqual(accepted?._tag, 'Accepted')
          if (accepted?._tag !== 'Accepted') return yield* Effect.die('expected the review to be accepted')
          assert.strictEqual(accepted.review.status, 'accepted')
          assert.strictEqual(accepted.review.decidedBy, 'local')
          assert.include(accepted.review.integration?.note ?? '', 'landing queue is not loaded')
          yield* untilState(held.runId, 'completed')

          const closed = yield* Effect.flip(kernel.invoke(reviewsReject, { reviewId: review.id }))
          assert.strictEqual(closed._tag, 'ReviewClosed')
          const cards = (yield* messagesOf(threadId)).flatMap(message =>
            message.parts.filter(part => part._tag === 'Extension' && part.kind === reviewPartKind),
          )
          assert.lengthOf(cards, 1, 'the timeline gets one review card')
        }),
      )
    }),
  )

  live('with the gate off (the default) the turn completes as before', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [{ text: ['done'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('hi')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')
          assert.lengthOf(yield* kernel.invoke(reviewsList, { threadId }), 0)
          assert.deepStrictEqual(yield* kernel.invoke(reviewsWaiting, { threadId }), { review: null })
          // One exposeTools declaration: the same entries reach agents (tools.search catalog) and MCP clients.
          const tools = (yield* kernel.invoke(toolsList, {})).tools.map(tool => tool.operation)
          assert.includeMembers(tools, ['reviews.list', 'reviews.accept', 'reviews.comment', 'reviews.submit', 'envelopes.create', 'envelopes.revoke'])
          assert.notInclude(tools, 'envelopes.invoke', 'the internal seam stays internal')
        }),
      )
    }),
  )

  live('request changes posts the text and the line comments; the turn continues with them and lands in a new review; reject ends it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const after: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { agents: { default: 'human' } },
          turns: [
            { toolCalls: [{ name: 'fs_write', params: { path: 'a.txt', content: 'one\ntwo\n' } }] },
            { text: ['v1'] },
            request => {
              after.push(request)
              return { text: ['v2'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write a.txt')
          const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
          yield* untilState(held.runId, 'waiting')
          const first = yield* pendingReview(threadId)

          const offDiff = yield* Effect.flip(kernel.invoke(reviewsComment, { reviewId: first.id, file: 'other.txt', line: 1, body: 'x' }))
          assert.strictEqual(offDiff._tag, 'ReviewInvalid', 'a comment needs a file of the reviewed changes')
          const empty = yield* Effect.flip(kernel.invoke(reviewsRequestChanges, { reviewId: first.id }))
          assert.strictEqual(empty._tag, 'ReviewInvalid', 'a request needs text or a comment')

          yield* kernel.invoke(reviewsComment, { reviewId: first.id, file: 'a.txt', line: 2, body: 'say TWO' })
          const requested = yield* kernel.invoke(reviewsRequestChanges, { reviewId: first.id, text: 'use uppercase' })
          assert.strictEqual(requested.status, 'changes-requested')
          assert.isTrue(requested.comments.every(comment => comment.delivered))

          const prompt = lastUserText(after[0] ?? { model: '', messages: [] })
          assert.include(prompt, 'use uppercase')
          assert.include(prompt, 'a.txt:2: say TWO', 'the line comment reached the agent with the request')

          const reviews = yield* kernel.invoke(reviewsList, { runId: held.runId })
          assert.deepStrictEqual(
            reviews.map(review => [review.round, review.status]),
            [
              [2, 'pending'],
              [1, 'changes-requested'],
            ],
          )
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'waiting', 'the second round holds it again')

          const second = yield* pendingReview(threadId)
          const rejected = yield* kernel.invoke(reviewsReject, { reviewId: second.id, reason: 'wrong approach' })
          assert.strictEqual(rejected.note, 'wrong approach')
          yield* untilState(held.runId, 'completed')
          const detail = yield* kernel.invoke(runsGet, { runId: held.runId })
          assert.deepInclude(detail.output, { stopReason: 'rejected' })
        }),
      )
    }),
  )

  live('a line comment rides the next message a person sends to the thread', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'human' },
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'b.txt', content: 'x\n' } }] }, { text: ['done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write b.txt')
          const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
          yield* untilState(held.runId, 'waiting')
          const review = yield* pendingReview(threadId)
          yield* kernel.invoke(reviewsComment, { reviewId: review.id, file: 'b.txt', line: 1, body: 'needs a header' })

          const sent = yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'also update the docs' }] })
          assert.isTrue(sent.parts.some(part => part._tag === 'Extension' && part.kind === reviewCommentsPartKind))
          assert.isTrue(sent.parts.some(part => part._tag === 'Text' && part.text.includes('b.txt:1: needs a header')))
          const updated = yield* kernel.invoke(reviewsGet, { reviewId: review.id })
          assert.isTrue(
            updated.comments.every(comment => comment.delivered),
            'delivered once',
          )

          const again = yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'thanks' }] })
          assert.lengthOf(again.parts, 1, 'a delivered comment is not sent twice')
          const page = yield* kernel.invoke(messagesList, { thread: threadId, limit: 500 })
          assert.isAtLeast(page.messages.length, 3)
        }),
      )
    }),
  )

  live('a reviewer agent with a hallucinated quote is refused; its verified verdict decides the review', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const reviewIdOf = (request: ModelRequest) => /reviewId "([^"]+)"/.exec(lastUserText(request))?.[1] ?? 'missing'
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'agent' },
          agentLoop: { agents: [{ id: 'reviewer', model: 'scripted/default', tools: ['reviews.submit', 'fs.read'], systemPrompt: 'Review.' }] },
          turns: [
            { toolCalls: [{ name: 'fs_write', params: { path: 'c.txt', content: 'alpha beta\n' } }] },
            { text: ['wrote c.txt'] },
            request => ({
              toolCalls: [
                {
                  name: 'reviews_submit',
                  params: {
                    reviewId: reviewIdOf(request),
                    decision: 'accept',
                    summary: 'fine',
                    comments: [{ file: 'c.txt', line: 1, quote: 'gamma', body: 'typo' }],
                  },
                },
              ],
            }),
            request => ({
              toolCalls: [
                {
                  name: 'reviews_submit',
                  params: {
                    reviewId: reviewIdOf(request),
                    decision: 'accept',
                    summary: 'fine',
                    comments: [{ file: 'c.txt', line: 1, quote: 'alpha beta', body: 'nice' }],
                  },
                },
              ],
            }),
            { text: ['submitted'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write c.txt')
          const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(held.state, 'waiting')
          yield* untilState(held.runId, 'completed')

          const [summary] = yield* kernel.invoke(reviewsList, { threadId })
          const review = yield* kernel.invoke(reviewsGet, { reviewId: summary?.id ?? '' })
          assert.strictEqual(review.status, 'accepted')
          assert.strictEqual(review.agentVerdict?.by, 'agent:reviewer')
          assert.deepStrictEqual(
            review.comments.map(comment => comment.quote),
            ['alpha beta'],
            'only the verified quote was recorded',
          )
          const reviewerThread = review.reviewer?.threadId ?? ''
          const refused = (yield* messagesOf(reviewerThread)).flatMap(message =>
            message.parts.flatMap(part => (part._tag === 'ToolResult' && part.isError ? [JSON.stringify(part.output)] : [])),
          )
          assert.lengthOf(refused, 1)
          assert.include(refused[0] ?? '', 'QuoteNotFound')
          assert.include(refused[0] ?? '', 'gamma')
        }),
      )
    }),
  )

  live("agent-then-human: the reviewer agent's accept parks the turn for a person, and an agent's decision is refused", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'agent-then-human' },
          agentLoop: { agents: [{ id: 'reviewer', model: 'scripted/default', tools: ['reviews.submit', 'fs.read'], systemPrompt: 'Review.' }] },
          turns: gateTurns({ file: 'd.txt', decide: () => ({ decision: 'accept', summary: 'looks good' }) }),
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write d.txt')
          const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(held.state, 'waiting', 'the reviewer decides nothing on its own: the turn parks')
          yield* untilState(held.runId, 'waiting')
          // The reviewer submits and stops on its own: its verdict is on the review, nobody decided it.
          yield* untilReviewerRunEnds(held.runId)

          const [summary] = yield* kernel.invoke(reviewsList, { threadId })
          const review = yield* kernel.invoke(reviewsGet, { reviewId: summary?.id ?? '' })
          assert.strictEqual(review.mode, 'agent-then-human')
          assert.strictEqual(review.status, 'pending', "the reviewer's accept waits for a person")
          assert.strictEqual(review.agentVerdict?.decision, 'accept')
          assert.strictEqual(review.agentVerdict?.by, 'agent:reviewer')
          assert.isNull(review.decidedBy, 'nobody decided it yet')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'waiting', 'and the turn is still held')

          // Every way to close a review is a person's: an agent asking for any of them is refused.
          for (const decision of [
            kernel.invoke(reviewsAccept, { reviewIds: [review.id] }),
            kernel.invoke(reviewsReject, { reviewId: review.id }),
            kernel.invoke(reviewsRequestChanges, { reviewId: review.id, text: 'looks fine' }),
          ]) {
            const denied = yield* Effect.flip(decision.pipe(asAgent(threadId)))
            assert.strictEqual(denied._tag, 'OperationDenied')
          }
          assert.strictEqual((yield* kernel.invoke(reviewsGet, { reviewId: review.id })).status, 'pending', 'a refused call changed nothing')

          const acceptedOutcome = (yield* kernel.invoke(reviewsAccept, { reviewIds: [review.id] })).outcomes[0]
          assert.strictEqual(acceptedOutcome?._tag, 'Accepted')
          if (acceptedOutcome?._tag !== 'Accepted') return yield* Effect.die('expected the review to be accepted')
          const accepted = acceptedOutcome.review
          assert.strictEqual(accepted.status, 'accepted')
          assert.strictEqual(accepted.decidedBy, 'local')
          assert.strictEqual(accepted.agentVerdict?.by, 'agent:reviewer', "the reviewer's verdict stays on the record")
          // A person's decision is what wakes the held turn; the notice about the reviewer's own thread then reopens it.
          yield* untilResumes(held.runId)
          assert.notStrictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).pendingWait?.event, `review:${review.id}`)
        }),
      )
    }),
  )

  live("agent-then-human: the reviewer agent's request for changes goes straight back to the agent", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'agent-then-human' },
          agentLoop: { agents: [{ id: 'reviewer', model: 'scripted/default', tools: ['reviews.submit', 'fs.read'], systemPrompt: 'Review.' }] },
          turns: gateTurns({
            file: 'e.txt',
            decide: round => (round === 1 ? { decision: 'request-changes', summary: 'split the file' } : { decision: 'accept', summary: 'good now' }),
          }),
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write e.txt')
          const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(held.state, 'waiting')
          yield* untilState(held.runId, 'waiting')
          // The changes request releases the turn at once: the agent answers it and a second round holds it again.
          yield* untilSecondPark(held.runId)

          const reviews = yield* kernel.invoke(reviewsList, { runId: held.runId })
          assert.deepStrictEqual(
            reviews.map(review => review.round),
            [2, 1],
          )
          const first = yield* kernel.invoke(reviewsGet, { reviewId: reviews.find(review => review.round === 1)?.id ?? '' })
          assert.strictEqual(first.mode, 'agent-then-human')
          assert.strictEqual(first.status, 'changes-requested', 'a request for changes decides without a person')
          assert.strictEqual(first.decidedBy, 'agent:reviewer')
          assert.strictEqual(first.note, 'split the file')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'waiting', 'the second round holds the turn')

          const texts = (yield* messagesOf(threadId)).flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
          assert.isTrue(
            texts.some(text => text.includes('requests changes: split the file')),
            'the request reached the agent as a message',
          )
        }),
      )
    }),
  )
})
