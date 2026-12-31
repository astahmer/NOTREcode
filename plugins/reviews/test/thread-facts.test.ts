import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsAtWork } from '@notrecode/threads/at-work'
import { type ThreadFacts, threadsCounts, threadsFacts, threadsFactsChanges, threadsPlacementFacts } from '@notrecode/threads/facts'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, type Scope, Stream } from 'effect'
import { type Review, reviewsAccept, reviewsList } from '../src/index.ts'
import { makeReviewStore } from '../src/store.ts'
import { reviewFacts } from '../src/thread-facts.ts'
import { scratch, session, startThread, untilState } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), 20_000)

const fact = (thread: string, over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  thread,
  unread: false,
  state: 'idle',
  activity: '',
  notified: 0,
  jobs: 0,
  backgroundJobs: 0,
  waitReason: '',
  subagents: 0,
  pinned: false,
  done: false,
  snoozedUntil: null,
  settled: false,
  parent: null,
  empty: false,
  host: '',
  waitingOn: '',
  inLine: false,
  resumesAt: null,
  wake: null,
  startedAt: null,
  endedAt: null,
  model: '',
  account: '',
  ...over,
})

const reads = (pending: ReadonlySet<string>, calls: Array<ReadonlyArray<string>>, fail = false) => ({
  pendingThreads: (threads: ReadonlyArray<string>) => {
    calls.push([...threads])
    return fail ? Effect.fail(new Error('the reviews store did not answer')) : Effect.succeed(pending)
  },
})

const review = (thread: string, status: Review['status']): Review => ({
  id: `run-${thread}-r1`,
  runId: `run-${thread}`,
  threadId: thread,
  agent: 'builder',
  project: null,
  mode: 'human',
  status,
  round: 1,
  createdAt: 1,
  decidedAt: null,
  decidedBy: null,
  note: null,
  summary: 'done',
  changes: { source: 'none', truncated: false, files: [] },
  commands: [],
  comments: [],
  reviewer: null,
  agentVerdict: null,
  integration: null,
})

describe('reviews in the thread facts', () => {
  it.effect('one grouped read for the page turns the rows with a pending review into waiting on review', () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = []
      const facts = [fact('a'), fact('b'), fact('c')]
      const next = yield* reviewFacts(facts, reads(new Set(['b']), calls))
      assert.deepStrictEqual(calls, [['a', 'b', 'c']])
      assert.deepStrictEqual(
        next.map(each => [each.thread, each.state, each.waitingOn]),
        [
          ['a', 'idle', ''],
          ['b', 'waiting', 'review'],
          ['c', 'idle', ''],
        ],
      )
    }),
  )

  it.effect('a turn already asking for an approval or a question keeps that, and nothing is read when every row already waits', () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = []
      const facts = [fact('a', { state: 'waiting', waitingOn: 'fs.write' }), fact('b', { state: 'waiting', waitingOn: 'question' })]
      const next = yield* reviewFacts(facts, reads(new Set(['a', 'b']), calls))
      assert.deepStrictEqual(calls, [])
      assert.deepStrictEqual(
        next.map(each => [each.thread, each.state, each.waitingOn]),
        [
          ['a', 'waiting', 'fs.write'],
          ['b', 'waiting', 'question'],
        ],
      )
    }),
  )

  it.effect('a failed read leaves the facts as they were', () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = []
      const facts = [fact('a'), fact('b')]
      const next = yield* reviewFacts(facts, reads(new Set(), calls, true))
      assert.deepStrictEqual(next, facts)
      assert.deepStrictEqual(calls, [['a', 'b']])
    }),
  )

  it.effect('only a pending review counts: reviewing and decided ones leave their thread alone', () =>
    Effect.gen(function* () {
      const store = yield* makeReviewStore
      yield* store.save(review('t1', 'pending'))
      yield* store.save(review('t2', 'reviewing'))
      yield* store.save(review('t3', 'accepted'))
      assert.deepStrictEqual([...(yield* store.pendingThreads(['t1', 't2', 't3']))], ['t1'])
      assert.deepStrictEqual([...(yield* store.pendingThreads(['t2', 't3']))], [])
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )

  live('a gated run waits on the review in the row, the counts and the bar until the person accepts it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'human' },
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'note.md', content: 'hello\n' } }] }, { text: ['wrote note.md'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const events = yield* Effect.forkScoped(kernel.stream(threadsFactsChanges, {}).pipe(Stream.take(2), Stream.runCollect))
          yield* Effect.yieldNow
          const threadId = yield* startThread('write note.md')
          const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(held.state, 'waiting')
          yield* untilState(held.runId, 'waiting')

          const factOf = Effect.map(kernel.invoke(threadsFacts, { threads: [threadId] }), ({ facts }) => facts[0])
          assert.deepInclude(yield* factOf, { state: 'waiting', waitingOn: 'review' })
          const placed = (yield* kernel.invoke(threadsPlacementFacts, { threads: [threadId] })).facts[0]
          assert.deepInclude(placed, { state: 'waiting', waitingOn: 'review' })
          assert.strictEqual((yield* kernel.invoke(threadsCounts, {})).sections['needs-you'], 1)
          const atWork = yield* kernel.invoke(threadsAtWork, {})
          assert.deepStrictEqual(
            atWork.groups.map(group => [group.title, group.rows.map(row => row.detail)]),
            [['Needs you', ['Ready for your review']]],
          )

          const [summary] = yield* kernel.invoke(reviewsList, { threadId, status: 'pending' })
          if (summary === undefined) return yield* Effect.die('no pending review listed')
          yield* kernel.invoke(reviewsAccept, { reviewIds: [summary.id] })
          yield* untilState(held.runId, 'completed')

          const after = yield* factOf
          assert.strictEqual(after?.state, 'idle')
          assert.strictEqual(after?.waitingOn, '')
          assert.strictEqual((yield* kernel.invoke(threadsCounts, {})).sections['needs-you'], 0)
          const seen = [...(yield* Fiber.join(events))]
          assert.deepStrictEqual(
            seen.map(event => event.threadId),
            [threadId, threadId],
          )
        }).pipe(Effect.scoped),
      )
    }),
  )

  live('with the reviews plugin off nothing waits on a review and the list still reads facts', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, reviews: false, turns: [{ text: ['all done'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('say hi')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')
          const { facts } = yield* kernel.invoke(threadsFacts, { threads: [threadId] })
          assert.deepInclude(facts[0], { state: 'idle', waitingOn: '' })
          assert.strictEqual((yield* kernel.invoke(threadsCounts, {})).sections['needs-you'], 0)
        }),
      )
    }),
  )
})
