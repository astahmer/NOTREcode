import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform, temporaryDatabaseFile } from '@notrecode/storage-test/database'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { runKind, runsStop, runsGet, runsPlugin, runsStart } from '@notrecode/runs'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesSend, threadsCreate, threadsLink } from '@notrecode/threads/contracts'
import { Clock, Effect, Fiber, Layer, Queue, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentRun } from '../src/contracts.ts'
import {
  questionOperations,
  QuestionStored,
  questionsAnswer,
  questionsAnswerMany,
  questionsAnswerSubagent,
  questionsAsk,
  questionsGet,
  questionsList,
  type QuestionsOptions,
} from '../src/question-contracts.ts'
import { questionContributions } from '../src/questions.ts'

/**
 * A turn stopped, or over for another reason, while its question was open: the person's answer reaches the agent as a
 * message and starts one turn. Nothing but an answer given after the Stop starts a stopped thread again.
 */

const alice = human('alice')
const askingKind = 'fixture.asking.turn'
const Ask = Schema.Struct({ threadId: Schema.String, runId: Schema.String, ask: questionsAsk.input })

/** Where a fixture server stops: while it tells an answer (before the message is stored, before the turn starts), or before the asking call waits. */
type StopsBefore = 'message' | 'start' | 'wait'
const noMessage = 'stopped before the message'

const fixtures = (starts: Queue.Queue<string>, stopsBefore: StopsBefore | undefined) =>
  definePlugin({
    id: 'fixture-asking',
    version: '1.0.0',
    operations: [toolsExposed, agentRun],
    setup: Effect.succeed([
      contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
      ...runKind({
        kind: askingKind,
        description: 'A fixture turn that asks, waits for the answer, and goes on for ever after a question it does not wait for.',
        input: Ask,
        output: Schema.Struct({}),
        run: input =>
          Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(questionsAsk, input.ask)).pipe(
            asked => (stopsBefore === 'wait' ? Effect.provideService(asked, QuestionStored, () => Effect.never) : asked),
            withInvocation(agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread: input.threadId }, correlationId: input.runId })),
            Effect.orDie,
            Effect.andThen(input.ask.wait === false ? Effect.never : Effect.succeed({})),
          ),
      }),
      contribute(agentRun).impl({
        name: 'counted',
        run: input =>
          Queue.offer(starts, input.threadId).pipe(
            Effect.andThen(stopsBefore === 'start' ? Effect.never : Effect.succeed({ runId: 'next', started: true, state: 'queued' as const })),
          ),
      }),
      ...(stopsBefore === 'message'
        ? [
            contribute(messagesSend).around({
              name: 'stops-before-the-message',
              band: 'policy',
              wrap: next => input =>
                input.once?.startsWith('questions.answers:') === true ? Effect.andThen(Queue.offer(starts, noMessage), Effect.die(noMessage)) : next(input),
            }),
          ]
        : []),
    ]),
  })

/** One server on the database file, with the starts it asked for. */
const server = (filename: string, options: QuestionsOptions = {}, stopsBefore?: StopsBefore) =>
  Effect.gen(function* () {
    const starts = yield* Queue.unbounded<string>()
    const services = yield* Layer.build(SqlitePlatform.node({ filename }))
    const kernel = yield* makeKernelWithBus([
      uiHostPlugin(),
      threadsPlugin,
      runsPlugin(),
      fixtures(starts, stopsBefore),
      definePlugin({
        id: 'agent-loop',
        version: '0.0.0',
        operations: questionOperations,
        setup: questionContributions({ pollMillis: 10, sweepMillis: 600_000, ...options }),
      }),
    ]).pipe(Effect.provideContext(services))

    return { kernel, starts, services }
  }).pipe(Effect.provide(NodeServices.layer))

const newThread = (kernel: KernelShape) => Effect.map(kernel.invoke(threadsCreate, { title: 'Ship' }).pipe(withInvocation(alice)), thread => thread.id)

