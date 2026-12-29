import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { Codecs } from '@notrecode/kernel/codecs'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { uiThreadBands } from '@notrecode/runtime-contracts/thread-bands'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { messagesSend, threadsCreate, threadsList, threadsTitles } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { Deferred, Effect, Fiber, Layer, Option, Queue, Result, type Scope, Schema, Stream } from 'effect'
import {
  type QuestionBoard,
  QuestionRefused,
  questionOperations,
  questionsAnswer,
  questionsAnswerMany,
  questionsAsk,
  questionsBatch,
  questionsBoard,
  questionsList,
  questionsPending,
} from '../src/question-contracts.ts'
import { questionContributions } from '../src/questions.ts'
import { AnswerOverlay } from '../src/ui/answer-overlay.ts'
import { answerRow, QuestionsMessage, readBoard } from '../src/ui/questions.ts'

/**
 * apps/web/README.md "How the page syncs": a pressed answer shows at once in every view that reads the question, the
 * Questions panel's board and the thread's question card (its call's `questions.batch` and the thread's waiting form,
 * `questions.pending`), before `questions.answer` replies; a refused answer puts every view back. A real kernel behind a
 * real socket server and client: the server holds each answer until the test lets it through.
 */

const alice = human('alice')
const token: Authenticated = { participant: alice.participant, scope: {} }

const database = temporaryDatabase('answer-overlay.db')

const agentIn = (thread: string, runId: string): Invocation => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

/** Holds every answer until `release`: the server answers only once the test saw what the views drew meanwhile. */
const holding = (release: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'answer-gate',
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([
      contribute(questionsAnswer).around({
        name: 'gate',
        band: 'policy',
        wrap: next => input => Deferred.await(release).pipe(Effect.andThen(next(input))),
      }),
      contribute(questionsAnswerMany).around({
        name: 'gate-many',
        band: 'policy',
        wrap: next => input => Deferred.await(release).pipe(Effect.andThen(next(input))),
      }),
    ]),
  })

const withPage = <A, E>(
  body: (page: {
    readonly kernel: KernelShape
    readonly client: TransportClient
    readonly release: Deferred.Deferred<void>
  }) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>()
    const kernel = yield* makeKernelWithBus([
      uiHostPlugin(),
      threadsPlugin,
      definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions({}) }),
      holding(release),
    ])
    const server = yield* serve({
      expose: [
        questionsAnswer.id,
        questionsAnswerMany.id,
        questionsBoard.id,
        questionsBatch.id,
        questionsPending.id,
        threadsTitles.id,
        threadsList.id,
        uiThreadBands.id,
      ],
      port: 0,
    }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(layerStaticTokens(new Map([['alice-token', token]]))))
    const client = yield* connect(server.wsUrl, { token: 'alice-token' })

    return yield* body({ kernel, client, release })
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)))

/** The agent's tool call, then the ask it runs, waiting on the person. */
const asked = (kernel: KernelShape, thread: string) =>
  Effect.gen(function* () {
    const runId = 'run-ship'
    const question = 'Ship on Friday?'
    yield* kernel
      .invoke(messagesSend, { thread, parts: [{ _tag: 'ToolCall', callId: `call-${runId}`, tool: questionsAsk.id, input: { questions: [{ question }] } }] })
      .pipe(withInvocation(agentIn(thread, runId)))
    yield* kernel
      .invoke(questionsAsk, { questions: [{ question, options: [{ label: 'yes' }, { label: 'no' }] }] })
      .pipe(withInvocation(agentIn(thread, runId)), Effect.forkScoped)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
    while (true) {
      const listed = yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice))
      const found = listed.find(each => each.question === question)
      if (found !== undefined) return { id: found.id, callId: `call-${runId}` }
      yield* Effect.yieldNow
    }
  })

/** What a view of one read draws, in order: each value its `watch` gave, as `draw` reads it. */
const view = <O>(
  client: TransportClient,
  read: { readonly id: string; readonly output: Schema.Codec<O, unknown> },
  input: Schema.Json,
  draw: (answer: O) => string,
) =>
  Effect.gen(function* () {
    const drawn = yield* Queue.unbounded<string>()
    const decode = Schema.decodeUnknownOption(Codecs.json(read.output))
    const watch = client.watch
    if (watch === undefined) return yield* Effect.die('the page client remembers nothing')
    yield* watch(read.id, input).pipe(
      Stream.filterMap(answer => Result.fromOption(answer === undefined ? Option.none<O>() : decode(answer), () => answer)),
      Stream.map(draw),
      Stream.changes,
      Stream.runForEach(line => Queue.offer(drawn, line)),
      Effect.forkScoped,
    )

    return drawn
  })

