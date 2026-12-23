import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { workstreamPlugin } from '@notrecode/workstream'
import { workstreamAsksCapture, workstreamBoard } from '@notrecode/workstream/contracts'
import { Effect, Fiber, FileSystem, Path, type Scope } from 'effect'
import { type GivenAnswer, QuestionAnswers } from '@notrecode/agent-loop/question-answers'
import {
  questionOperations,
  questionsAsk,
  questionsAnswer,
  questionsBoard,
  questionsLink,
  questionsList,
  type QuestionsOptions,
} from '@notrecode/agent-loop/questions'
import { questionContributions } from '@notrecode/agent-loop/question-contributions'

/**
 * Slice 2 of plugins/agent-loop/README.md, decision 1: `questions.board` projects the questions in
 * agent-loop and the workstream contributes its ask rows through `contribute(questions.board)` from its own ledger. The
 * list is one place to read with the plugin loaded, and the questions alone when it is off (its pure mapping lives in
 * `plugins/workstream/test/question-rows.test.ts`).
 */

const alice = human('alice')

const database = temporaryDatabase('questions-asks.db')

const asks = [
  '---',
  'work: workstream',
  'id: wsqst001',
  '---',
  '# Asks',
  '',
  '- [ ] Does the card fit on a phone? ^ak000001 state:built rev:940b0ff3 owner:agent',
  '- [ ] Please publish the notes ^ak000003 state:open',
  '- [ ] When will the patch land? ^ak000002 state:open owner:person',
].join('\n')

const questionsUnderTest = (options: QuestionsOptions) =>
  definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions(options) })

const agentIn = (thread: string, runId: string): Invocation => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

/** A repository with one work file: nothing for jj to read, so the board stages from the asks alone. */
const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'plans', 'work', 'asks.md'), asks)

  return root
})

