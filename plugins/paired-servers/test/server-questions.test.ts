import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentInterrupt } from '@notrecode/agent-loop/contracts'
import { agentPlanApprove } from '@notrecode/agent-loop/modes'
import {
  type Question,
  type QuestionRow,
  questionsAnswer,
  questionsAnswerMany,
  questionsBoard,
  questionsGet,
  questionsPending,
  questionsWatch,
} from '@notrecode/agent-loop/questions'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CallerGrant, CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabaseFile } from '@notrecode/storage-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { runsReject } from '@notrecode/runs/contracts'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { approvalsGetMode, approvalsSetMode } from '@notrecode/tools-core/contracts'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { Effect, Layer, Option, Schema, Stream } from 'effect'
import { pairedServersPlugin } from '../src/plugin.ts'

/**
 * What a person decides in a paired server's thread, from here: they answer its questions, run its plan, change its
 * approval mode, stop its turn and reject its run; an agent, a call in the person's name and a guest do not. Two real
 * servers, with B's side answering as its contracts say.
 */

const token = 'paired-owner-token'
const alias = 'secret:SERVER_B'
const owner = human('owner')
const agent: Invocation = { ...owner, participant: { id: 'agent:helper', kind: 'agent', onBehalfOf: owner.participant } }
const inTheirName: Invocation = { ...owner, participant: { ...owner.participant, onBehalfOf: owner.participant } }

const question = (id: string): Question => ({
  id,
  askedBy: 'agent:coder',
  runId: 'run_1',
  recipient: 'owner',
  threadId: 'thread_sub',
  relayThreadId: 'thread_b',
  question: 'Which database?',
  options: [{ label: 'SQLite' }, { label: 'Postgres' }],
  multiSelect: false,
  allowCustom: true,
  preview: null,
  batch: { id: 'question-one', index: 0, total: 2 },
  status: 'open',
  answer: null,
  links: [],
  createdAt: 1,
  expiresAt: 2,
})

const row: QuestionRow = {
  id: 'q:question-one',
  source: 'question',
  direction: 'asked-me',
  directionText: 'Asked you',
  participant: 'agent:coder',
  threadId: 'thread_b',
  anchor: null,
  text: 'Which database?',
  detail: '',
  cardDetail: '',
  cardText: 'Which database?',
  cardValue: '',
  cardWho: 'agent:coder',
  cardWhoName: 'coder',
  cardMark: '',
  cardNewAt: null,
  othersAnsweredAt: null,
  age: '1m',
  latestAnswer: false,
  mark: 'waiting',
  status: 'open',
  options: [],
  multiSelect: false,
  allowCustom: true,
  answer: null,
  proposal: null,
  links: [],
  link: null,
  askedAt: 1,
  answeredAt: null,
  updatedAt: 1,
  expiresAt: null,
  needsPerson: true,
  followUp: false,
  missingWorkLink: false,
  path: null,
  line: null,
}

const counts = { total: 1, needsYou: 1, waiting: 1, listed: 1, open: 1, answered: 0, history: 0, landed: 0, withdrawn: 0, missingWorkLink: 0 }

const operations = [
  agentInterrupt,
  agentPlanApprove,
  approvalsGetMode,
  approvalsSetMode,
  questionsAnswer,
  questionsAnswerMany,
  questionsBoard,
  questionsGet,
  questionsPending,
  questionsWatch,
  runsReject,
]

/** B's side: it keeps what reached it. */
const workOn = (reached: Array<readonly [string, unknown]>) => {
  const seen = <I, A>(operation: string, input: I, answer: A) => Effect.sync(() => (reached.push([operation, input]), answer))

  return definePlugin({
    id: 'fixture-b-work',
    version: '1.0.0',
    operations,
    setup: Effect.succeed([
      contribute(questionsPending).impl({ name: 'b', run: () => Effect.succeed([question('question-one')]) }),
      contribute(questionsGet).impl({ name: 'b', run: input => seen(questionsGet.id, input, question(input.id ?? '')) }),
      contribute(questionsBoard).impl({
        name: 'b',
        run: input => {
          const groups = { open: 1, answered: 0, history: 0, needs: 1 }
          const board = {
            viewer: 'owner',
            rows: [row],
            card: [row],
            listed: [row],
            unanswered: [row],
            answered: [],
            counts,
            settled: '' as const,
            groups,
            next: null,
            othersAnswered: [],
          }
          // A page that opens a row is the one the test follows across the pairing: it is recorded with the row it asked for.
          return input.row === undefined ? Effect.succeed({ ...board, opened: null }) : seen(questionsBoard.id, input, { ...board, opened: row })
        },
      }),
      contribute(questionsWatch).impl({
        name: 'b',
        run: () => Stream.make({ questionId: 'question-one', threads: ['thread_sub', 'thread_b'], recipient: 'owner' }),
      }),
      contribute(questionsAnswer).impl({ name: 'b', run: input => seen(questionsAnswer.id, input, question(input.id)) }),
      contribute(questionsAnswerMany).impl({
        name: 'b',
        run: input =>
          seen(questionsAnswerMany.id, input, { results: input.answers.map(answer => ({ id: answer.id, question: question(answer.id), refused: null })) }),
      }),
      contribute(agentPlanApprove).impl({
        name: 'b',
        run: input => seen(agentPlanApprove.id, input, { threadId: input.threadId, mode: 'build' as const, planSeq: 1, messageSeq: 2, runId: 'run_2' }),
      }),
      contribute(approvalsGetMode).impl({
        name: 'b',
        run: input => seen(approvalsGetMode.id, input, { mode: 'auto-edit' as const, source: 'thread' as const }),
      }),
      contribute(approvalsSetMode).impl({ name: 'b', run: input => seen(approvalsSetMode.id, input, input) }),
      contribute(agentInterrupt).impl({ name: 'b', run: () => Effect.die('stopped on B') }),
      contribute(runsReject).impl({ name: 'b', run: () => Effect.die('rejected on B') }),
    ]),
  })
}