/** Starts a turn that asks, and gives its questions once they are stored. */
const askIn = (kernel: KernelShape, threadId: string, ask: typeof questionsAsk.input.Type, runId = `run-${threadId}`) =>
  Effect.gen(function* () {
    const running = yield* kernel
      .invoke(runsStart, { kind: askingKind, input: { threadId, runId, ask }, runId, threadId })
      .pipe(withInvocation(alice), Effect.forkScoped)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the turn's insert, yielding between reads
    while (true) {
      const questions = (yield* kernel.invoke(questionsList, { threadId }).pipe(withInvocation(alice))).filter(each => each.runId === runId)
      const [question] = questions
      if (question !== undefined) return { runId, question, questions, running }
      yield* Effect.yieldNow
    }
  })

const stop = (kernel: KernelShape, runId: string) =>
  Effect.gen(function* () {
    yield* kernel.invoke(runsStop, { runId, force: true }).pipe(withInvocation(alice))
    const run = yield* kernel.invoke(runsGet, { runId }).pipe(withInvocation(alice))
    assert.strictEqual(run.state, 'cancelled')
  })

/** What the thread says about answers, one text per message. */
const answersIn = (kernel: KernelShape, thread: string) =>
  kernel.invoke(messagesList, { thread, limit: 50 }).pipe(
    withInvocation(alice),
    Effect.map(page =>
      page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' && part.text.includes('answer]') ? [part.text] : []))),
    ),
  )

/** Waits until every answer was told. */
const nothingOwed = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the teller's record, one read per round
    while ((yield* sql`SELECT id FROM inbox_questions WHERE tell_at IS NOT NULL`).length > 0) yield* Effect.yieldNow
  })

const once = { question: 'Ship on Friday?', options: [{ label: 'yes' }, { label: 'no' }] }
const team = { ...once, question: 'Tell the team?' }
const notes = { ...once, question: 'Write the notes?' }
const recommended = { question: 'Ship on Friday?', options: [{ label: 'yes', recommended: true }, { label: 'no' }] }

/** Another thread, asked, stopped and then answered: its start comes after every start this server already asked for. */
const answeredAfterStop = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const thread = yield* newThread(kernel)
    const { question, runId } = yield* askIn(kernel, thread, { questions: [once] })
    yield* stop(kernel, runId)
    yield* kernel.invoke(questionsAnswer, { id: question.id, selected: ['yes'] }).pipe(withInvocation(alice))

    return thread
  })

/** A thread whose form was answered after a Stop, by a server that stopped before it stored the message. */
const untold = (filename: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { kernel, starts } = yield* server(filename, {}, 'message')
      const thread = yield* newThread(kernel)
      const { questions, runId } = yield* askIn(kernel, thread, { questions: [once, team] })
      yield* stop(kernel, runId)
      yield* kernel.invoke(questionsAnswerMany, { answers: questions.map(({ id }) => ({ id, selected: ['yes'] })) }).pipe(withInvocation(alice))
      assert.strictEqual(yield* Queue.take(starts), noMessage)

      return thread
    }),
  )

/** Reads a question until it is no longer open: the sweep settles it. */
const settled = (kernel: KernelShape, id: string) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the sweep's write, one read per round
    while (true) {
      const found = yield* kernel.invoke(questionsGet, { id }).pipe(withInvocation(alice))
      if (found.status !== 'open') return found
      yield* Effect.yieldNow
    }
  })