/** The three views of one waiting question: the panel's row, the card's question, and whether the thread's form holds it. */
const views = (client: TransportClient, question: { readonly id: string; readonly callId: string }, threadId: string) =>
  Effect.gen(function* () {
    // The views' own reads, as LoadBoard and the card's form read call them: what every `watch` draws first.
    yield* client.invoke(questionsBoard, { threadId })
    yield* client.invoke(questionsBatch, { threadId, callId: question.callId })
    yield* client.invoke(questionsPending, { threadId })
    const panel = yield* view(client, questionsBoard, { threadId }, board => board.rows.find(row => row.id === `q:${question.id}`)?.status ?? 'gone')
    const card = yield* view(
      client,
      questionsBatch,
      { threadId, callId: question.callId },
      questions => questions.find(each => each.id === question.id)?.status ?? 'gone',
    )
    const form = yield* view(client, questionsPending, { threadId }, waiting => (waiting.some(each => each.id === question.id) ? 'waiting' : 'none'))

    return { panel, card, form }
  })

/**
 * A board read as the Questions panel draws it: through `AnswerOverlay.watched`, which remembers the input on the connection
 * so a press settles that read too (the planted `view` above watches the transport directly and remembers nothing).
 */
const viewBoard = (
  client: TransportClient,
  input: { readonly threadId?: string; readonly group?: 'open' | 'answered' | 'history'; readonly limit?: number; readonly row?: string },
  draw: (board: QuestionBoard) => string,
) =>
  Effect.gen(function* () {
    const drawn = yield* Queue.unbounded<string>()
    yield* AnswerOverlay.watched(client, questionsBoard, input).pipe(
      Stream.map(draw),
      Stream.changes,
      Stream.runForEach(line => Queue.offer(drawn, line)),
      Effect.forkScoped,
    )

    return drawn
  })

const drawn = (seen: { readonly panel: Queue.Queue<string>; readonly card: Queue.Queue<string>; readonly form: Queue.Queue<string> }) =>
  Effect.all([Queue.take(seen.panel), Queue.take(seen.card), Queue.take(seen.form)]).pipe(Effect.timeout('5 seconds'))