/** The same operations on A: a call that names B's thread must never reach them. */
const workOfA = definePlugin({
  id: 'fixture-a-work',
  version: '1.0.0',
  operations,
  setup: Effect.succeed([
    contribute(questionsPending).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(questionsGet).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(questionsBoard).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(questionsWatch).impl({ name: 'a', run: () => Stream.die('ran on A') }),
    contribute(questionsAnswer).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(questionsAnswerMany).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(agentPlanApprove).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(approvalsGetMode).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(approvalsSetMode).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(agentInterrupt).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(runsReject).impl({ name: 'a', run: () => Effect.die('ran on A') }),
  ]),
})

const kernelOn = (name: string, plugins: Parameters<typeof makeKernelWithBus>[0]) =>
  Effect.gen(function* () {
    const database = yield* Layer.build(SqlitePlatform.node({ filename: yield* temporaryDatabaseFile(`${name}.db`) }))
    return yield* makeKernelWithBus([threadsPlugin, personOnlyPlugin, ...plugins]).pipe(Effect.provideContext(database))
  })

const paired = Effect.gen(function* () {
  const reached: Array<readonly [string, unknown]> = []
  const b = yield* kernelOn('b', [workOn(reached)])
  const server = yield* serve({ expose: operations.map(operation => operation.id) }).pipe(
    Effect.provideService(Kernel, b),
    Effect.provide(layerStaticTokens(new Map([[token, { participant: owner.participant, scope: {}, owner: true }]]))),
  )
  const a = yield* kernelOn('a', [
    workOfA,
    pairedServersPlugin({ servers: [{ name: 'b', url: server.url, token: alias }], resolveSecret: () => Effect.succeed(token) }),
  ])

  return { a, reached }
})

