import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { makeInboxPlugin } from '@notrecode/inbox'
import { inboxList } from '@notrecode/inbox/contracts'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { contribute } from '@notrecode/kernel/contribution'
import { Deferred, Effect, Fiber, Queue, type Scope, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  AskedForCall,
  QuestionStored,
  questionOperations,
  questionsAnswer,
  questionsAsk,
  questionsBatch,
  questionsGet,
  questionsList,
  questionsWithdraw,
  type QuestionsOptions,
} from '../src/question-contracts.ts'
import { questionNotificationKinds } from '../src/notification.ts'
import { AskedHavingRead, questionContributions } from '../src/questions.ts'

/**
 * One `questions.ask` call that asks several questions: each question is its own record under one batch, the call waits
 * for all of them, and the timeline reads the whole batch by call id (`questions.batch`) to draw one form.
 */

const alice = human('alice')

const database = temporaryDatabase('questions-batch.db')

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const questionsUnderTest = (options: QuestionsOptions) =>
  definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions(options) })

const agentIn = (thread: string, runId: string): Invocation => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

const withQuestions = <A, E>(options: QuestionsOptions, body: (kernel: KernelShape) => Effect.Effect<A, E, Scope.Scope | SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([
      exposureBase,
      uiHostPlugin(),
      threadsPlugin,
      runsPlugin(),
      makeInboxPlugin({ notificationKinds: [...questionNotificationKinds] }),
      questionsUnderTest(options),
    ])
    return yield* body(kernel)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

const createThread = (kernel: KernelShape) => kernel.invoke(threadsCreate, { title: 'Batch questions' }).pipe(withInvocation(alice))

/** Waits until every asked question is stored, oldest first. */
const pendingBatch = (kernel: KernelShape, count: number) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's inserts, yielding between reads
    while (true) {
      const listed = yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))
      if (listed.length >= count) return listed.toSorted((left, right) => (left.batch?.index ?? 0) - (right.batch?.index ?? 0))
      yield* Effect.yieldNow
    }
  })

