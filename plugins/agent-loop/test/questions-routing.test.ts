import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { makeInboxPlugin } from '@notrecode/inbox'
import { inboxList } from '@notrecode/inbox/contracts'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate, threadsLink } from '@notrecode/threads/contracts'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { Effect, Fiber, Ref, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentRun } from '../src/contracts.ts'
import {
  AskedOnRunCard,
  questionOperations,
  questionsAnswer,
  questionsAnswerSubagent,
  questionsAsk,
  questionsEscalate,
  questionsGet,
  questionsList,
  questionsPending,
  type QuestionsOptions,
} from '../src/question-contracts.ts'
import { questionNotificationKinds } from '../src/notification.ts'
import { questionContributions } from '../src/questions.ts'

/**
 * Where a question goes and how several meet: questions waiting in one thread share one inbox row and one form in ask
 * order; a subagent's question goes to the agent that delegated its thread first, which answers it or passes it up to the
 * person; and an unanswered question takes its recommended option when it times out.
 */

const alice = human('alice')

const database = temporaryDatabase('questions-routing.db')

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** Records each turn started to wake a parent agent: the thread it woke and the message it was woken with. */
const wakesPlugin = (wakes: Ref.Ref<ReadonlyArray<{ readonly threadId: string; readonly text: string }>>) =>
  definePlugin({
    id: 'wakes',
    version: '1.0.0',
    operations: [agentRun],
    setup: Effect.succeed([
      contribute(agentRun).impl({
        name: 'wakes',
        strength: 'default',
        run: input =>
          Ref.update(wakes, seen => [
            ...seen,
            { threadId: input.threadId, text: (input.message?.parts ?? []).map(part => (part._tag === 'Text' ? part.text : '')).join('') },
          ]).pipe(Effect.as({ runId: `wake-${input.threadId}`, started: true, state: 'queued' as const })),
      }),
    ]),
  })

const agentIn = (thread: string, runId: string, id = 'agent:coder'): Invocation =>
  agent(id, { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

const withQuestions = <A, E>(
  options: QuestionsOptions & { readonly wake?: boolean },
  body: (
    kernel: KernelShape,
    wakes: Ref.Ref<ReadonlyArray<{ readonly threadId: string; readonly text: string }>>,
  ) => Effect.Effect<A, E, Scope.Scope | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const wakes = yield* Ref.make<ReadonlyArray<{ readonly threadId: string; readonly text: string }>>([])
    const { wake, ...settings } = options
    const kernel = yield* makeKernelWithBus([
      exposureBase,
      uiHostPlugin(),
      threadsPlugin,
      runsPlugin(),
      makeInboxPlugin({ notificationKinds: [...questionNotificationKinds] }),
      definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions(settings) }),
      ...(wake === false ? [] : [wakesPlugin(wakes)]),
    ])
    return yield* body(kernel, wakes)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

const createThread = (kernel: KernelShape, title: string) => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(alice))

/** A subagent thread under `parent`, as delegation links them. */
const delegated = (kernel: KernelShape, parent: string, title: string) =>
  Effect.gen(function* () {
    const child = yield* createThread(kernel, title)
    yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent, kind: 'delegation' }).pipe(withInvocation(alice))

    return child
  })

/** Waits until `count` questions are stored for alice, oldest first. */
const storedQuestions = (kernel: KernelShape, count: number) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's inserts, yielding between reads
    while (true) {
      const listed = yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))
      if (listed.length >= count) return listed.toReversed()
      yield* Effect.yieldNow
    }
  })

/** Waits until `check` holds on a fresh read, so an assertion never races the asking fiber. */
const eventually = <A, E, R>(read: Effect.Effect<A, E, R>, check: (value: A) => boolean) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- polls another fiber's writes, yielding between reads
    while (true) {
      const value = yield* read
      if (check(value)) return value
      yield* Effect.yieldNow
    }
  })

const questionRows = (kernel: KernelShape) =>
  kernel.invoke(inboxList, {}).pipe(
    withInvocation(alice),
    Effect.map(listed => listed.items.filter(item => item.notification?.kind === 'questions.asked' && (item.resolvedAt ?? null) === null)),
  )