const withKernel = <A, E>(options: { readonly withWorkstream: boolean }, body: (kernel: KernelShape, root: string) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.gen(function* () {
    const root = yield* repository
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      questionsUnderTest({}),
      ...(options.withWorkstream ? [workstreamPlugin({ roots: ['plans'] })] : []),
    ])
    return yield* body(kernel, root)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

/** The agent asks one question in a new thread of `root`, and the person answers it: the two sides the list merges. */
const seededQuestion = (kernel: KernelShape, root: string) =>
  Effect.gen(function* () {
    const thread = yield* kernel.invoke(threadsCreate, { title: 'Questions and asks', project: root }).pipe(withInvocation(alice))
    const asking = yield* kernel
      .invoke(questionsAsk, { questions: [{ question: 'Ship on Friday?', options: [{ label: 'yes' }, { label: 'no' }] }] })
      .pipe(withInvocation(agentIn(thread.id, 'run-ship')), Effect.forkScoped)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
    while (true) {
      const listed = yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice))
      const found = listed[0]
      if (found !== undefined) {
        yield* kernel.invoke(questionsAnswer, { id: found.id, selected: ['yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
        return found
      }
      yield* Effect.yieldNow
    }
  })

describe('questions.board: the asks the workstream contributes', () => {
  it.live('a loaded workstream appends “You asked” rows only for outstanding questions', () =>
    withKernel({ withWorkstream: true }, (kernel, root) =>
      Effect.gen(function* () {
        const question = yield* seededQuestion(kernel, root)
        const board = yield* kernel.invoke(questionsBoard, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          board.rows.map(row => [row.source, row.directionText, row.status, row.text]),
          [
            ['ask', 'You asked', 'open', 'When will the patch land?'],
            ['question', 'Asked you', 'answered', 'Ship on Friday?'],
          ],
          'no id collides, the asks keep their stages, and the open ask comes first',
        )
        const open = board.rows.find(row => row.text === 'When will the patch land?')
        assert.deepStrictEqual([open?.needsPerson, open?.missingWorkLink], [true, true], 'an ask the person owns with no commit is flagged')
        assert.strictEqual(open?.cardDetail, 'Needs you', 'one state word, the panel’s own')
        assert.strictEqual(question.question, 'Ship on Friday?', 'the question the agent asked is the row that reads “Asked you”')
        assert.deepStrictEqual(board.rows.find(row => row.source === 'question')?.directionText, 'Asked you')

        // One direction each side: what the agent asked, then what the person asked for.
        const askedMe = yield* kernel.invoke(questionsBoard, { direction: 'asked-me' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          askedMe.rows.map(row => row.source),
          ['question'],
        )
        const meAsked = yield* kernel.invoke(questionsBoard, { direction: 'me-asked' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          meAsked.rows.map(row => row.source),
          ['ask'],
        )
      }),
    ),
  )

  it.live('asks the board for the asks only: no items, and not the landed changelog that is most of its answer', () =>
    Effect.gen(function* () {
      const asked: Array<typeof workstreamBoard.input.Type> = []
      const recorder = definePlugin({
        id: 'board-recorder',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(workstreamBoard).around({
            name: 'record',
            wrap: next => input =>
              Effect.suspend(() => {
                asked.push(input)
                return next(input)
              }),
          }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([threadsPlugin, questionsUnderTest({}), workstreamPlugin({ roots: ['plans'] }), recorder])
      yield* kernel.invoke(questionsBoard, {}).pipe(withInvocation(alice))
      yield* kernel.invoke(questionsBoard, { threadId: 'thread-1' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(asked, [
        { kind: 'ask', changelog: false },
        { kind: 'ask', changelog: false, threadId: 'thread-1' },
      ])
    }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('without the workstream the list is the questions alone, with no id collision', () =>
    withKernel({ withWorkstream: false }, (kernel, root) =>
      Effect.gen(function* () {
        yield* seededQuestion(kernel, root)
        const board = yield* kernel.invoke(questionsBoard, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          board.rows.map(row => row.source),
          ['question'],
        )
        assert.strictEqual(board.counts.total, 1)
        assert.deepStrictEqual((yield* kernel.invoke(questionsBoard, { direction: 'me-asked' }).pipe(withInvocation(alice))).rows, [])
      }),
    ),
  )
})

describe('workstream.asks.capture: an answer to a question', () => {
  it.live('decides the open ask its question is linked to, and leaves one the person closed', () =>
    withKernel({ withWorkstream: true }, (kernel, root) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const file = (yield* Path.Path).join(root, 'plans', 'work', 'asks.md')
        yield* fs.writeFileString(file, `${asks}\n- [ ] Keep backups for longer ^ak000004 state:closed-by-owner reason:"enough"\n`)
        const question = yield* seededQuestion(kernel, root)
        for (const value of ['ak000003', 'ak000004']) yield* kernel.invoke(questionsLink, { id: question.id, kind: 'ask', value }).pipe(withInvocation(alice))
        const thread = (yield* kernel.invoke(threadsCreate, { title: 'Notes', project: root }).pipe(withInvocation(alice))).id
        const answer: GivenAnswer = { questionId: question.id, question: question.question, selected: ['yes'], custom: null, how: 'answered' }
        const sent = yield* kernel
          .invoke(messagesSend, {
            thread,
            parts: [
              { _tag: 'Extension', kind: QuestionAnswers.partKind, data: { answers: [{ ...answer }] } },
              { _tag: 'Text', text: QuestionAnswers.text([answer]) },
            ],
          })
          .pipe(withInvocation(alice))
        const capture = (apply: boolean) => kernel.invoke(workstreamAsksCapture, { root, thread, apply }).pipe(withInvocation(agentIn(thread, 'run-capture')))

        const preview = yield* capture(false)
        assert.deepStrictEqual([preview.proposed, preview.decided], [[], ['ak000003']])
        assert.include(yield* fs.readFileString(file), '^ak000003 state:open', 'a preview changes nothing')
        assert.deepStrictEqual((yield* capture(true)).decided, ['ak000003'])
        const after = yield* fs.readFileString(file)
        assert.include(after, `^ak000003 state:decided answer:#${String(sent.seq)}`)
        assert.include(after, '^ak000004 state:closed-by-owner reason:"enough"')
        assert.deepStrictEqual((yield* capture(true)).decided, [], 'a second read changes nothing')
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  )
})