describe('a question whose turn was stopped', () => {
  it.live('posts the parent answer once without restarting a stopped subagent', () =>
    Effect.gen(function* () {
      const { kernel, starts } = yield* server(yield* temporaryDatabaseFile('parent.db'), { parentWindowSeconds: 60 })
      const parent = yield* newThread(kernel)
      const thread = yield* newThread(kernel)
      yield* kernel.invoke(threadsLink, { threadId: thread, parentId: parent, kind: 'delegation' }).pipe(withInvocation(alice))
      const { question, runId } = yield* askIn(kernel, thread, { questions: [once] })
      assert.strictEqual(yield* Queue.take(starts), parent)
      yield* stop(kernel, runId)
      yield* kernel
        .invoke(questionsAnswerSubagent, { id: question.id, selected: ['yes'] })
        .pipe(withInvocation(agent('agent:lead', { onBehalfOf: alice.participant, scope: { thread: parent }, correlationId: 'run-parent' })))
      const said = yield* answersIn(kernel, thread)
      assert.lengthOf(said, 1)
      assert.include(said[0], 'yes')
      assert.strictEqual(yield* Queue.size(starts), 0)
    }).pipe(Effect.scoped),
  )

  it.live('stays open, and the answer is a message in the thread that starts one turn', () =>
    Effect.gen(function* () {
      const { kernel, starts } = yield* server(yield* temporaryDatabaseFile('stopped.db'))
      const thread = yield* newThread(kernel)
      const { question, runId } = yield* askIn(kernel, thread, { questions: [once] })
      yield* stop(kernel, runId)
      assert.strictEqual((yield* kernel.invoke(questionsGet, { id: question.id }).pipe(withInvocation(alice))).status, 'open')

      yield* kernel.invoke(questionsAnswer, { id: question.id, selected: ['yes'] }).pipe(withInvocation(alice))

      assert.strictEqual(yield* Queue.take(starts), thread)
      const said = yield* answersIn(kernel, thread)
      assert.strictEqual(said.length, 1)
      assert.include(said[0], 'yes')
      assert.notInclude(said[0], 'expired')
      // The same press again is the same answer: nothing is told twice.
      yield* kernel.invoke(questionsAnswer, { id: question.id, selected: ['yes'] }).pipe(withInvocation(alice))
      assert.strictEqual((yield* answersIn(kernel, thread)).length, 1)
      assert.strictEqual(yield* Queue.size(starts), 0)
    }).pipe(Effect.scoped),
  )

  it.live('starts nothing when the person skips it', () =>
    Effect.gen(function* () {
      const { kernel, starts } = yield* server(yield* temporaryDatabaseFile('skipped.db'))
      const thread = yield* newThread(kernel)
      const { question, runId } = yield* askIn(kernel, thread, { questions: [once] })
      yield* stop(kernel, runId)

      const skipped = yield* kernel.invoke(questionsAnswer, { id: question.id }).pipe(withInvocation(alice))

      assert.strictEqual(skipped.status, 'skipped')
      assert.deepStrictEqual(yield* answersIn(kernel, thread), [])
      assert.strictEqual(yield* Queue.size(starts), 0)
    }).pipe(Effect.scoped),
  )

  for (const asked of [
    { name: 'expires', ask: { questions: [once], timeoutSeconds: 2 }, status: 'expired', messages: 0 },
    { name: 'times out on its recommended option', ask: { questions: [recommended], timeoutSeconds: 2 }, status: 'answered', messages: 0 },
    {
      name: 'was asked without waiting and times out on its recommended option',
      ask: { questions: [recommended], timeoutSeconds: 2, wait: false },
      status: 'answered',
      messages: 1,
    },
  ])
    it.live(`starts nothing when it ${asked.name}`, () =>
      Effect.gen(function* () {
        const { kernel, starts } = yield* server(yield* temporaryDatabaseFile('expired.db'), { sweepMillis: 200 })
        const thread = yield* newThread(kernel)
        const { question, runId } = yield* askIn(kernel, thread, asked.ask)
        yield* stop(kernel, runId)

        assert.strictEqual((yield* settled(kernel, question.id)).status, asked.status)

        // The next start is that of another thread, whose question a person answers afterwards.
        const other = yield* answeredAfterStop(kernel)
        assert.strictEqual(yield* Queue.take(starts), other)
        assert.strictEqual((yield* answersIn(kernel, thread)).length, asked.messages)
      }).pipe(Effect.scoped),
    )

  it.live('expires in time when the turn was stopped after the question was stored and before its call waited', () =>
    Effect.gen(function* () {
      const { kernel } = yield* server(yield* temporaryDatabaseFile('unwaited.db'), { sweepMillis: 20 }, 'wait')
      const thread = yield* newThread(kernel)
      const { question, runId } = yield* askIn(kernel, thread, { questions: [once], timeoutSeconds: 1 })
      yield* stop(kernel, runId)

      assert.strictEqual((yield* settled(kernel, question.id)).status, 'expired')
    }).pipe(Effect.scoped),
  )

  it.live('is told by the next server when the first one stopped before it started the turn, and by one server only', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabaseFile('restart.db')
      const thread = yield* Effect.scoped(
        Effect.gen(function* () {
          const { kernel, starts } = yield* server(filename, {}, 'start')
          const asked = yield* answeredAfterStop(kernel)
          assert.strictEqual(yield* Queue.take(starts), asked)

          return asked
        }),
      )
      const left = yield* server(filename, { sweepMillis: 20 })
      const right = yield* server(filename, { sweepMillis: 20 })
      const sql = yield* Effect.provideContext(Effect.service(SqlClient.SqlClient), left.services)
      const owed = Effect.map(sql`SELECT id FROM inbox_questions WHERE tell_at IS NOT NULL`, found => found.length)
      assert.strictEqual(yield* owed, 1, 'the answer is still owed to the agent')
      // The minute an answer waits for its call is over.
      yield* sql`UPDATE inbox_questions SET tell_at = 1 WHERE tell_at IS NOT NULL`

      assert.strictEqual(yield* Effect.raceFirst(Queue.take(left.starts), Queue.take(right.starts)), thread)
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the start's record, one read per round
      while ((yield* owed) > 0) yield* Effect.yieldNow
      const others = [yield* answeredAfterStop(left.kernel), yield* answeredAfterStop(right.kernel)]
      assert.deepStrictEqual([yield* Queue.take(left.starts), yield* Queue.take(right.starts)], others)
      assert.strictEqual((yield* answersIn(left.kernel, thread)).length, 1)
    }).pipe(Effect.scoped),
  )

  it.live('is posted by the sweep, and starts nothing, when the turn was stopped just as the answer came', () =>
    Effect.gen(function* () {
      const { kernel, starts, services } = yield* server(yield* temporaryDatabaseFile('unheard.db'), { sweepMillis: 20 })
      const sql = yield* Effect.provideContext(Effect.service(SqlClient.SqlClient), services)
      const thread = yield* newThread(kernel)
      const { question, runId } = yield* askIn(kernel, thread, { questions: [once] })
      yield* stop(kernel, runId)
      // The answer as it was stored while the turn still ran: nobody was told.
      const answered = { ...question, status: 'answered', answer: { selected: ['no'], custom: null, by: alice.participant.id, at: question.createdAt - 1 } }
      yield* sql`UPDATE inbox_questions SET status = 'answered', question = ${JSON.stringify(answered)}, tell_at = 1, tell_send = 'earlier' WHERE id = ${question.id}`

      yield* nothingOwed(sql)
      const said = yield* answersIn(kernel, thread)
      assert.strictEqual(said.length, 1)
      assert.include(said[0], 'no')
      assert.notInclude(said[0], 'ended before the answer')
      const other = yield* answeredAfterStop(kernel)
      assert.strictEqual(yield* Queue.take(starts), other)
    }).pipe(Effect.scoped),
  )

  it.live('starts nothing for the part of its form answered before Stop, until the person answers the rest', () =>
    Effect.gen(function* () {
      const { kernel, starts, services } = yield* server(yield* temporaryDatabaseFile('partly.db'), { sweepMillis: 20 })
      const sql = yield* Effect.provideContext(Effect.service(SqlClient.SqlClient), services)
      const thread = yield* newThread(kernel)
      const { questions, runId } = yield* askIn(kernel, thread, { questions: [once, team] })
      const [first, second] = questions.map(question => question.id)
      const { answer } = yield* kernel.invoke(questionsAnswer, { id: first ?? '', selected: ['yes'] }).pipe(withInvocation(alice))
      // The Stop comes in a later millisecond than the press.
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the clock to pass the press
      while ((yield* Clock.currentTimeMillis) <= (answer?.at ?? 0)) yield* Effect.yieldNow
      yield* stop(kernel, runId)
      // The minute after the press is over.
      yield* sql`UPDATE inbox_questions SET tell_at = 1 WHERE tell_at IS NOT NULL`
      yield* nothingOwed(sql)

      const [said, ...more] = yield* answersIn(kernel, thread)
      assert.deepStrictEqual(more, [])
      assert.include(said, `Question ${first ?? '?'}`)
      assert.notInclude(said, 'ended before the answer')
      const other = yield* answeredAfterStop(kernel)
      assert.strictEqual(yield* Queue.take(starts), other, 'the stopped thread started nothing')

      yield* kernel.invoke(questionsAnswer, { id: second ?? '', selected: ['no'] }).pipe(withInvocation(alice))
      assert.strictEqual(yield* Queue.take(starts), thread)
      assert.strictEqual((yield* answersIn(kernel, thread)).length, 2)
    }).pipe(Effect.scoped),
  )

  it.live('and answered as a whole form, is one message with every answer and one turn', () =>
    Effect.gen(function* () {
      const { kernel, starts } = yield* server(yield* temporaryDatabaseFile('form.db'))
      const thread = yield* newThread(kernel)
      const { questions, runId } = yield* askIn(kernel, thread, { questions: [once, team, notes] })
      yield* stop(kernel, runId)

      const [first, second, third] = questions.map(question => question.id)
      assert.isDefined(third)
      yield* kernel
        .invoke(questionsAnswerMany, {
          answers: [{ id: first ?? '', selected: ['yes'] }, { id: second ?? '', selected: ['no'], custom: 'after the demo' }, { id: third ?? '' }],
        })
        .pipe(withInvocation(alice))

      assert.strictEqual(yield* Queue.take(starts), thread)
      const said = yield* answersIn(kernel, thread)
      assert.strictEqual(said.length, 1)
      for (const id of [first, second, third]) assert.include(said[0], `Question ${id ?? '?'}`)
      assert.include(said[0], 'asked in a turn that ended before the answer')
      assert.strictEqual(yield* Queue.size(starts), 0)
    }).pipe(Effect.scoped),
  )

  it.live('starts nothing when every question of its form is skipped', () =>
    Effect.gen(function* () {
      const { kernel, starts } = yield* server(yield* temporaryDatabaseFile('form-skipped.db'))
      const thread = yield* newThread(kernel)
      const { questions, runId } = yield* askIn(kernel, thread, { questions: [once, team] })
      yield* stop(kernel, runId)

      yield* kernel.invoke(questionsAnswerMany, { answers: questions.map(question => ({ id: question.id })) }).pipe(withInvocation(alice))

      const other = yield* answeredAfterStop(kernel)
      assert.strictEqual(yield* Queue.take(starts), other)
      assert.deepStrictEqual(yield* answersIn(kernel, thread), [])
    }).pipe(Effect.scoped),
  )

  it.live('and answered together with a question a live call waits on, tells that call nothing twice', () =>
    Effect.gen(function* () {
      const { kernel, starts, services } = yield* server(yield* temporaryDatabaseFile('mixed.db'))
      const sql = yield* Effect.provideContext(Effect.service(SqlClient.SqlClient), services)
      const thread = yield* newThread(kernel)
      const stopped = yield* askIn(kernel, thread, { questions: [once] })
      yield* stop(kernel, stopped.runId)
      const live = yield* askIn(kernel, thread, { questions: [team] }, `later-${thread}`)

      yield* kernel
        .invoke(questionsAnswerMany, {
          answers: [
            { id: stopped.question.id, selected: ['yes'] },
            { id: live.question.id, selected: ['no'] },
          ],
        })
        .pipe(withInvocation(alice))
      yield* Fiber.join(live.running)

      assert.strictEqual(yield* Queue.take(starts), thread)
      const said = yield* answersIn(kernel, thread)
      assert.strictEqual(said.length, 1)
      assert.include(said[0], stopped.question.id)
      assert.notInclude(said[0], live.question.id)
      yield* nothingOwed(sql)
    }).pipe(Effect.scoped),
  )

  it.live('is told once after two servers took the answers and stopped before the message was stored', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabaseFile('claimed.db')
      const thread = yield* untold(filename)
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { starts, services } = yield* server(filename, { sweepMillis: 20 }, 'message')
          const sql = yield* Effect.provideContext(Effect.service(SqlClient.SqlClient), services)
          yield* sql`UPDATE inbox_questions SET tell_at = 1 WHERE tell_at IS NOT NULL`
          assert.strictEqual(yield* Queue.take(starts), noMessage)
        }),
      )
      const { kernel, starts, services } = yield* server(filename, { sweepMillis: 20 })
      const sql = yield* Effect.provideContext(Effect.service(SqlClient.SqlClient), services)
      assert.deepStrictEqual(yield* answersIn(kernel, thread), [])
      yield* sql`UPDATE inbox_questions SET tell_at = 1 WHERE tell_at IS NOT NULL`

      assert.strictEqual(yield* Queue.take(starts), thread)
      const said = yield* answersIn(kernel, thread)
      assert.strictEqual(said.length, 1)
      assert.include(said[0], '2 answers, sent together')
      const other = yield* answeredAfterStop(kernel)
      assert.strictEqual(yield* Queue.take(starts), other)
      assert.strictEqual((yield* answersIn(kernel, thread)).length, 1)
    }).pipe(Effect.scoped),
  )

  it.live('reads open questions in order without scanning the history or sorting', () =>
    Effect.gen(function* () {
      const { services } = yield* server(yield* temporaryDatabaseFile('open-plan.db'))
      const sql = yield* Effect.provideContext(Effect.service(SqlClient.SqlClient), services)
      const all = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN SELECT question FROM inbox_questions
        WHERE status = 'open' ORDER BY created_at ASC, rowid ASC`
      const older = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN SELECT question FROM inbox_questions
        WHERE status = 'open' AND created_at < ${1000} ORDER BY created_at ASC, rowid ASC`
      assert.deepStrictEqual(
        all.map(row => row.detail),
        ['SCAN inbox_questions USING INDEX inbox_questions_open'],
      )
      assert.deepStrictEqual(
        older.map(row => row.detail),
        ['SEARCH inbox_questions USING INDEX inbox_questions_open (created_at<?)'],
      )
    }).pipe(Effect.scoped),
  )

  it.live('is told when its answers were stored by the version that marked them as due', () =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabaseFile('carried.db')
      const thread = yield* untold(filename)
      yield* Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* Effect.service(SqlClient.SqlClient)
          // The table as migration 006 left it.
          yield* sql`UPDATE inbox_questions SET question = json_set(question, '$.answerDue', tell_send) WHERE tell_at IS NOT NULL`
          yield* sql`DROP INDEX inbox_questions_tell`
          yield* sql`ALTER TABLE inbox_questions DROP COLUMN tell_at`
          yield* sql`ALTER TABLE inbox_questions DROP COLUMN tell_send`
          yield* sql`CREATE INDEX inbox_questions_answer_due ON inbox_questions (status, created_at) WHERE json_extract(question, '$.answerDue') IS NOT NULL`
          yield* sql`DELETE FROM _migrations WHERE plugin = 'agent-loop-questions' AND id = '007-questions-tell'`
        }).pipe(Effect.provide(SqlitePlatform.node({ filename }))),
      )

      const { kernel, starts } = yield* server(filename, { sweepMillis: 20 })

      assert.strictEqual(yield* Queue.take(starts), thread)
      const said = yield* answersIn(kernel, thread)
      assert.strictEqual(said.length, 1)
      assert.include(said[0], '2 answers, sent together')
    }).pipe(Effect.scoped),
  )
})