describe('questions waiting together', () => {
  it.live('two asks in one thread share one inbox row and one form, in the order they were asked', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel, 'Release')
        const first = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Which database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-1')), Effect.forkScoped)
        yield* storedQuestions(kernel, 1)
        const second = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Tag the release?', options: [{ label: 'Yes' }, { label: 'No' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-2')), Effect.forkScoped)
        const [database, release] = yield* storedQuestions(kernel, 2)

        const form = yield* kernel.invoke(questionsPending, { threadId: thread.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          form.map(question => question.question),
          ['Which database?', 'Tag the release?'],
        )
        const rows = yield* eventually(questionRows(kernel), found => found.length === 1 && found[0]?.body.includes('Tag the release?') === true)
        assert.strictEqual(rows[0]?.title, 'Which database?', 'the row leads with the oldest question')
        assert.isBelow(rows[0]?.body.indexOf('Which database?') ?? -1, rows[0]?.body.indexOf('Tag the release?') ?? -1)

        yield* kernel.invoke(questionsAnswer, { id: database?.id ?? '', selected: ['SQLite'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual((yield* Fiber.join(first)).selected, ['SQLite'])
        const left = yield* eventually(questionRows(kernel), found => found.length === 1 && found[0]?.title === 'Tag the release?')
        assert.notInclude(left[0]?.body ?? '', 'Which database?', 'the row carries only what still waits')
        assert.deepStrictEqual(
          (yield* kernel.invoke(questionsPending, { threadId: thread.id }).pipe(withInvocation(alice))).map(question => question.id),
          [release?.id],
        )

        yield* kernel.invoke(questionsAnswer, { id: release?.id ?? '', selected: ['Yes'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual((yield* Fiber.join(second)).selected, ['Yes'])
        yield* eventually(questionRows(kernel), found => found.length === 0)
      }),
    ),
  )

  it.live("a subagent's question passed up joins the top thread's form after the top thread's own, marked with where it came from", () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const top = yield* createThread(kernel, 'Plan')
        const child = yield* delegated(kernel, top.id, 'Migrate the schema')
        yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Keep the old API?', options: [{ label: 'Yes' }, { label: 'No' }] }] })
          .pipe(withInvocation(agentIn(top.id, 'run-top')), Effect.forkScoped)
        yield* storedQuestions(kernel, 1)
        yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Drop the legacy column?', options: [{ label: 'Drop' }, { label: 'Keep' }] }] })
          .pipe(withInvocation(agentIn(child.id, 'run-child', 'agent:migrator')), Effect.forkScoped)
        const [, held] = yield* storedQuestions(kernel, 2)
        assert.deepStrictEqual(held?.heldBy?.threadId, top.id, 'the agent that delegated the thread holds it first')
        assert.deepStrictEqual(
          (yield* kernel.invoke(questionsPending, { threadId: top.id }).pipe(withInvocation(alice))).map(question => question.question),
          ['Keep the old API?'],
          'a question the parent agent holds is not in the person’s form',
        )

        yield* kernel.invoke(questionsEscalate, { id: held?.id ?? '', reason: 'a product decision' }).pipe(withInvocation(agentIn(top.id, 'run-top-2')))
        const form = yield* kernel.invoke(questionsPending, { threadId: top.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          form.map(question => [question.question, question.threadId, question.threadTitle ?? null]),
          [
            ['Keep the old API?', top.id, null],
            ['Drop the legacy column?', child.id, 'Migrate the schema'],
          ],
        )
        assert.deepNestedInclude(form[1] ?? {}, { 'escalation.reason': 'a product decision' })
        const rows = yield* eventually(questionRows(kernel), found => found.length === 1 && found[0]?.body.includes('Drop the legacy column?') === true)
        assert.strictEqual(rows[0]?.thread, top.id)
        assert.include(rows[0]?.body ?? '', `Asked by a subagent in thread ${child.id}.`)
      }),
    ),
  )
})