describe('a pressed answer, through the transport overlay', () => {
  it.live('settles the panel row, the card and the thread form at the press, before questions.answer replies', () =>
    withPage(page =>
      Effect.gen(function* () {
        const thread = yield* page.kernel.invoke(threadsCreate, { title: 'Ship it' }).pipe(withInvocation(alice))
        const question = yield* asked(page.kernel, thread.id)
        const seen = yield* views(page.client, question, thread.id)
        assert.deepStrictEqual(yield* drawn(seen), ['open', 'open', 'waiting'])

        // The panel's own answer command, over the page's connection: the server holds it.
        const answering = yield* answerRow(page.client, {
          id: `q:${question.id}`,
          selected: ['yes'],
          custom: '',
          threadId: thread.id,
          callId: question.callId,
        }).pipe(Effect.forkScoped)
        assert.deepStrictEqual(yield* drawn(seen), ['answered', 'answered', 'none'], 'every view settles while the server still holds the answer')
        assert.isUndefined(answering.pollUnsafe(), 'questions.answer has not replied yet')

        yield* Deferred.succeed(page.release, undefined)
        assert.deepStrictEqual(yield* Fiber.join(answering), QuestionsMessage.Answered({ id: `q:${question.id}` }))
      }),
    ),
  )

  it.live('puts every view back, with the refusal, when questions.answer refuses the answer', () =>
    withPage(page =>
      Effect.gen(function* () {
        const thread = yield* page.kernel.invoke(threadsCreate, { title: 'Ship it' }).pipe(withInvocation(alice))
        const question = yield* asked(page.kernel, thread.id)
        const seen = yield* views(page.client, question, thread.id)
        assert.deepStrictEqual(yield* drawn(seen), ['open', 'open', 'waiting'])

        // `maybe` is no option of the question: the server refuses it once the gate lets it through.
        const answering = yield* answerRow(page.client, {
          id: `q:${question.id}`,
          selected: ['maybe'],
          custom: '',
          threadId: thread.id,
          callId: question.callId,
        }).pipe(Effect.forkScoped)
        assert.deepStrictEqual(yield* drawn(seen), ['answered', 'answered', 'none'])
        yield* Deferred.succeed(page.release, undefined)
        const refused = yield* Fiber.join(answering)
        assert.strictEqual(refused._tag, 'AnswerFailed')
        assert.deepStrictEqual(yield* drawn(seen), ['open', 'open', 'waiting'], 'the refusal takes the guess back in every view')
      }),
    ),
  )

  it.live('lowers the count in the thread’s line for every answer sent together, and a refused one alone comes back', () =>
    withPage(page =>
      Effect.gen(function* () {
        const thread = yield* page.kernel.invoke(threadsCreate, { title: 'Ship it' }).pipe(withInvocation(alice))
        const threadId = thread.id
        // Three asks made separately, none of them waited on: what the line counts.
        yield* Effect.forEach(['Ship on Friday?', 'Tell the team?', 'Write the notes?'], question =>
          page.kernel
            .invoke(questionsAsk, { questions: [{ question, options: [{ label: 'yes' }, { label: 'no' }] }], wait: false })
            .pipe(withInvocation(agentIn(threadId, 'run-ship'))),
        )
        const waiting = yield* page.client.invoke(questionsPending, { threadId })
        yield* page.client.invoke(uiThreadBands, { threadId })
        const line = yield* view(
          page.client,
          uiThreadBands,
          { threadId },
          bands => bands.find(band => band.id === 'agent-loop.questions')?.text ?? 'nothing to answer',
        )
        const next = Queue.take(line).pipe(Effect.timeout('5 seconds'))
        assert.strictEqual(yield* next, '3 questions to answer')

        // `maybe` is no option of the second question: the server refuses that answer.
        const answers = waiting.map((question, index) => ({ id: question.id, selected: [index === 1 ? 'maybe' : 'yes'] }))
        const answering = yield* AnswerOverlay.answerTogether({
          client: page.client,
          answers: answers.map(answer => ({ ...answer, threadId, callId: null, custom: '' })),
          write: page.client
            .invoke(questionsAnswerMany, { answers })
            .pipe(
              Effect.map(({ results }) =>
                results.map(({ question, refused }) =>
                  question === null
                    ? Result.fail(new QuestionRefused(refused ?? { message: 'not answered', hint: 'Send it again.' }))
                    : Result.succeed(question),
                ),
              ),
            ),
        }).pipe(Effect.forkScoped)
        while ((yield* next) !== 'nothing to answer') yield* Effect.void
        assert.isUndefined(answering.pollUnsafe(), 'the line counts none while the server still holds the answers')

        yield* Deferred.succeed(page.release, undefined)
        const outcomes = yield* Fiber.join(answering)
        assert.deepStrictEqual(outcomes.map(Result.isSuccess), [true, false, true])
        assert.strictEqual(yield* next, '1 question to answer', 'only the refused one is counted again')
      }),
    ),
  )
})

describe('a pressed answer in a group page of the Questions panel', () => {
  // Ask 8f99xdm8 (`.tmp/questions-list/2026-12-28/plan.md`, Tests 4): the Open page the panel reads settles at the press.
  it.live('settles the row in the Open page to answered at the press and leaves the groups as the server counted them', () =>
    withPage(page =>
      Effect.gen(function* () {
        const thread = yield* page.kernel.invoke(threadsCreate, { title: 'Ship it' }).pipe(withInvocation(alice))
        const question = yield* asked(page.kernel, thread.id)
        const input = { group: 'open' } as const
        // The panel reads the page before it watches it, as the sibling page test does.
        yield* page.client.invoke(questionsBoard, input)
        const drawnPage = yield* viewBoard(page.client, input, board => board.rows.find(row => row.id === `q:${question.id}`)?.status ?? 'gone')
        assert.strictEqual(yield* Queue.take(drawnPage).pipe(Effect.timeout('5 seconds')), 'open')

        const answering = yield* answerRow(page.client, {
          id: `q:${question.id}`,
          selected: ['yes'],
          custom: '',
          threadId: thread.id,
          callId: question.callId,
        }).pipe(Effect.forkScoped)
        // The row stays in the page with its new status: the panel keeps the rows of its tab and moves the count, not the overlay.
        assert.strictEqual(
          yield* Queue.take(drawnPage).pipe(Effect.timeout('5 seconds')),
          'answered',
          'the page settles while the server still holds the answer',
        )

        yield* Deferred.succeed(page.release, undefined)
        assert.deepStrictEqual(yield* Fiber.join(answering), QuestionsMessage.Answered({ id: `q:${question.id}` }))
      }),
    ),
  )
})