describe("a question in a paired server's thread", () => {
  it.live('is read here under ids that lead back to that server', () =>
    Effect.gen(function* () {
      const { a, reached } = yield* paired
      const [waiting] = yield* a.invoke(questionsPending, { threadId: 'server:b/thread_b' }).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        [waiting?.id, waiting?.batch?.id, waiting?.threadId, waiting?.relayThreadId, waiting?.runId],
        ['server:b/question-one', 'server:b/question-one', 'server:b/thread_sub', 'server:b/thread_b', 'server:b/run_1'],
      )
      const board = yield* a.invoke(questionsBoard, { threadId: 'server:b/thread_b' }).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        [board.rows, board.card, board.listed, board.unanswered].map(rows => rows.map(each => [each.id, each.threadId])),
        Array.from({ length: 4 }, () => [['q:server:b/question-one', 'server:b/thread_b']]),
      )
      yield* a.invoke(questionsGet, { id: 'server:b/question-one' }).pipe(withInvocation(owner))
      assert.deepStrictEqual(reached, [[questionsGet.id, { id: 'question-one' }]])
      const changes = yield* a
        .stream(questionsWatch, { threadId: 'server:b/thread_b' })
        .pipe(Stream.provideService(CurrentInvocation, owner), Stream.take(1), Stream.runCollect)
      assert.deepStrictEqual(changes, [{ questionId: 'server:b/question-one', threads: ['server:b/thread_sub', 'server:b/thread_b'], recipient: 'owner' }])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Ask 8f99xdm8 point 3: the row to open and the opened row cross the pairing under the ids each side knows.
  it.live('opened from here is sent under the remote id and comes back under the paired id', () =>
    Effect.gen(function* () {
      const { a, reached } = yield* paired
      const board = yield* a
        .invoke(questionsBoard, { threadId: 'server:b/thread_b', group: 'open', row: 'q:server:b/question-one' })
        .pipe(withInvocation(owner))
      assert.strictEqual(board.opened?.id, 'q:server:b/question-one', 'the opened row keeps the id this side reads')
      assert.strictEqual(board.opened?.threadId, 'server:b/thread_b')
      const sentInput = reached.find(([operation]) => operation === questionsBoard.id)?.[1]
      const sent = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Struct({ row: Schema.optionalKey(Schema.String) }))(sentInput))
      assert.strictEqual(sent?.row, 'q:question-one', 'the remote server is asked for its own id')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('is answered from here by the person, alone or with the others of its form', () =>
    Effect.gen(function* () {
      const { a, reached } = yield* paired
      const answered = yield* a.invoke(questionsAnswer, { id: 'server:b/question-one', selected: ['SQLite'] }).pipe(withInvocation(owner))
      assert.strictEqual(answered.id, 'server:b/question-one')
      const answers = [
        { id: 'server:b/question-one', selected: ['SQLite'] },
        { id: 'server:b/question-two', custom: 'neither' },
      ]
      const form = yield* a.invoke(questionsAnswerMany, { answers }).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        form.results.map(each => each.id),
        ['server:b/question-one', 'server:b/question-two'],
      )
      assert.deepStrictEqual(reached, [
        [questionsAnswer.id, { id: 'question-one', selected: ['SQLite'] }],
        [
          questionsAnswerMany.id,
          {
            answers: [
              { id: 'question-one', selected: ['SQLite'] },
              { id: 'question-two', custom: 'neither' },
            ],
          },
        ],
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('does not take a file kept on this machine, and says what to do instead', () =>
    Effect.gen(function* () {
      const { a, reached } = yield* paired
      const file = { _tag: 'AttachmentRef' as const, uri: `artifact:sha256:${'a'.repeat(64)}`, name: 'plan.png', mediaType: 'image/png' }
      const refused = yield* Effect.flip(a.invoke(questionsAnswer, { id: 'server:b/question-one', attachments: [file] }).pipe(withInvocation(owner)))
      assert.strictEqual(refused._tag, 'QuestionRefused')
      assert.deepStrictEqual(reached, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe("the plan and the approval mode of a paired server's thread", () => {
  it.live('are the person’s to run and to change from here', () =>
    Effect.gen(function* () {
      const { a, reached } = yield* paired
      const approved = yield* a.invoke(agentPlanApprove, { threadId: 'server:b/thread_b' }).pipe(withInvocation(owner))
      assert.deepStrictEqual([approved.threadId, approved.runId], ['server:b/thread_b', 'server:b/run_2'])
      const set = yield* a.invoke(approvalsSetMode, { level: 'thread', id: 'server:b/thread_b', mode: 'auto-edit' }).pipe(withInvocation(owner))
      assert.strictEqual(set.id, 'server:b/thread_b')
      const mode = yield* a.invoke(approvalsGetMode, { thread: 'server:b/thread_b', project: '/here' }).pipe(withInvocation(owner))
      assert.strictEqual(mode.mode, 'auto-edit')
      assert.deepStrictEqual(reached, [
        [agentPlanApprove.id, { threadId: 'thread_b' }],
        [approvalsSetMode.id, { level: 'thread', id: 'thread_b', mode: 'auto-edit' }],
        [approvalsGetMode.id, { thread: 'thread_b' }],
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

/** The rule that refused a call, or what came of it instead. */
const refusal = <A, E>(call: Effect.Effect<A, E>) =>
  Effect.match(call, {
    onFailure: error => (error instanceof OperationDenied ? error.by : `not refused: ${String(error)}`),
    onSuccess: () => 'not refused',
  })

describe("a decision in a paired server's thread that no person makes", () => {
  it.live('never leaves this server', () =>
    Effect.gen(function* () {
      const { a, reached } = yield* paired
      const calls = [
        refusal(a.invoke(questionsAnswer, { id: 'server:b/question-one', selected: ['SQLite'] })),
        refusal(a.invoke(questionsAnswerMany, { answers: [{ id: 'server:b/question-one', selected: ['SQLite'] }] })),
        refusal(a.invoke(agentPlanApprove, { threadId: 'server:b/thread_b' })),
        refusal(a.invoke(approvalsSetMode, { level: 'thread', id: 'server:b/thread_b', mode: 'full-access' })),
        refusal(a.invoke(agentInterrupt, { runId: 'server:b/run_1' })),
        refusal(a.invoke(runsReject, { runId: 'server:b/run_1' })),
      ]
      const granted = new Set(operations.map(operation => operation.id))
      const byRule = ['paired-servers', 'paired-servers', 'person-only/person-only', 'person-only/person-only', 'paired-servers', 'person-only/person-only']
      assert.deepStrictEqual(yield* Effect.all(calls).pipe(withInvocation(agent)), byRule, 'an agent')
      assert.deepStrictEqual(yield* Effect.all(calls).pipe(withInvocation(inTheirName)), byRule, 'a call in the person’s name')
      assert.deepStrictEqual(
        yield* Effect.all(calls).pipe(withInvocation(human('guest:1')), Effect.provideService(CallerGrant, granted)),
        calls.map(() => 'paired-servers'),
        'a guest',
      )
      assert.deepStrictEqual(reached, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('is told where the person can do it', () =>
    Effect.gen(function* () {
      const { a } = yield* paired
      const refused = yield* Effect.flip(a.invoke(agentInterrupt, { runId: 'server:b/run_1' }).pipe(withInvocation(agent)))
      assert.deepStrictEqual(refused._tag === 'OperationDenied' ? [refused.reason, refused.hint] : [], [
        'only a person may stop a turn in a thread on b',
        "Ask a person to stop a turn from that thread's page.",
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