describe('questions.ask with several questions', () => {
  it.live('asks one batch of questions, waits for all answers, and returns every answer in ask order', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        yield* kernel
          .invoke(messagesSend, {
            thread: thread.id,
            parts: [
              {
                _tag: 'ToolCall',
                callId: 'call-batch',
                tool: questionsAsk.id,
                input: { questions: [{ question: 'Which database?' }, { question: 'Which runtime?' }] },
              },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-batch')))
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Which database?', header: 'Database', options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
              { question: 'Which runtime?', header: 'Runtime', options: [{ label: 'Node' }, { label: 'Bun' }], allowCustom: true },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-batch')), Effect.forkScoped)
        const pending = yield* pendingBatch(kernel, 2)
        const [first, second] = pending
        assert.isDefined(first)
        assert.isDefined(second)
        assert.deepStrictEqual([first.batch?.index, first.batch?.total, second.batch?.index, second.batch?.total], [0, 2, 1, 2])
        assert.strictEqual(first.batch?.id, second.batch?.id, 'one batch id groups both rows')
        assert.strictEqual(first.id, first.batch?.id, 'the first question id is the batch id')
        assert.strictEqual(first.header, 'Database')
        assert.deepStrictEqual([first.question, second.question], ['Which database?', 'Which runtime?'])

        // One inbox row for the whole batch, still open after only one question is answered.
        const inbox = yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          inbox.items.map(item => item.title),
          ['Which database?'],
        )
        assert.strictEqual(inbox.items[0]?.resolvedAt ?? null, null)

        // The timeline reads the whole batch by call id, in the order the call asked them.
        const batch = yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId: 'call-batch' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          batch.map(question => question.question),
          ['Which database?', 'Which runtime?'],
        )
        assert.strictEqual((yield* kernel.invoke(questionsGet, { threadId: thread.id, callId: 'call-batch' }).pipe(withInvocation(alice))).id, first.id)

        yield* kernel.invoke(questionsAnswer, { id: first.id, selected: ['SQLite'] }).pipe(withInvocation(alice))
        assert.isUndefined(asking.pollUnsafe(), 'the call still waits on the second question')
        yield* kernel.invoke(questionsAnswer, { id: second.id, custom: 'deno' }).pipe(withInvocation(alice))
        const outcome = yield* Fiber.join(asking)
        assert.strictEqual(outcome.status, 'answered')
        assert.deepStrictEqual(
          outcome.answers.map(answer => [answer.question, answer.status, answer.selected, answer.custom]),
          [
            ['Which database?', 'answered', ['SQLite'], null],
            ['Which runtime?', 'answered', [], 'deno'],
          ],
        )
        assert.include(outcome.note, '2 of 2')
        assert.include(outcome.note, 'Which database? → SQLite')
        assert.include(outcome.note, 'Which runtime? → “deno”')

        const closed = (yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))).items.find(item => item.title === 'Which database?')
        assert.isTrue(closed === undefined || (closed.resolvedAt ?? null) !== null, 'the one inbox row closes once the batch settled')

        const settled = yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId: 'call-batch' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          settled.map(question => [question.status, question.answer?.selected ?? [], question.answer?.custom ?? null]),
          [
            ['answered', ['SQLite'], null],
            ['answered', [], 'deno'],
          ],
        )

        // A resumed call finds its batch by run, thread and question texts instead of asking twice.
        const again = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Which database?' }, { question: 'Which runtime?' }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-batch')))
        assert.deepStrictEqual([again.answers.length, again.status], [2, 'answered'])
        const messages = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages
        assert.strictEqual(messages.length, 1, 'answering posts nothing extra into the thread: the call result carries the answers')
      }),
    ),
  )

  it.live('a question of a long thread is never seen before its inbox row and the place it was asked', () =>
    withQuestions({ defaultTimeoutSeconds: 120, sweepMillis: 60_000 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const say = (parts: (typeof messagesSend.input.Type)['parts']) =>
          kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(agentIn(thread.id, 'run-long')))
        // The page the ask looks for its tool call in holds 50 messages: more than one step reads.
        yield* say([{ _tag: 'ToolCall', callId: 'call-long', tool: questionsAsk.id, input: { questions: [{ question: 'Which database?' }] } }])
        yield* Effect.forEach(
          Array.from({ length: 48 }, (_, index) => index),
          index => say([{ _tag: 'Text', text: `line ${index}` }]),
          { discard: true },
        )
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Which database?' }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-long')), Effect.forkScoped)
        yield* pendingBatch(kernel, 1)
        const inbox = yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          inbox.items.map(item => item.title),
          ['Which database?'],
        )
        const asked = yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId: 'call-long' }).pipe(withInvocation(alice))
        assert.lengthOf(asked, 1)
        yield* Fiber.interrupt(asking)
      }),
    ),
  )

  it.live('an ask without a tool-call message posts its own anchored timeline row and closes it once answered', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Ship on Friday?', header: 'Release', options: [{ label: 'Yes' }, { label: 'No' }] },
              { question: 'Which runtime?', options: [{ label: 'Node' }] },
            ],
          })
          .pipe(Effect.provideService(AskedHavingRead, 7), withInvocation(agentIn(thread.id, 'run-row')), Effect.forkScoped)
        const pending = yield* pendingBatch(kernel, 2)
        const batchId = pending[0]?.batch?.id ?? ''
        const callId = `question:${batchId}`
        // The row is posted after the rows exist: the card can read the whole batch as soon as it sees the call.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the ask's own message insert
        let opened = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages
        while (!opened.some(message => message.parts.some(part => part._tag === 'ToolCall' && part.callId === callId))) {
          yield* Effect.yieldNow
          opened = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages
        }
        const call = opened.flatMap(message => message.parts).find(part => part._tag === 'ToolCall' && part.callId === callId)
        assert.include(call ?? {}, { tool: questionsAsk.id })
        const batch = yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          batch.map(question => question.question),
          ['Ship on Friday?', 'Which runtime?'],
        )
        yield* kernel.invoke(questionsAnswer, { id: pending[0]?.id ?? '', selected: ['Yes'] }).pipe(withInvocation(alice))
        yield* kernel.invoke(questionsAnswer, { id: pending[1]?.id ?? '', selected: ['Node'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
        const after = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages
        const result = after.flatMap(message => message.parts).find(part => part._tag === 'ToolResult' && part.callId === callId)
        assert.include(result ?? {}, { isError: false })
        assert.deepStrictEqual(
          after.flatMap(message => message.parts).filter(part => part._tag === 'Extension' && part.kind === 'agent.step'),
          [7, 0].map(promptThrough => ({ _tag: 'Extension' as const, kind: 'agent.step', data: { promptThrough } })),
          'the call answers what its turn had read, the answer nothing',
        )
      }),
    ),
  )

  it.live('an ask the next server repeats closes its timeline row with the answer, once', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const parts = Effect.map(kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice)), page =>
          page.messages.flatMap(message => message.parts),
        )
        const ask = kernel
          .invoke(questionsAsk, { questions: [{ question: 'Ship on Friday?', options: [{ label: 'Yes' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-again')))
        const first = yield* Effect.forkScoped(ask)
        const [question] = yield* pendingBatch(kernel, 1)
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the ask's own message insert
        while (!(yield* parts).some(part => part._tag === 'ToolCall')) yield* Effect.yieldNow
        yield* Fiber.interrupt(first)
        const again = yield* Effect.forkScoped(ask)
        const twin = yield* Effect.forkScoped(ask)
        yield* kernel.invoke(questionsAnswer, { id: question?.id ?? '', selected: ['Yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(again)
        yield* Fiber.join(twin)
        yield* ask
        const closed = (yield* parts).flatMap(part => (part._tag === 'ToolResult' ? [part.output] : []))
        assert.lengthOf(closed, 1, 'the dropped call leaves the row open')
        assert.include(closed[0] ?? {}, { status: 'answered' })
      }),
    ),
  )

  it.live('an ask whose server died before its row was posted gets the row from the next one, once', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const parts = Effect.map(kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice)), page =>
          page.messages.flatMap(message => message.parts),
        )
        const ask = kernel
          .invoke(questionsAsk, { questions: [{ question: 'Ship on Friday?', options: [{ label: 'Yes' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-died')))
        const stored = yield* Deferred.make<void>()
        const died = yield* ask.pipe(
          Effect.provideService(QuestionStored, () => Effect.andThen(Deferred.succeed(stored, undefined), Effect.never)),
          Effect.forkScoped,
        )
        yield* Deferred.await(stored)
        yield* Fiber.interrupt(died)
        assert.deepStrictEqual(yield* parts, [])
        const [question] = yield* pendingBatch(kernel, 1)
        yield* kernel.invoke(questionsAnswer, { id: question?.id ?? '', selected: ['Yes'] }).pipe(withInvocation(alice))
        yield* ask
        yield* ask
        assert.deepStrictEqual(
          (yield* parts).map(part => part._tag),
          ['Extension', 'ToolCall', 'Extension', 'ToolResult'],
        )
      }),
    ),
  )

  // Stored, and its row not posted yet: what another server's list shows, and a person can settle, at once.
  const beforeItsRow = (
    status: 'answered' | 'withdrawn' | 'expired',
    settledBy: (kernel: KernelShape, id: string) => Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
  ) =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const sql = yield* SqlClient.SqlClient
        const settle = (id: string) => settledBy(kernel, id).pipe(withInvocation(alice), Effect.provideService(SqlClient.SqlClient, sql))
        const outcome = yield* kernel.invoke(questionsAsk, { questions: [{ question: 'Ship on Friday?', options: [{ label: 'Yes' }, { label: 'No' }] }] }).pipe(
          Effect.provideService(QuestionStored, question => settle(question.id).pipe(Effect.orDie, Effect.asVoid)),
          withInvocation(agentIn(thread.id, 'run-quick')),
        )
        assert.strictEqual(outcome.status, status)
        // Again, now that the row is closed: settled once, whatever comes later.
        yield* Effect.ignore(settle(outcome.questionId))
        const { messages } = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))
        const parts = messages.flatMap(message => message.parts)
        assert.deepStrictEqual(
          parts.map(part => part._tag),
          ['Extension', 'ToolCall', 'Extension', 'ToolResult'],
        )
        const closed = parts.flatMap(part => (part._tag === 'ToolResult' ? [part.output] : []))
        assert.deepInclude(closed[0] ?? {}, { status, selected: status === 'answered' ? ['Yes'] : [] })
      }),
    )
  const answerWith = (kernel: KernelShape, id: string, label: string) => kernel.invoke(questionsAnswer, { id, selected: [label] })

  it.live('an answer given before the ask shows its row is in the thread, once', () => beforeItsRow('answered', (kernel, id) => answerWith(kernel, id, 'Yes')))

  it.live('two answers given before the ask shows its row leave the first one in the thread, once', () =>
    beforeItsRow('answered', (kernel, id) =>
      Effect.gen(function* () {
        yield* answerWith(kernel, id, 'Yes')
        yield* answerWith(kernel, id, 'Yes')
        const refused = yield* Effect.flip(answerWith(kernel, id, 'No'))
        assert.strictEqual(refused._tag, 'QuestionRefused')
      }),
    ),
  )

  it.live('a question withdrawn before the ask shows its row closes that row, once', () =>
    beforeItsRow('withdrawn', (kernel, id) => kernel.invoke(questionsWithdraw, { id })),
  )

  it.live('a question another server timed out before the ask shows its row closes that row, once', () =>
    beforeItsRow('expired', (_kernel, id) =>
      Effect.flatMap(
        Effect.service(SqlClient.SqlClient),
        // A server never times out a question its own call still asks, so only another one's write can come here.
        sql => sql`UPDATE inbox_questions SET status = 'expired', question = json_set(question, '$.status', 'expired') WHERE id = ${id} AND status = 'open'`,
      ),
    ),
  )

  it.live('a form whose call stopped closes its timeline row when its last question is withdrawn', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const parts = Effect.map(kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice)), page =>
          page.messages.flatMap(message => message.parts),
        )
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'First?' }, { question: 'Second?' }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-stopped')), Effect.forkScoped)
        const [first, second] = yield* pendingBatch(kernel, 2)
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the ask's own message insert
        while (!(yield* parts).some(part => part._tag === 'ToolCall')) yield* Effect.yieldNow
        yield* Fiber.interrupt(asking)
        assert.isFalse((yield* parts).some(part => part._tag === 'ToolResult'))
        yield* kernel.invoke(questionsWithdraw, { id: first?.id ?? '' }).pipe(withInvocation(alice))
        assert.isFalse(
          (yield* parts).some(part => part._tag === 'ToolResult'),
          'the row stays open for the question that is left',
        )
        yield* kernel.invoke(questionsWithdraw, { id: second?.id ?? '' }).pipe(withInvocation(alice))
        const closed = (yield* parts).flatMap(part => (part._tag === 'ToolResult' ? [part.output] : []))
        assert.lengthOf(closed, 1)
        assert.include(closed[0] ?? {}, { status: 'withdrawn' })
      }),
    ),
  )

  it.live('a Claude Code AskUserQuestion tool row carries the batch and the ask adds no second row', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        yield* kernel
          .invoke(messagesSend, {
            thread: thread.id,
            parts: [
              {
                _tag: 'ToolCall',
                callId: 'toolu_ask',
                tool: 'AskUserQuestion',
                input: { questions: [{ question: 'Which database?' }, { question: 'Which runtime?' }] },
              },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-claude')))
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Which database?', options: [{ label: 'SQLite' }] },
              { question: 'Which runtime?', options: [{ label: 'Node' }] },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-claude')), Effect.forkScoped)
        const pending = yield* pendingBatch(kernel, 2)
        const batch = yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId: 'toolu_ask' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          batch.map(question => question.id),
          pending.map(question => question.id),
          'the Claude Code tool row anchors the stored batch',
        )
        const calls = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages.flatMap(message =>
          message.parts.filter(part => part._tag === 'ToolCall'),
        )
        assert.strictEqual(calls.length, 1, 'the AskUserQuestion row is the one row the timeline shows')
        yield* kernel.invoke(questionsAnswer, { id: pending[0]?.id ?? '', selected: ['SQLite'] }).pipe(withInvocation(alice))
        yield* kernel.invoke(questionsAnswer, { id: pending[1]?.id ?? '', selected: ['Node'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
      }),
    ),
  )

  it.live('a Claude Code AskUserQuestion row posted after the ask finds the questions asked for its call id', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        // The bridge names one question `<agent> asks: …`, and Claude Code may print its tool row after the permission
        // request that asked: neither the row's text nor an anchor taken at ask time can find the question, its call id can.
        for (const [callId, asked, shown] of [
          ['toolu_single', ['claude asks: Which database?'], ['Which database?']],
          ['toolu_batch', ['Which cache?', 'Which queue?'], ['Which cache?', 'Which queue?']],
        ] as const) {
          const thread = yield* createThread(kernel)
          const asking = yield* kernel
            .invoke(questionsAsk, { questions: asked.map(question => ({ question, options: [{ label: 'A' }] })), threadId: thread.id })
            .pipe(Effect.provideService(AskedForCall, callId), withInvocation(agentIn(thread.id, 'run-claude')), Effect.forkScoped)
          const pending = (yield* pendingBatch(kernel, asked.length)).filter(question => question.threadId === thread.id)
          yield* kernel
            .invoke(messagesSend, {
              thread: thread.id,
              parts: [{ _tag: 'ToolCall', callId, tool: 'AskUserQuestion', input: { questions: shown.map(question => ({ question })) } }],
            })
            .pipe(withInvocation(agentIn(thread.id, 'run-claude')))
          const batch = yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId }).pipe(withInvocation(alice))
          assert.deepStrictEqual(
            batch.map(question => question.question),
            [...asked],
            `the ${callId} row reads the questions asked for it`,
          )
          for (const question of pending) yield* kernel.invoke(questionsAnswer, { id: question.id, selected: ['A'] }).pipe(withInvocation(alice))
          yield* Fiber.join(asking)
        }
      }),
    ),
  )

  it.live('two questions of one batch with the same prompt keep each other open', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Which one?', options: [{ label: 'First' }] },
              { question: 'Which one?', options: [{ label: 'Second' }] },
            ],
          })
          .pipe(withInvocation(agentIn('t-same', 'run-same')), Effect.forkScoped)
        const pending = yield* pendingBatch(kernel, 2)
        yield* kernel.invoke(questionsAnswer, { id: pending[0]?.id ?? '', selected: ['First'] }).pipe(withInvocation(alice))
        const after = (yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice))).toSorted(
          (left, right) => (left.batch?.index ?? 0) - (right.batch?.index ?? 0),
        )
        assert.deepStrictEqual(
          after.map(question => question.status),
          ['open'],
          'answering one question of the batch leaves its same-prompt sibling open',
        )
        yield* kernel.invoke(questionsAnswer, { id: after[0]?.id ?? '', selected: ['Second'] }).pipe(withInvocation(alice))
        const outcome = yield* Fiber.join(asking)
        assert.deepStrictEqual(
          outcome.answers.map(answer => answer.selected),
          [['First'], ['Second']],
        )
      }),
    ),
  )

  it.live('a batch skipped question by question returns skipped with a note that says none should be asked again', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Ship today?', options: [{ label: 'Yes' }, { label: 'No' }] },
              { question: 'Tag the release?', options: [{ label: 'Yes' }, { label: 'No' }] },
            ],
          })
          .pipe(withInvocation(agentIn('t-batch', 'run-skip')), Effect.forkScoped)
        const [first, second] = yield* pendingBatch(kernel, 2)
        yield* kernel.invoke(questionsAnswer, { id: first?.id ?? '' }).pipe(withInvocation(alice))
        yield* kernel.invoke(questionsAnswer, { id: second?.id ?? '' }).pipe(withInvocation(alice))
        const outcome = yield* Fiber.join(asking)
        assert.strictEqual(outcome.status, 'skipped')
        assert.strictEqual(outcome.note, 'The person skipped the questions: continue without them and do not ask again.')
        assert.deepStrictEqual(
          outcome.answers.map(answer => answer.status),
          ['skipped', 'skipped'],
        )
      }),
    ),
  )

  it.live('a partly answered batch lists each question with its answer or withdrawn, and keeps the answer given', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Which database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
              { question: 'Which runtime?', options: [{ label: 'Node' }, { label: 'Bun' }] },
              { question: 'Which cache?', options: [{ label: 'Memory' }, { label: 'Disk' }] },
            ],
          })
          .pipe(withInvocation(agentIn('t-partial', 'run-partial')), Effect.forkScoped)
        const [first, second, third] = yield* pendingBatch(kernel, 3)
        yield* kernel.invoke(questionsAnswer, { id: first?.id ?? '', selected: ['SQLite'] }).pipe(withInvocation(alice))
        // One withdrawal closes one question: the call returns once the last open one is gone, and the answer given stays.
        for (const left of [second, third])
          yield* kernel.invoke(questionsWithdraw, { id: left?.id ?? '' }).pipe(withInvocation(agentIn('t-partial', 'run-partial')))
        const outcome = yield* Fiber.join(asking)
        assert.strictEqual(outcome.status, 'answered')
        assert.deepStrictEqual(
          outcome.answers.map(answer => [answer.question, answer.status, answer.selected, answer.custom]),
          [
            ['Which database?', 'answered', ['SQLite'], null],
            ['Which runtime?', 'withdrawn', [], null],
            ['Which cache?', 'withdrawn', [], null],
          ],
        )
        assert.include(outcome.note, '1 of 3')
        assert.include(outcome.note, 'Which database? → SQLite')
        assert.include(outcome.note, 'Which runtime? → withdrawn')
        assert.include(outcome.note, 'Which cache? → withdrawn')
      }),
    ),
  )

  it.live('withdrawing one question of a form of three leaves the other two open, and both can still be answered', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const as = agentIn(thread.id, 'run-withdraw-detached')
        yield* kernel
          .invoke(questionsAsk, {
            wait: false,
            questions: ['First?', 'Second?', 'Third?'].map(question => ({ question, options: [{ label: 'Yes' }] })),
          })
          .pipe(withInvocation(as))
        const [first, second, third] = yield* pendingBatch(kernel, 3)
        const withdrawn = yield* kernel.invoke(questionsWithdraw, { id: second?.id ?? '' }).pipe(withInvocation(as))
        assert.deepStrictEqual([withdrawn.id, withdrawn.status], [second?.id, 'withdrawn'])
        const open = yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(open.map(question => question.question).toSorted(), ['First?', 'Third?'])
        for (const left of [first, third]) {
          const answered = yield* kernel.invoke(questionsAnswer, { id: left?.id ?? '', selected: ['Yes'] }).pipe(withInvocation(alice))
          assert.strictEqual(answered.status, 'answered')
        }
      }),
    ),
  )

  it.live('a call that waits keeps waiting for what is left of its form, and says which question was withdrawn', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const as = agentIn('t-withdraw', 'run-withdraw')
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: ['First?', 'Second?'].map(question => ({ question, options: [{ label: 'Yes' }] })) })
          .pipe(withInvocation(as), Effect.forkScoped)
        const [first, second] = yield* pendingBatch(kernel, 2)
        yield* kernel.invoke(questionsWithdraw, { id: first?.id ?? '' }).pipe(withInvocation(as))
        // An empty answer is the person's Skip: what the call says follows the question that was left, not the withdrawn one.
        yield* kernel.invoke(questionsAnswer, { id: second?.id ?? '', selected: [] }).pipe(withInvocation(alice))
        const outcome = yield* Fiber.join(asking)
        assert.strictEqual(outcome.status, 'skipped')
        assert.deepStrictEqual(
          outcome.answers.map(answer => answer.status),
          ['withdrawn', 'skipped'],
        )
      }),
    ),
  )

  it.live('withdrawing the last open question of a form returns the waiting call as withdrawn', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const as = agentIn('t-withdraw-all', 'run-withdraw-all')
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: ['First?', 'Second?'].map(question => ({ question, options: [{ label: 'Yes' }] })) })
          .pipe(withInvocation(as), Effect.forkScoped)
        for (const question of yield* pendingBatch(kernel, 2)) yield* kernel.invoke(questionsWithdraw, { id: question.id }).pipe(withInvocation(as))
        const outcome = yield* Fiber.join(asking)
        assert.strictEqual(outcome.status, 'withdrawn')
        assert.deepStrictEqual(yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice)), [])
      }),
    ),
  )

  it.live('a call that waits rests after a part of its form is answered, instead of reading its questions without a pause', () =>
    withQuestions({ pollMillis: 60_000 }, kernel =>
      Effect.gen(function* () {
        let reads = 0
        const counting = Tracer.make({
          span: options => {
            reads += 1
            return new Tracer.NativeSpan(options)
          },
        })
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: ['First?', 'Second?'].map(question => ({ question, options: [{ label: 'Yes' }] })) })
          .pipe(withInvocation(agentIn('t-rest', 'run-rest')), Effect.withTracer(counting), Effect.forkScoped)
        const [first, second] = yield* pendingBatch(kernel, 2)
        yield* kernel.invoke(questionsAnswer, { id: first?.id ?? '', selected: ['Yes'] }).pipe(withInvocation(alice))
        // The person thinks about the second one: other work goes on, and the waiting call has its turns in between.
        const others = Effect.repeat(kernel.invoke(questionsList, {}).pipe(withInvocation(alice)), { times: 50 })
        yield* others
        assert.isAbove(reads, 0, 'the call’s own reads are counted')
        reads = 0
        yield* others
        assert.strictEqual(reads, 0, 'a call that rests reads nothing')
        yield* kernel.invoke(questionsAnswer, { id: second?.id ?? '', selected: ['Yes'] }).pipe(withInvocation(alice))
        assert.strictEqual((yield* Fiber.join(asking)).status, 'answered')
      }),
    ),
  )

  const waitingForm = (kernel: KernelShape, texts: ReadonlyArray<string>, run: string) =>
    kernel.invoke(questionsAsk, { questions: texts.map(question => ({ question, options: [{ label: 'Yes' }] })) }).pipe(withInvocation(agentIn('t-wait', run)))

  // Measured 2026-12-25: 30 reads in 30 s for one question, 90 for a form of three, 88 for three calls.
  it.live('one read serves every waiting call, however many questions they wait on', () =>
    Effect.gen(function* () {
      const reads: Array<string> = []
      const looks = yield* Queue.unbounded<void>()
      const counting = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            attribute(key, value)
            if (key !== 'db.query.text' || !String(value).includes('FROM inbox_questions WHERE')) return
            reads.push(String(value))
            if (String(value).includes('SELECT id, question')) Queue.offerUnsafe(looks, undefined)
          }
          return span
        },
      })
      yield* withQuestions({ pollMillis: 10, sweepMillis: 600_000 }, kernel =>
        Effect.gen(function* () {
          yield* Effect.forkScoped(waitingForm(kernel, ['First?', 'Second?', 'Third?'], 'run-form'))
          yield* Effect.forkScoped(waitingForm(kernel, ['Fourth?'], 'run-one'))
          yield* pendingBatch(kernel, 4)
          // The first looks wake each call once; after them nothing changes, and only the shared look reads.
          yield* Queue.takeN(looks, 5)
          reads.length = 0
          yield* Queue.takeN(looks, 10)
          assert.deepStrictEqual(
            reads.filter(read => !read.includes('SELECT id, question')),
            [],
          )
        }),
      ).pipe(Effect.withTracer(counting))
    }),
  )

  it.live('an answer stored by another process reaches the waiting call', () =>
    withQuestions({ pollMillis: 10, sweepMillis: 600_000 }, kernel =>
      Effect.gen(function* () {
        const asking = yield* Effect.forkScoped(waitingForm(kernel, ['First?', 'Second?'], 'run-elsewhere'))
        const asked = yield* pendingBatch(kernel, 2)
        const sql = yield* SqlClient.SqlClient
        const answer = JSON.stringify({ selected: ['Yes'], custom: null, by: 'alice', at: 1 })
        yield* Effect.forEach(
          asked,
          question =>
            sql`UPDATE inbox_questions SET status = 'answered', question = json_set(question, '$.status', 'answered', '$.answer', json(${answer})) WHERE id = ${question.id}`,
          { discard: true },
        )
        const outcome = yield* Fiber.join(asking)
        assert.deepStrictEqual(
          outcome.answers.map(each => [each.status, each.selected]),
          [
            ['answered', ['Yes']],
            ['answered', ['Yes']],
          ],
        )
      }),
    ),
  )

  it.live('a question expires on its own time, with no look and no sweep before it', () =>
    withQuestions({ pollMillis: 60_000, sweepMillis: 600_000 }, kernel =>
      Effect.gen(function* () {
        const outcome = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Anyone?' }], timeoutSeconds: 1 })
          .pipe(withInvocation(agentIn('t-wait', 'run-expires')))
        assert.strictEqual(outcome.status, 'expired')
      }),
    ),
  )

  for (const stopped of [
    { when: 'stops', first: waitingForm },
    {
      when: 'is stopped before it began to wait',
      first: (...call: Parameters<typeof waitingForm>) => waitingForm(...call).pipe(Effect.provideService(QuestionStored, () => Effect.never)),
    },
  ])
    it.live(`of two calls that wait on the same question, one that ${stopped.when} leaves the other its answer`, () =>
      withQuestions({ pollMillis: 60_000, sweepMillis: 600_000 }, kernel =>
        Effect.gen(function* () {
          const stops = yield* Effect.forkScoped(stopped.first(kernel, ['Same?'], 'run-same'))
          const [asked] = yield* pendingBatch(kernel, 1)
          const stays = yield* Effect.forkScoped(waitingForm(kernel, ['Same?'], 'run-same'))
          yield* Effect.repeat(kernel.invoke(questionsList, {}).pipe(withInvocation(alice)), { times: 50 })
          yield* Fiber.interrupt(stops)
          yield* Effect.repeat(kernel.invoke(questionsList, {}).pipe(withInvocation(alice)), { times: 50 })
          yield* kernel.invoke(questionsAnswer, { id: asked?.id ?? '', selected: ['Yes'] }).pipe(withInvocation(alice))
          assert.strictEqual((yield* Fiber.join(stays)).status, 'answered')
        }),
      ),
    )
})