describe('a pressed answer in every board read a view holds (part 2, step C)', () => {
  // Point 9: the overlay patches every `questions.board` input its connection read, not only the all-rows and thread reads.
  // Planted fault: patch only `{}` and `{threadId}`. The page read with `limit: 1` then keeps the question waiting until the server answers.
  it.live('settles a page read with its own input at the press, before questions.answer replies', () =>
    withPage(page =>
      Effect.gen(function* () {
        const thread = yield* page.kernel.invoke(threadsCreate, { title: 'Ship it' }).pipe(withInvocation(alice))
        const question = yield* asked(page.kernel, thread.id)
        const input = { limit: 1 }
        yield* page.client.invoke(questionsBoard, input)
        const drawnPage = yield* viewBoard(page.client, input, board => board.rows.find(row => row.id === `q:${question.id}`)?.status ?? 'gone')
        assert.strictEqual(yield* Queue.take(drawnPage).pipe(Effect.timeout('5 seconds')), 'open')

        const answering = yield* answerRow(page.client, {
          id: `q:${question.id}`,
          selected: ['yes'],
          custom: '',
          threadId: thread.id,
          callId: question.callId,
        }).pipe(Effect.forkScoped)
        assert.strictEqual(
          yield* Queue.take(drawnPage).pipe(Effect.timeout('5 seconds')),
          'answered',
          'the page read settles while the server still holds the answer',
        )

        yield* Deferred.succeed(page.release, undefined)
        assert.deepStrictEqual(yield* Fiber.join(answering), QuestionsMessage.Answered({ id: `q:${question.id}` }))
      }),
    ),
  )

  // Point 9 and the review window: `opened` is the row a read names with `row`, on no page of the list. A press settles it too.
  it.live('settles the review window (opened) at the press, and a refused press brings the row back there', () =>
    withPage(page =>
      Effect.gen(function* () {
        const thread = yield* page.kernel.invoke(threadsCreate, { title: 'Ship it' }).pipe(withInvocation(alice))
        const question = yield* asked(page.kernel, thread.id)
        const input = { row: `q:${question.id}` }
        yield* page.client.invoke(questionsBoard, input)
        const drawnOpened = yield* viewBoard(page.client, input, board => board.opened?.status ?? 'none')
        assert.strictEqual(yield* Queue.take(drawnOpened).pipe(Effect.timeout('5 seconds')), 'open')

        const answering = yield* answerRow(page.client, {
          id: `q:${question.id}`,
          selected: ['maybe'],
          custom: '',
          threadId: thread.id,
          callId: question.callId,
        }).pipe(Effect.forkScoped)
        assert.strictEqual(
          yield* Queue.take(drawnOpened).pipe(Effect.timeout('5 seconds')),
          'answered',
          'the review window settles while the server still holds the answer',
        )

        yield* Deferred.succeed(page.release, undefined)
        const refused = yield* Fiber.join(answering)
        assert.strictEqual(refused._tag, 'AnswerFailed')
        assert.strictEqual(yield* Queue.take(drawnOpened).pipe(Effect.timeout('5 seconds')), 'open', 'the refusal brings the row back in the review window')
      }),
    ),
  )
})

describe("the board's thread titles", () => {
  // Planted fault: name the rows from the first page of `threads.list` again. The answer then carries both threads.
  it.live('are read for the threads its rows name, and no other', () =>
    withPage(page =>
      Effect.gen(function* () {
        const thread = yield* page.kernel.invoke(threadsCreate, { title: 'Ship it' }).pipe(withInvocation(alice))
        yield* page.kernel.invoke(threadsCreate, { title: 'Nobody asked here' }).pipe(withInvocation(alice))
        yield* asked(page.kernel, thread.id)

        const across = yield* readBoard(page.client, '')
        assert.strictEqual(across._tag, 'Loaded')
        if (across._tag === 'Loaded') assert.deepStrictEqual(across.threads, [{ id: thread.id, title: 'Ship it' }])
      }),
    ),
  )

  // Planted fault: read only the rows' threads. A panel opened on a thread without a question then loses its tab's name.
  it.live('hold the thread the panel is pinned to, asked in or not', () =>
    withPage(page =>
      Effect.gen(function* () {
        const quiet = yield* page.kernel.invoke(threadsCreate, { title: 'Nobody asked here' }).pipe(withInvocation(alice))

        const pinned = yield* readBoard(page.client, quiet.id)
        assert.strictEqual(pinned._tag, 'Loaded')
        if (pinned._tag === 'Loaded') assert.deepStrictEqual(pinned.threads, [{ id: quiet.id, title: 'Nobody asked here' }])
      }),
    ),
  )
})