describe('a question whose turn still waits', () => {
  it.live('gives the answer to that turn alone', () =>
    Effect.gen(function* () {
      const { kernel, starts, services } = yield* server(yield* temporaryDatabaseFile('live.db'), { sweepMillis: 20 })
      const sql = yield* Effect.provideContext(Effect.service(SqlClient.SqlClient), services)
      const thread = yield* newThread(kernel)
      const { question, running } = yield* askIn(kernel, thread, { questions: [once] })

      yield* kernel.invoke(questionsAnswer, { id: question.id, selected: ['yes'] }).pipe(withInvocation(alice))
      yield* Fiber.join(running)

      assert.deepStrictEqual(yield* sql`SELECT id FROM inbox_questions WHERE tell_at IS NOT NULL`, [])
      const other = yield* answeredAfterStop(kernel)
      assert.strictEqual(yield* Queue.take(starts), other)
      assert.deepStrictEqual(yield* answersIn(kernel, thread), [])
    }).pipe(Effect.scoped),
  )
})

describe('waiting on a question already left with the person', () => {
  for (const restart of [false, true]) {
    it.live(
      restart
        ? 'keeps one question across restart and bounds the new wait by the default'
        : 'bounds the new wait by its explicit timeout without taking the recommendation',
      () =>
        Effect.gen(function* () {
          const filename = yield* temporaryDatabaseFile('shared.db')
          const who = (thread: string) => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: 'run-shared' })
          const start = Effect.gen(function* () {
            const { kernel } = yield* server(filename)
            const thread = yield* newThread(kernel)
            const first = yield* kernel.invoke(questionsAsk, { questions: [recommended], wait: false }).pipe(withInvocation(who(thread)))

            return { kernel, thread, id: first.questionId }
          })
          const first = yield* restart ? Effect.scoped(start) : start
          const kernel = restart ? (yield* server(filename, { defaultTimeoutSeconds: 1 })).kernel : first.kernel
          const history = kernel.invoke(messagesList, { thread: first.thread }).pipe(withInvocation(alice))
          const before = yield* history
          const wait = kernel
            .invoke(questionsAsk, { questions: [recommended], wait: true, ...(restart ? {} : { timeoutSeconds: 1 }) })
            .pipe(withInvocation(who(first.thread)), Effect.timeout('4 seconds'))
          const outcome = yield* wait
          assert.deepStrictEqual((yield* history).messages, before.messages, 'waiting did not post another prompt')
          assert.strictEqual(outcome.questionId, first.id)
          assert.strictEqual(outcome.status, 'expired')
          const open = yield* kernel.invoke(questionsList, { threadId: first.thread }).pipe(withInvocation(alice))
          assert.deepStrictEqual(
            open.map(question => [question.id, question.status, question.expiresAt]),
            [[first.id, 'open', null]],
          )
          yield* kernel.invoke(questionsAnswer, { id: first.id, selected: ['no'] }).pipe(withInvocation(alice))
          const resumed = yield* wait
          assert.strictEqual(resumed.questionId, first.id)
          assert.deepStrictEqual(resumed.selected, ['no'])
        }).pipe(Effect.scoped),
    )
  }
})

