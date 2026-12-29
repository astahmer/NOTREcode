import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { ThreadBands } from '@notrecode/runtime-contracts/thread-bands'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate, threadsLink } from '@notrecode/threads/contracts'
import { Effect, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { questionOperations, questionsAsk, questionsList, questionsWaiting } from '../src/question-contracts.ts'
import { questionContributions } from '../src/questions.ts'
import { waitingParts } from '../src/ui/question-waiting.ts'
import { waitingBand } from '../src/ui-metadata.ts'

/**
 * `questions.waiting`, the count the Status row draws (owner 2026-12-29: nine waited in other threads and could not be
 * found): this thread's questions and visual reviews, its subagents' passed up to it included, and apart the other
 * threads', never cut to a page.
 */

const alice = human('alice')
const database = temporaryDatabase('questions-waiting.db')

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const questionsUnderTest = definePlugin({
  id: 'agent-loop',
  version: '0.0.0',
  operations: questionOperations,
  setup: questionContributions({ pollMillis: 10 }),
})

const agentIn = (thread: string, runId: string): Invocation => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

const withQuestions = <A, E>(body: (kernel: KernelShape) => Effect.Effect<A, E, Scope.Scope | SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([exposureBase, uiHostPlugin(), threadsPlugin, runsPlugin(), questionsUnderTest])
    return yield* body(kernel)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

const createThread = (kernel: KernelShape, title: string) => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(alice))

/** An agent asks in `thread` and waits; returns once the question is stored. */
const ask = (kernel: KernelShape, thread: string, question: string) =>
  Effect.gen(function* () {
    const before = (yield* kernel.invoke(questionsList, { status: 'open', limit: 200 }).pipe(withInvocation(alice))).length
    yield* kernel
      .invoke(questionsAsk, { questions: [{ question, options: [{ label: 'Yes' }, { label: 'No' }] }] })
      .pipe(withInvocation(agentIn(thread, `run-${question}`)), Effect.forkScoped)
    yield* kernel.invoke(questionsList, { status: 'open', limit: 200 }).pipe(withInvocation(alice), Effect.repeat({ until: listed => listed.length > before }))
  })

/** Rows stored as the store writes them, for counts no ask flow needs to reach: reviews, many rows, another person's. */
const stored = (rows: ReadonlyArray<{ readonly id: string; readonly thread: string; readonly recipient?: string; readonly question: object }>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* Effect.forEach(
      rows,
      row =>
        sql`INSERT INTO inbox_questions (id, call_key, recipient, thread_id, relay_thread_id, status, created_at, question)
          VALUES (${row.id}, ${`key-${row.id}`}, ${row.recipient ?? alice.participant.id}, ${row.thread}, NULL, 'open', 1000, ${JSON.stringify(row.question)})`,
      { discard: true },
    )
  })

const review = { question: 'Look at the row', review: { changes: [] } }

describe('questions.waiting', () => {
  it.live("counts this thread's questions, its subagents' and reviews here, and the other threads' apart, past a hundred", () =>
    withQuestions(kernel =>
      Effect.gen(function* () {
        const here = yield* createThread(kernel, 'Here')
        const child = yield* createThread(kernel, 'Subagent')
        const other = yield* createThread(kernel, 'Other')
        yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: here.id, kind: 'delegation' }).pipe(withInvocation(alice))

        assert.deepStrictEqual(yield* kernel.invoke(questionsWaiting, { threadId: here.id }).pipe(withInvocation(alice)), {
          here: { questions: 0, reviews: 0 },
          elsewhere: { questions: 0, reviews: 0, total: 0, threads: 0 },
        })

        yield* ask(kernel, here.id, 'Ship it?')
        yield* ask(kernel, child.id, 'Which name?')
        yield* ask(kernel, other.id, 'Keep the old one?')
        yield* stored([
          { id: 'review-here', thread: here.id, question: review },
          { id: 'review-other', thread: other.id, question: review },
          // Past a page of a hundred: the count is SQL, not the rows read.
          ...Array.from({ length: 150 }, (_, n) => ({ id: `far-${String(n)}`, thread: 'thread-far', question: { question: `Far ${String(n)}` } })),
          // Waits on another person: not counted for alice.
          { id: 'bob-1', thread: here.id, recipient: 'bob', question: { question: 'For bob' } },
          // An agent holds it to answer itself: not waiting on the person.
          { id: 'held-1', thread: here.id, question: { question: 'Held', heldBy: { threadId: here.id, until: 9_999_999_999_999 } } },
        ])

        const counts = yield* kernel.invoke(questionsWaiting, { threadId: here.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(counts, {
          here: { questions: 2, reviews: 1 },
          elsewhere: { questions: 151, reviews: 1, total: 152, threads: 2 },
        })
        assert.deepStrictEqual(waitingParts(counts), [
          { panel: 'questions', text: '2 questions' },
          { panel: 'reviews', text: '1 visual review' },
          { panel: 'elsewhere', text: '152 in 2 other threads' },
        ])

        // Seen from the other thread, the first thread's are the other ones.
        assert.deepStrictEqual(yield* kernel.invoke(questionsWaiting, { threadId: other.id }).pipe(withInvocation(alice)), {
          here: { questions: 1, reviews: 1 },
          elsewhere: { questions: 152, reviews: 1, total: 153, threads: 2 },
        })
      }),
    ),
  )

  it('says nothing when nothing waits, and one other thread in words', () => {
    assert.deepStrictEqual(waitingParts({ here: { questions: 0, reviews: 0 }, elsewhere: { questions: 0, reviews: 0, total: 0, threads: 0 } }), [])
    assert.deepStrictEqual(waitingParts({ here: { questions: 0, reviews: 0 }, elsewhere: { questions: 1, reviews: 0, total: 1, threads: 1 } }), [
      { panel: 'elsewhere', text: '1 in another thread' },
    ])
    assert.deepStrictEqual(waitingParts({ here: { questions: 0, reviews: 0 }, elsewhere: { questions: 2, reviews: 0, total: 2, threads: 0 } }), [
      { panel: 'elsewhere', text: '2 outside a thread' },
    ])
  })

  it("says on the folded line what waits in other threads alone, this thread's own being the questions band's", () => {
    const line = (here: number, total: number, threads: number) =>
      ThreadBands.view(waitingBand, { here: { questions: here, reviews: 0 }, elsewhere: { questions: total, reviews: 0, total, threads } })
    assert.isNull(line(2, 0, 0), "this thread's questions are said by the questions band")
    assert.deepInclude(line(0, 152, 2), { state: 'needs', text: '152 to answer in 2 other threads', count: 152, foldedOnly: true })
    assert.deepInclude(line(0, 1, 1), { text: '1 to answer in 1 other thread' })
    assert.deepInclude(line(0, 3, 0), { text: '3 to answer outside a thread' })
  })
})
