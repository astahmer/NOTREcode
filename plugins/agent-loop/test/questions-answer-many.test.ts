import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { Effect, Option, Queue, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentRun } from '../src/contracts.ts'
import { questionOperations, questionsAnswer, questionsAnswerMany, questionsAsk, questionsGet } from '../src/question-contracts.ts'
import { QuestionAnswers } from '../src/question-answers.ts'
import { questionContributions } from '../src/questions.ts'

/**
 * Owner 2026-12-24: nine questions, each asked on its own without waiting, were answered in one form and reached the
 * agent as nine messages. Answers sent together are one message and one turn per asking thread, delivered once.
 */

const alice = human('alice')

const database = temporaryDatabase('questions-answer-many.db')

const agentIn = (thread: string): Invocation => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: 'run-ask' })

/** One server over the test's database: each turn it starts is offered to `turns`, by thread. */
const server = (turns: Queue.Queue<string>, options: { readonly stopAfterMessage?: boolean } = {}) =>
  makeKernelWithBus([
    definePlugin({
      id: 'exposure-base',
      version: '1.0.0',
      operations: [toolsExposed],
      setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
    }),
    uiHostPlugin(),
    threadsPlugin,
    runsPlugin(),
    definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions({ sweepMillis: 600_000 }) }),
    definePlugin({
      id: 'turns',
      version: '1.0.0',
      operations: [agentRun],
      setup: Effect.succeed([
        contribute(agentRun).impl({
          name: 'turns',
          strength: 'default',
          run: input => Queue.offer(turns, input.threadId).pipe(Effect.as({ runId: `turn-${input.threadId}`, started: true, state: 'queued' as const })),
        }),
        ...(options.stopAfterMessage === true
          ? [
              contribute(messagesSend).around({
                name: 'stops-after-the-message',
                band: 'policy',
                wrap: next => input => Effect.andThen(next(input), Effect.die('the server stopped once the message was stored')),
              }),
            ]
          : []),
      ]),
    }),
  ])