describe('a question an MCP client asked without waiting, from no run', () => {
  const program = (thread: string) => agent('mcp:program', { onBehalfOf: alice.participant, scope: { thread }, correlationId: 'mcp-call' })

  it.live('is in its thread at once as one answers record, which wakes that thread once, and a second press tells nothing again', () =>
    Effect.gen(function* () {
      const { kernel, starts } = yield* server(yield* temporaryDatabaseFile('mcp.db'))
      const thread = yield* newThread(kernel)
      const asked = yield* kernel.invoke(questionsAsk, { questions: [once], threadId: thread, wait: false }).pipe(withInvocation(program(thread)))

      yield* kernel.invoke(questionsAnswer, { id: asked.questionId, selected: ['yes'] }).pipe(withInvocation(alice))

      // Before, nothing was in the thread until the sweep a minute later.
      const said = yield* answersIn(kernel, thread)
      assert.strictEqual(said.length, 1)
      assert.include(said[0], 'yes')
      const records = (yield* kernel.invoke(messagesList, { thread, limit: 50 }).pipe(withInvocation(alice))).messages.filter(message =>
        message.parts.some(part => part._tag === 'Extension' && part.kind === 'agent-loop.answers'),
      )
      assert.strictEqual(records.length, 1)
      assert.strictEqual(records[0]?.author.kind, 'human')
      assert.strictEqual(yield* Queue.take(starts), thread)

      yield* kernel.invoke(questionsAnswer, { id: asked.questionId, selected: ['yes'] }).pipe(withInvocation(alice))
      assert.strictEqual((yield* answersIn(kernel, thread)).length, 1)
      // The next start is another thread's: this one was woken once.
      const other = yield* answeredAfterStop(kernel)
      assert.strictEqual(yield* Queue.take(starts), other)
    }).pipe(Effect.scoped),
  )

  it.live('that waits for its answer gets it from its call, with no record in the thread', () =>
    Effect.gen(function* () {
      const { kernel } = yield* server(yield* temporaryDatabaseFile('mcp-waits.db'))
      const thread = yield* newThread(kernel)
      const asking = yield* kernel.invoke(questionsAsk, { questions: [once], threadId: thread }).pipe(withInvocation(program(thread)), Effect.forkScoped)
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the call's insert, yielding between reads
      while ((yield* kernel.invoke(questionsList, { threadId: thread }).pipe(withInvocation(alice))).length === 0) yield* Effect.yieldNow
      const [question] = yield* kernel.invoke(questionsList, { threadId: thread }).pipe(withInvocation(alice))

      yield* kernel.invoke(questionsAnswer, { id: question?.id ?? '', selected: ['no'] }).pipe(withInvocation(alice))

      assert.deepStrictEqual((yield* Fiber.join(asking)).selected, ['no'])
      assert.deepStrictEqual(yield* answersIn(kernel, thread), [])
    }).pipe(Effect.scoped),
  )
})
