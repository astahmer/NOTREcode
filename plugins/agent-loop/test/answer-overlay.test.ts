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
import { messagesSend, threadsCreate, threadsList, threadsTitles } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { Deferred, Effect, Fiber, Layer, Option, Queue, Result, type Scope, Schema, Stream } from 'effect'
import {
  questionOperations,
  questionsAnswer,
  questionsAsk,
  questionsBatch,
  questionsBoard,
  questionsList,
  questionsPending,
} from '../src/question-contracts.ts'
import { questionContributions } from '../src/questions.ts'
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

/** Holds every `questions.answer` until `release`: the server answers only once the test saw what the views drew meanwhile. */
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
      threadsPlugin,
      definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions({}) }),
      holding(release),
    ])
    const server = yield* serve({
      expose: [questionsAnswer.id, questionsBoard.id, questionsBatch.id, questionsPending.id, threadsTitles.id, threadsList.id],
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