const withServer = <A, E>(
  body: (options: { readonly kernel: KernelShape; readonly turns: Queue.Queue<string> }) => Effect.Effect<A, E, Scope.Scope | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const turns = yield* Queue.unbounded<string>()
    return yield* body({ kernel: yield* server(turns), turns })
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

const createThread = (kernel: KernelShape, title: string) =>
  kernel.invoke(threadsCreate, { title }).pipe(
    withInvocation(alice),
    Effect.map(thread => thread.id),
  )

/** Each question asked by a call of its own that does not wait: their ids, in order. */
const askedApart = (kernel: KernelShape, thread: string, questions: ReadonlyArray<string>) =>
  Effect.forEach(questions, question =>
    kernel.invoke(questionsAsk, { questions: [{ question, options: [{ label: 'Yes' }, { label: 'No' }] }], wait: false }).pipe(
      withInvocation(agentIn(thread)),
      Effect.map(asked => asked.questionId),
    ),
  )

/** The answers the thread was told, one entry per message. */
const toldIn = (kernel: KernelShape, thread: string) =>
  kernel.invoke(messagesList, { thread }).pipe(
    withInvocation(alice),
    Effect.map(page =>
      page.messages.flatMap(message => {
        const data = message.parts.flatMap(part =>
          part._tag === 'Extension' && part.kind === QuestionAnswers.partKind ? Option.toArray(QuestionAnswers.decode(part.data)) : [],
        )
        const text = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('')
        return data.map(({ answers }) => ({ answers, text, by: message.author.id }))
      }),
    ),
  )

describe('answers sent together', () => {
  it.live('to questions asked apart reach their thread as one message, with every id, choice and note, and start one turn', () =>
    withServer(({ kernel, turns }) =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel, 'Release')
        const [first = '', second = '', third = ''] = yield* askedApart(kernel, thread, ['Ship on Friday?', 'Tell the team?', 'Write the notes?'])
        const sent = yield* kernel
          .invoke(questionsAnswerMany, {
            answers: [{ id: first, selected: ['Yes'] }, { id: second, selected: ['No'], custom: 'after the demo' }, { id: third }],
          })
          .pipe(withInvocation(alice))
        assert.deepStrictEqual(
          sent.results.map(result => [result.id, result.question?.status, result.refused]),
          [
            [first, 'answered', null],
            [second, 'answered', null],
            [third, 'skipped', null],
          ],
        )
        const told = yield* toldIn(kernel, thread)
        assert.strictEqual(told.length, 1)
        assert.strictEqual(told[0]?.by, 'alice')
        assert.deepStrictEqual(
          told[0]?.answers.map(answer => [answer.questionId, answer.question, answer.selected, answer.custom, answer.how]),
          [
            [first, 'Ship on Friday?', ['Yes'], null, 'answered'],
            [second, 'Tell the team?', ['No'], 'after the demo', 'answered'],
            [third, 'Write the notes?', [], null, 'answered'],
          ],
        )
        assert.strictEqual(
          told[0]?.text,
          [
            '3 answers, sent together:',
            `[answer] Question ${first} (“Ship on Friday?”): Yes.`,
            `[answer] Question ${second} (“Tell the team?”): No, “after the demo”.`,
            `[answer] Question ${third} (“Write the notes?”): skipped it.`,
          ].join('\n\n'),
        )
        assert.strictEqual(yield* Queue.take(turns), thread)
        assert.strictEqual(yield* Queue.size(turns), 0, 'one turn reads them all')
      }),
    ),
  )

  it.live('sent again deliver nothing twice, and a refused one leaves the others answered', () =>
    withServer(({ kernel, turns }) =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel, 'Release')
        const [first = '', second = '', third = ''] = yield* askedApart(kernel, thread, ['Ship on Friday?', 'Tell the team?', 'Write the notes?'])
        const send = (selected: string) =>
          kernel
            .invoke(questionsAnswerMany, {
              answers: [
                { id: first, selected: ['Yes'] },
                { id: second, selected: [selected] },
                { id: third, selected: ['No'] },
              ],
            })
            .pipe(withInvocation(alice))
        const refused = yield* send('Maybe')
        assert.deepStrictEqual(
          refused.results.map(result => result.refused === null),
          [true, false, true],
        )
        assert.strictEqual((yield* kernel.invoke(questionsGet, { id: second }).pipe(withInvocation(alice))).status, 'open')
        assert.deepStrictEqual(
          (yield* toldIn(kernel, thread)).map(message => message.answers.map(answer => answer.questionId)),
          [[first, third]],
        )
        assert.strictEqual(yield* Queue.take(turns), thread)

        // The same form sent again with the refused answer put right: only that one is news to the agent.
        const resent = yield* send('Yes')
        assert.isTrue(resent.results.every(result => result.refused === null))
        yield* send('Yes')
        yield* kernel.invoke(questionsAnswer, { id: first, selected: ['Yes'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          (yield* toldIn(kernel, thread)).map(message => message.answers.map(answer => answer.questionId)),
          [[first, third], [second]],
        )
        assert.strictEqual(yield* Queue.take(turns), thread)
        assert.strictEqual(yield* Queue.size(turns), 0)
      }),
    ),
  )

  it.live('go to the thread that asked each of them, one message each', () =>
    withServer(({ kernel }) =>
      Effect.gen(function* () {
        const [release, docs] = [yield* createThread(kernel, 'Release'), yield* createThread(kernel, 'Docs')]
        const [ship = '', tell = ''] = yield* askedApart(kernel, release, ['Ship on Friday?', 'Tell the team?'])
        const [notes = ''] = yield* askedApart(kernel, docs, ['Write the notes?'])
        yield* kernel.invoke(questionsAnswerMany, { answers: [ship, notes, tell].map(id => ({ id, selected: ['Yes'] })) }).pipe(withInvocation(alice))
        const ids = (thread: string) => Effect.map(toldIn(kernel, thread), told => told.map(message => message.answers.map(answer => answer.questionId)))
        assert.deepStrictEqual(yield* ids(release), [[ship, tell]])
        assert.deepStrictEqual(yield* ids(docs), [[notes]])
      }),
    ),
  )

  it.live('stored by a server that stopped before it noted the delivery are told once by the next one, and start their turn', () =>
    Effect.gen(function* () {
      const turns = yield* Queue.unbounded<string>()
      const seeded = yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* server(turns, { stopAfterMessage: true })
          const thread = yield* createThread(kernel, 'Release')
          const ids = yield* askedApart(kernel, thread, ['Ship on Friday?', 'Tell the team?'])
          const sent = yield* kernel.invoke(questionsAnswerMany, { answers: ids.map(id => ({ id, selected: ['Yes'] })) }).pipe(withInvocation(alice))
          assert.isTrue(
            sent.results.every(result => result.refused === null),
            'the answers are stored whatever the delivery did',
          )

          return { thread, ids }
        }),
      )
      assert.strictEqual(yield* Queue.size(turns), 0)

      const sql = yield* SqlClient.SqlClient
      // The minute an answer waits for its first teller is over.
      yield* sql`UPDATE inbox_questions SET tell_at = 1 WHERE tell_at IS NOT NULL`
      const kernel = yield* server(turns)
      assert.strictEqual(yield* Queue.take(turns), seeded.thread)
      assert.deepStrictEqual(
        (yield* toldIn(kernel, seeded.thread)).map(message => message.answers.map(answer => answer.questionId)),
        [seeded.ids],
      )
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the start's record, one read per round
      while ((yield* sql`SELECT id FROM inbox_questions WHERE tell_at IS NOT NULL`).length > 0) yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(turns), 0)
    }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