describe("a subagent's question goes to its parent agent first", () => {
  it.live('the parent agent is woken in its own thread and answers from its context: the person is never asked', () =>
    withQuestions({ pollMillis: 10 }, (kernel, wakes) =>
      Effect.gen(function* () {
        const top = yield* createThread(kernel, 'Plan')
        const child = yield* delegated(kernel, top.id, 'Write the docs')
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [{ question: 'Which tone?', options: [{ label: 'Formal' }, { label: 'Casual', recommended: true }] }],
          })
          .pipe(withInvocation(agentIn(child.id, 'run-child', 'agent:writer')), Effect.forkScoped)
        const [question] = yield* storedQuestions(kernel, 1)
        const [wake] = yield* eventually(Ref.get(wakes), seen => seen.length === 1)
        assert.strictEqual(wake?.threadId, top.id)
        assert.include(wake?.text ?? '', `Your subagent in “Write the docs” (thread ${child.id}) asks:`)
        assert.include(wake?.text ?? '', `${question?.id}: Which tone?`)
        assert.include(wake?.text ?? '', 'Casual (recommended)')

        const stranger = yield* createThread(kernel, 'Elsewhere')
        const refused = yield* kernel
          .invoke(questionsAnswerSubagent, { id: question?.id ?? '', selected: ['Formal'] })
          .pipe(withInvocation(agentIn(stranger.id, 'run-x')), Effect.flip)
        assert.strictEqual(refused._tag, 'QuestionRefused', 'only the agent of the thread that delegated it answers')

        const answered = yield* kernel
          .invoke(questionsAnswerSubagent, { id: question?.id ?? '', selected: ['Formal'] })
          .pipe(withInvocation(agentIn(top.id, 'run-top')))
        assert.deepNestedInclude(answered, { status: 'answered', 'answer.via': 'parent', 'answer.by': 'agent:coder' })
        const outcome = yield* Fiber.join(asking)
        assert.deepStrictEqual(outcome.selected, ['Formal'])
        assert.strictEqual(outcome.answers[0]?.via, 'parent')
        assert.include(outcome.note, 'Your parent agent answered')
        assert.deepStrictEqual(yield* questionRows(kernel), [], 'no inbox row: the person was never asked')
      }),
    ),
  )

  it.live('the parent agent passes it up, and the person answers it in the top thread', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const top = yield* createThread(kernel, 'Plan')
        const child = yield* delegated(kernel, top.id, 'Pick a host')
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Which region?', options: [{ label: 'eu-west' }, { label: 'us-east' }] }] })
          .pipe(withInvocation(agentIn(child.id, 'run-child', 'agent:ops')), Effect.forkScoped)
        const [question] = yield* storedQuestions(kernel, 1)
        assert.deepStrictEqual(yield* questionRows(kernel), [], 'the person is not asked while the parent agent holds it')

        const raised = yield* kernel
          .invoke(questionsEscalate, { id: question?.id ?? '', reason: 'billing is the owner’s call' })
          .pipe(withInvocation(agentIn(top.id, 'run-top')))
        assert.deepStrictEqual(
          raised.map(each => each.id),
          [question?.id],
        )
        assert.isUndefined(raised[0]?.heldBy)
        assert.deepNestedInclude(raised[0] ?? {}, { 'escalation.by': 'agent:coder', 'escalation.reason': 'billing is the owner’s call' })
        const again = yield* kernel
          .invoke(questionsAnswerSubagent, { id: question?.id ?? '', selected: ['eu-west'] })
          .pipe(withInvocation(agentIn(top.id, 'run-top')), Effect.flip)
        assert.strictEqual(again._tag, 'QuestionRefused', 'once passed up, only the person answers it')
        yield* eventually(questionRows(kernel), found => found.length === 1 && found[0]?.thread === top.id)

        yield* kernel.invoke(questionsAnswer, { id: question?.id ?? '', selected: ['us-east'] }).pipe(withInvocation(alice))
        const outcome = yield* Fiber.join(asking)
        assert.deepStrictEqual(outcome.selected, ['us-east'])
        assert.isUndefined(outcome.answers[0]?.via, 'the person answered it')
      }),
    ),
  )

  it.live('a parent agent that neither answers nor passes it up within its window hands it to the person', () =>
    withQuestions({ pollMillis: 10, parentWindowSeconds: 1 }, kernel =>
      Effect.gen(function* () {
        const top = yield* createThread(kernel, 'Plan')
        const child = yield* delegated(kernel, top.id, 'Benchmark')
        yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Run on the M1?', options: [{ label: 'Yes' }, { label: 'No' }] }] })
          .pipe(withInvocation(agentIn(child.id, 'run-child', 'agent:bench')), Effect.forkScoped)
        const [question] = yield* storedQuestions(kernel, 1)
        const raised = yield* eventually(
          kernel.invoke(questionsGet, { id: question?.id ?? '' }).pipe(withInvocation(alice)),
          found => found.heldBy === undefined,
        )
        assert.deepNestedInclude(raised, { 'escalation.by': 'agent-loop', 'escalation.reason': 'the parent agent did not answer in time' })
        yield* eventually(questionRows(kernel), found => found.length === 1)
      }),
    ),
  )

  it.live('with no parent agent to wake, the person is asked at once', () =>
    withQuestions({ pollMillis: 10, wake: false }, kernel =>
      Effect.gen(function* () {
        const top = yield* createThread(kernel, 'Plan')
        const child = yield* delegated(kernel, top.id, 'Lint')
        yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Fix the warnings too?', options: [{ label: 'Yes' }] }] })
          .pipe(withInvocation(agentIn(child.id, 'run-child')), Effect.forkScoped)
        const [question] = yield* storedQuestions(kernel, 1)
        const raised = yield* eventually(
          kernel.invoke(questionsGet, { id: question?.id ?? '' }).pipe(withInvocation(alice)),
          found => found.heldBy === undefined,
        )
        assert.strictEqual(raised.escalation?.reason, 'the parent agent could not be reached')
      }),
    ),
  )
})

