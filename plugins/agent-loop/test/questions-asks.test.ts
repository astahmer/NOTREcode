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
import { type GivenAnswer, QuestionAnswers } from '../src/question-answers.ts'
import {
  questionOperations,
  questionsAsk,
  questionsAnswer,
  questionsBoard,
  questionsLink,
  questionsList,
  type QuestionsOptions,
} from '../src/question-contracts.ts'
import { questionContributions } from '../src/questions.ts'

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
  '- [ ] Where is the report? ^ak000005 state:answered seen:#1',
  '- [ ] Can you add a filter? ^ak000006 state:answered seen:#3 answer:#4',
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
  it.live('leaves work requests and questions without recorded answer evidence out of Answered', () =>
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

/**
 * Ask 8f99xdm8 (`.tmp/questions-list/2026-12-28/plan.md`, Tests 1): the open asks alone filled the 100 rows the board sent,
 * so the Answered tab read 0. Every tab counts all its rows, and each group pages through all of them.
 */
describe('questions.board: every tab counts all its rows and reads them page by page', () => {
  const openAsks = [1, 2, 3, 4, 5].map(n => `- [ ] Is item ${String(n)} ready? ^ak00001${String(n)} state:open owner:person`).join('\n')

  const withAsksOf =
    (lines: string) =>
    <A, E>(body: (kernel: KernelShape, root: string) => Effect.Effect<A, E, Scope.Scope>) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
        yield* fs.writeFileString(
          path.join(root, 'plans', 'work', 'asks.md'),
          ['---', 'work: workstream', 'id: wsqst002', '---', '# Asks', '', lines].join('\n'),
        )
        const kernel = yield* makeKernelWithBus([threadsPlugin, questionsUnderTest({}), workstreamPlugin({ roots: ['plans'] })])
        return yield* body(kernel, root)
      }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

  const withAsks = withAsksOf(openAsks)

  /** The agent asks one question and the person answers it; the list then holds it as answered. */
  const askAndAnswer = (kernel: KernelShape, thread: string, question: string, runId: string) =>
    Effect.gen(function* () {
      const asking = yield* kernel
        .invoke(questionsAsk, { questions: [{ question, options: [{ label: 'yes' }] }] })
        .pipe(withInvocation(agentIn(thread, runId)), Effect.forkScoped)
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
      while (true) {
        const listed = yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice))
        const found = listed.find(each => each.question === question)
        if (found !== undefined) {
          yield* kernel.invoke(questionsAnswer, { id: found.id, selected: ['yes'] }).pipe(withInvocation(alice))
          yield* Fiber.join(asking)
          return
        }
        yield* Effect.yieldNow
      }
    })

  it.live('the Answered tab counts and reads its answers although five open asks fill the first page', () =>
    withAsks((kernel, root) =>
      Effect.gen(function* () {
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Questions and asks', project: root }).pipe(withInvocation(alice))
        for (const [index, question] of ['Ship on Friday?', 'Tag the release?', 'Rename the package?'].entries())
          yield* askAndAnswer(kernel, thread.id, question, `run-${String(index)}`)

        const everything = yield* kernel.invoke(questionsBoard, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(everything.groups, { open: 5, answered: 3, history: 0, needs: 5 }, 'the groups count every row, not the page')

        const answered = yield* kernel.invoke(questionsBoard, { group: 'answered' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          answered.rows.map(row => [row.status, row.source]),
          [
            ['answered', 'question'],
            ['answered', 'question'],
            ['answered', 'question'],
          ],
          'the tab holds its own rows',
        )
        assert.deepStrictEqual([answered.card, answered.listed, answered.unanswered, answered.answered], [[], [], [], []], 'a tab reads its rows once')
      }),
    ),
  )

  it.live('walking every page of a group with a limit of 2 reads each row once, in the board order, ties included', () =>
    withAsks((kernel, root) =>
      Effect.gen(function* () {
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Questions and asks', project: root }).pipe(withInvocation(alice))
        for (const [index, question] of ['Ship on Friday?', 'Tag the release?', 'Rename the package?'].entries())
          yield* askAndAnswer(kernel, thread.id, question, `run-${String(index)}`)

        const whole = yield* kernel.invoke(questionsBoard, { group: 'open', limit: 200 }).pipe(withInvocation(alice))
        const walked: Array<string> = []
        let after: string | null | undefined = undefined
        for (let page = 0; page < 20; page++) {
          const next: { readonly rows: ReadonlyArray<{ readonly id: string }>; readonly next: string | null } = yield* kernel
            .invoke(questionsBoard, after === undefined ? { group: 'open', limit: 2 } : { group: 'open', limit: 2, after })
            .pipe(withInvocation(alice))
          walked.push(...next.rows.map(row => row.id))
          if (next.next === null) break
          after = next.next
        }
        assert.deepStrictEqual(
          walked,
          whole.rows.map(row => row.id),
          'every open row once, in the same order as one long page',
        )
        assert.strictEqual(new Set(walked).size, 5)

        const answeredPage = yield* kernel.invoke(questionsBoard, { group: 'answered', limit: 2 }).pipe(withInvocation(alice))
        assert.deepStrictEqual([answeredPage.rows.length, answeredPage.next === null], [2, false], 'a second page exists for the answered tab')
      }),
    ),
  )

  // The owner's fault (ask 8f99xdm8): with more than 100 open asks, the first page held only asks, so the answered tab read 0.
  const manyAsks = Array.from({ length: 101 }, (_, index) => {
    const n = index + 1
    return `- [ ] Is item ${String(n)} ready? ^ak${String(n).padStart(6, '0')} state:open owner:person`
  }).join('\n')

  it.live('with more than 100 open asks, the answered tab still reads its answers, and an opened ask reads as its page does', () =>
    withAsksOf(manyAsks)((kernel, root) =>
      Effect.gen(function* () {
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Questions and asks', project: root }).pipe(withInvocation(alice))
        for (const [index, question] of ['Ship on Friday?', 'Tag the release?', 'Rename the package?'].entries())
          yield* askAndAnswer(kernel, thread.id, question, `run-${String(index)}`)

        const answered = yield* kernel.invoke(questionsBoard, { group: 'answered' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          answered.rows.map(row => [row.status, row.source]),
          [
            ['answered', 'question'],
            ['answered', 'question'],
            ['answered', 'question'],
          ],
          'the three answers are read although 101 asks are open',
        )

        const everything = yield* kernel.invoke(questionsBoard, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(everything.groups, { open: 101, answered: 3, history: 0, needs: 101 }, 'every row is counted, not the page')
        assert.strictEqual(everything.rows.length, 100, 'the list without a group is one page of 100 rows')

        const open = yield* kernel.invoke(questionsBoard, { group: 'open', limit: 200 }).pipe(withInvocation(alice))
        const shown = open.rows.find(row => row.source === 'ask' && row.text === 'Is item 50 ready?')
        assert.isDefined(shown, 'the ask is on the open tab')
        const opened = yield* kernel.invoke(questionsBoard, { group: 'open', limit: 2, row: shown.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(opened.opened, shown, 'an ask opened by id reads as its tab’s page shows it')
      }),
    ),
  )
})