describe('a timeout with a recommended option', () => {
  it.live('applies the recommended option as the answer; a question without one still expires', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel, 'Defaults')
        const outcome = yield* kernel
          .invoke(questionsAsk, {
            timeoutSeconds: 1,
            questions: [
              { question: 'Which cache?', header: 'Cache', options: [{ label: 'Redis' }, { label: 'None', recommended: true }] },
              { question: 'Anything else?' },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-defaults')))
        assert.deepStrictEqual(
          outcome.answers.map(answer => [answer.status, answer.selected, answer.via ?? null]),
          [
            ['answered', ['None'], 'recommended'],
            ['expired', [], null],
          ],
        )
        assert.include(outcome.note, 'Which cache? → None (recommended, applied on timeout)')
        const stored = yield* kernel.invoke(questionsGet, { id: outcome.questionId }).pipe(withInvocation(alice))
        assert.deepNestedInclude(stored, { status: 'answered', 'answer.via': 'recommended', 'answer.by': 'agent-loop' })
        assert.deepStrictEqual(
          stored.options.map(option => option.label),
          ['None', 'Redis'],
          'the recommended option reads first',
        )
      }),
    ),
  )

  it('a single-choice question recommends at most one option', () => {
    const decode = Schema.decodeUnknownExit(questionsAsk.input)
    const one = [{ label: 'A', recommended: true }, { label: 'B' }]
    const two = [
      { label: 'A', recommended: true },
      { label: 'B', recommended: true },
    ]
    assert.strictEqual(decode({ questions: [{ question: 'Pick', options: one }] })._tag, 'Success')
    assert.strictEqual(decode({ questions: [{ question: 'Pick', options: two }] })._tag, 'Failure')
    assert.strictEqual(decode({ questions: [{ question: 'Pick', multiSelect: true, options: two }] })._tag, 'Success')
  })
})

describe('answering a question asked without waiting', () => {
  it.live('returns once the answer is stored and posted, while the turn that reads it is still starting', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        exposureBase,
        uiHostPlugin(),
        threadsPlugin,
        runsPlugin(),
        makeInboxPlugin({ notificationKinds: [...questionNotificationKinds] }),
        definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions({ pollMillis: 10 }) }),
        definePlugin({
          id: 'stalled-turns',
          version: '1.0.0',
          operations: [agentRun],
          setup: Effect.succeed([contribute(agentRun).impl({ name: 'stalled', strength: 'default', run: () => Effect.never })]),
        }),
      ])
      const thread = yield* createThread(kernel, 'Detached')
      const asked = yield* kernel
        .invoke(questionsAsk, { questions: [{ question: 'Ship it?', options: [{ label: 'Yes' }] }], wait: false })
        .pipe(withInvocation(agentIn(thread.id, 'run-detached')))
      const answered = yield* kernel
        .invoke(questionsAnswer, { id: asked.questionId, selected: ['Yes'] })
        .pipe(withInvocation(alice), Effect.timeout('2 seconds'))
      assert.strictEqual(answered.status, 'answered')
    }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('marks the question a CLI run parks on, so only the run card answers it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        exposureBase,
        uiHostPlugin(),
        threadsPlugin,
        runsPlugin(),
        makeInboxPlugin({ notificationKinds: [...questionNotificationKinds] }),
        definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions({ pollMillis: 10 }) }),
      ])
      const thread = yield* createThread(kernel, 'Run card')
      const ask = (question: string) =>
        kernel
          .invoke(questionsAsk, { questions: [{ question, options: [{ label: 'Yes' }] }], wait: false })
          .pipe(withInvocation(agentIn(thread.id, `run-${question}`)))
      const parked = yield* ask('Parked?').pipe(Effect.provideService(AskedOnRunCard, true))
      const plain = yield* ask('Plain?')
      assert.strictEqual((yield* kernel.invoke(questionsGet, { id: parked.questionId }).pipe(withInvocation(alice))).onRunCard, true)
      assert.strictEqual((yield* kernel.invoke(questionsGet, { id: plain.questionId }).pipe(withInvocation(alice))).onRunCard, undefined)
    }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
