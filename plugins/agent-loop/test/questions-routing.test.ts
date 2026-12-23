import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { makeInboxPlugin } from '@notrecode/inbox'
import { makeHttpApp, mcpPlugin } from '@notrecode/mcp'
import { inboxList } from '@notrecode/inbox/contracts'
import { runKind, runsPlugin, runsStart } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { type MessagePart, messagesList, messagesSend, threadsArchive, threadsCreate, threadsLink } from '@notrecode/threads/contracts'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { uiContextCards, uiContextCardsChanges } from '@notrecode/runtime-contracts/context-cards'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { approvalsPlugin } from '@notrecode/tools-core'
import { layerStaticTokens } from '@notrecode/transport'
import { Effect, Fiber, Ref, Schema, type Scope, Stream } from 'effect'
import { HttpEffect } from 'effect/http'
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
import { hasPending } from '../src/turn.ts'
import { type DecideOutcome, decideAsk } from '@notrecode/decide/contracts'
import { forwardedCallerHeader } from '../../mcp/src/forward.ts'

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

/** One `agent.run` as the fake agent program got it. */
interface Wake {
  readonly threadId: string
  readonly text: string
  readonly parts?: ReadonlyArray<MessagePart>
  readonly from?: Participant
}

/** Records each turn started to wake a parent agent: the thread it woke and the message it was woken with. */
const wakesPlugin = (wakes: Ref.Ref<ReadonlyArray<Wake>>) =>
  definePlugin({
    id: 'wakes',
    version: '1.0.0',
    operations: [agentRun],
    setup: Effect.succeed([
      contribute(agentRun).impl({
        name: 'wakes',
        strength: 'default',
        run: input =>
          Effect.flatMap(CurrentInvocation, ({ participant }) =>
            Ref.update(wakes, seen => [
              ...seen,
              {
                threadId: input.threadId,
                text: (input.message?.parts ?? []).map(part => (part._tag === 'Text' ? part.text : '')).join(''),
                parts: input.message?.parts ?? [],
                from: participant,
              },
            ]),
          ).pipe(Effect.as({ runId: `wake-${input.threadId}`, started: true, state: 'queued' as const })),
      }),
    ]),
  })

const cliAgent = 'fixture-cli'
const cliTurn = `agent.external.${cliAgent}`

/** Threads served by one agent program: a turn starts only when its agent is named, as in a thread that never picked one. */
const cliPlugin = (wakes: Ref.Ref<ReadonlyArray<Wake>>) =>
  definePlugin({
    id: 'fixture-cli',
    version: '1.0.0',
    operations: [agentRun],
    setup: Effect.succeed([
      ...runKind({
        kind: cliTurn,
        description: 'A turn of the fixture agent program.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: () => Effect.succeed({}),
      }),
      contribute(agentRun).impl({
        name: cliAgent,
        strength: 'normal',
        match: { keys: [cliAgent] },
        run: input =>
          Ref.update(wakes, seen => [
            ...seen,
            { threadId: input.threadId, text: (input.message?.parts ?? []).map(part => (part._tag === 'Text' ? part.text : '')).join('') },
          ]).pipe(Effect.as({ runId: `wake-${input.threadId}`, started: true, state: 'queued' as const })),
      }),
    ]),
  })

/** A judge that reads every question as moot and records the evidence it was given. */
const mootJudge = (asked: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture-moot-judge',
    version: '1.0.0',
    operations: [decideAsk],
    setup: Effect.succeed([
      contribute(decideAsk).impl({
        name: 'rules',
        strength: 'default',
        run: request =>
          Ref.update(asked, seen => [...seen, request.evidence ?? '']).pipe(
            Effect.as({
              verdict: 'pass',
              reason: 'the agent chose eu-west itself',
              decidedBy: 'fixture/moot-judge',
              model: null,
              costMicros: 0,
            } satisfies DecideOutcome),
          ),
      }),
    ]),
  })

const agentIn = (thread: string, runId: string, id = 'agent:coder'): Invocation =>
  agent(id, { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

const withQuestions = <A, E>(
  options: QuestionsOptions & { readonly wake?: boolean | 'cli'; readonly mcp?: boolean; readonly judge?: Ref.Ref<ReadonlyArray<string>> },
  body: (kernel: KernelShape, wakes: Ref.Ref<ReadonlyArray<Wake>>) => Effect.Effect<A, E, Scope.Scope | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const wakes = yield* Ref.make<ReadonlyArray<Wake>>([])
    const kernel = yield* questionsKernel(options, wakes)
    return yield* body(kernel, wakes)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

const questionsKernel = (
  options: QuestionsOptions & { readonly wake?: boolean | 'cli'; readonly mcp?: boolean; readonly judge?: Ref.Ref<ReadonlyArray<string>> },
  wakes: Ref.Ref<ReadonlyArray<Wake>>,
) => {
  const { wake, mcp, judge, ...settings } = options
  return makeKernelWithBus([
    // The MCP endpoint lists the tools the mcp plugin's catalog holds; without that plugin it lists none. Under any
    // mode but full access that plugin asks the person before every change an MCP caller makes, a parent's turn included.
    ...(mcp === true ? [mcpPlugin(), approvalsPlugin({ defaultMode: 'full-access' })] : [exposureBase]),
    uiHostPlugin(),
    threadsPlugin,
    runsPlugin(),
    makeInboxPlugin({ notificationKinds: [...questionNotificationKinds] }),
    definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions(settings) }),
    ...(wake === false ? [] : [wake === 'cli' ? cliPlugin(wakes) : wakesPlugin(wakes)]),
    ...(judge === undefined ? [] : [mootJudge(judge)]),
  ]).pipe(Effect.provide(layerEnvSecrets()))
}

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

const aliceToken = 'test-token-alice'
const bobToken = 'test-token-bob'
const CallReply = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      content: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
      isError: Schema.optionalKey(Schema.Boolean),
    }),
  }),
)

/**
 * The server's own `/mcp` endpoint, called as the CLI of a turn calls it (Claude Code, Codex): the owner's token, and the
 * claim naming the turn's thread. `thread: null` is a client outside any turn; no `thread` sends no claim at all.
 */
const mcpEndpoint = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const app = yield* makeHttpApp({
      kernel,
      onBehalfOf: alice.participant,
      path: '/mcp',
      include: ['questions.answerSubagent', 'questions.escalate'],
    }).pipe(
      Effect.provide(
        layerStaticTokens(
          new Map([
            [aliceToken, { participant: alice.participant, scope: {}, owner: true }],
            [bobToken, { participant: human('bob').participant, scope: {}, owner: true }],
          ]),
        ),
      ),
    )
    const handler = HttpEffect.toWebHandler(app)

    return (from: { readonly token?: string; readonly thread?: string | null }, tool: string, args: Record<string, Schema.Json>) =>
      Effect.promise(async () => {
        const post = (body: Record<string, Schema.Json>, session?: string) =>
          handler(
            new Request('http://notrecode.local/mcp', {
              method: 'POST',
              headers: {
                authorization: `Bearer ${from.token ?? aliceToken}`,
                accept: 'application/json, text/event-stream',
                'content-type': 'application/json',
                ...(from.thread === undefined
                  ? {}
                  : { [forwardedCallerHeader]: encodeURIComponent(JSON.stringify({ scope: from.thread === null ? {} : { thread: from.thread } })) }),
                ...(session === undefined ? {} : { 'mcp-session-id': session }),
              },
              body: JSON.stringify({ jsonrpc: '2.0', ...body }),
            }),
          )
        const opened = await post({
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '0' } },
        })
        await opened.text()
        const session = opened.headers.get('mcp-session-id') ?? ''
        await (await post({ method: 'notifications/initialized' }, session)).text()
        const body = await (await post({ id: 2, method: 'tools/call', params: { name: tool, arguments: args } }, session)).text()
        const data = body.split('\n').findLast(line => line.startsWith('data:'))
        const { result } = Schema.decodeUnknownSync(CallReply)(data === undefined ? body : data.slice('data:'.length))

        return { refused: result.isError === true, text: result.content.map(part => part.text ?? '').join('') }
      })
  })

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

  it.live("the Context column's Questions card hears an answer to a subagent's question at once, and counts one less", () =>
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
        yield* kernel.invoke(questionsEscalate, { id: held?.id ?? '' }).pipe(withInvocation(agentIn(top.id, 'run-top-2')))

        const waiting = kernel.invoke(uiContextCards, { threadId: top.id }).pipe(
          withInvocation(alice),
          Effect.map(cards => cards.find(card => card.id === 'agent-loop.questions')?.needs),
        )
        // What the column does: it reads its cards again on each change it hears. The two open questions come first.
        const counts = yield* kernel.stream(uiContextCardsChanges, { threadId: top.id }).pipe(
          Stream.filter(change => change.card === 'agent-loop.questions'),
          Stream.mapEffect(() => waiting),
          Stream.zipWithIndex,
          Stream.tap(([, index]) =>
            index === 1 ? kernel.invoke(questionsAnswer, { id: held?.id ?? '', selected: ['Drop'] }).pipe(withInvocation(alice)) : Effect.void,
          ),
          Stream.map(([needs]) => needs),
          Stream.take(3),
          Stream.runCollect,
          withInvocation(alice),
        )
        assert.deepStrictEqual(counts, ['2 waiting', '2 waiting', '1 waiting'])
      }),
    ),
  )
})

describe.concurrent("a subagent's question goes to its parent agent first", () => {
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

  it.live('a parent run by the same agent as its subagent has the question to answer, not a message of its own', () =>
    withQuestions({ pollMillis: 10, parentWindowSeconds: 60 }, (kernel, wakes) =>
      Effect.gen(function* () {
        const parent = yield* createThread(kernel, 'Plan')
        const child = yield* delegated(kernel, parent.id, 'Migrate the schema')
        yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Which region?', options: [{ label: 'eu' }, { label: 'us' }] }], wait: false })
          .pipe(withInvocation(agentIn(child.id, 'run-child')))
        const [wake] = yield* Ref.get(wakes)
        const from = wake?.from ?? alice.participant
        // As `agent.run` does with the message it is given, before it looks for something to answer.
        yield* kernel
          .invoke(messagesSend, { thread: parent.id, parts: wake?.parts ?? [] })
          .pipe(withInvocation({ participant: from, scope: { thread: parent.id }, correlationId: 'wake' }))
        assert.isTrue(
          yield* hasPending({ threadId: parent.id, seenThrough: 0, selfId: 'agent:coder' }).pipe(Effect.provideService(Kernel, kernel), withInvocation(alice)),
        )
        assert.deepStrictEqual(from.onBehalfOf?.id, 'agent:coder', 'it still says who asks')
      }),
    ),
  )

  it.live('a parent thread that never picked an agent is woken on the program that served it last', () =>
    withQuestions({ pollMillis: 10, wake: 'cli' }, (kernel, wakes) =>
      Effect.gen(function* () {
        const top = yield* createThread(kernel, 'Plan')
        yield* kernel.invoke(runsStart, { kind: cliTurn, input: {}, threadId: top.id }).pipe(withInvocation(alice))
        const child = yield* delegated(kernel, top.id, 'Write the docs')

        yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Which tone?', options: [{ label: 'Formal' }, { label: 'Casual' }] }], wait: false })
          .pipe(withInvocation(agentIn(child.id, 'run-child', 'agent:writer')))

        assert.deepStrictEqual(
          (yield* Ref.get(wakes)).map(wake => wake.threadId),
          [top.id],
        )
        const [question] = yield* storedQuestions(kernel, 1)
        assert.strictEqual(question?.heldBy?.threadId, top.id, 'the parent agent holds it')
        assert.deepStrictEqual(yield* questionRows(kernel), [], 'the person is not asked')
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

  it.live('a parent agent run by a CLI answers and passes up through the MCP server; every other MCP caller is refused', () =>
    withQuestions({ pollMillis: 10, mcp: true }, kernel =>
      Effect.gen(function* () {
        const mcp = yield* mcpEndpoint(kernel)
        const top = yield* createThread(kernel, 'Plan')
        const child = yield* delegated(kernel, top.id, 'Write the docs')
        const stranger = yield* createThread(kernel, 'Elsewhere')
        const ask = (question: string, runId: string) =>
          kernel
            .invoke(questionsAsk, { questions: [{ question, options: [{ label: 'Formal' }, { label: 'Casual' }] }] })
            .pipe(withInvocation(agentIn(child.id, runId, 'agent:writer')), Effect.forkScoped)
        const asking = yield* ask('Which tone?', 'run-tone')
        const [tone] = yield* storedQuestions(kernel, 1)
        yield* ask('Which title?', 'run-title')
        const [, title] = yield* storedQuestions(kernel, 2)

        const outsiders = {
          'the agent of another thread': { thread: stranger.id },
          'the subagent that asked': { thread: child.id },
          'a client outside any turn': { thread: null },
          'the token with no turn behind it': {},
          'a turn acting for someone else': { thread: top.id, token: bobToken },
        }
        yield* Effect.forEach(
          Object.entries(outsiders),
          ([who, from]) =>
            Effect.gen(function* () {
              const answer = yield* mcp(from, 'questions.answerSubagent', { id: tone?.id ?? '', selected: ['Formal'] })
              assert.isTrue(answer.refused, `${who} does not answer`)
              assert.include(answer.text, 'waits on the agent of thread', who)
              const passed = yield* mcp(from, 'questions.escalate', { id: title?.id ?? '', reason: 'not mine' })
              assert.isTrue(passed.refused, `${who} does not pass it up`)
              assert.include(passed.text, 'waits on the agent of thread', who)
            }),
          { discard: true },
        )

        const answered = yield* mcp({ thread: top.id }, 'questions.answerSubagent', { id: tone?.id ?? '', selected: ['Formal'] })
        const raised = yield* mcp({ thread: top.id }, 'questions.escalate', { id: title?.id ?? '', reason: 'a product decision' })
        assert.deepStrictEqual(
          [answered, raised].filter(reply => reply.refused),
          [],
          'the parent’s own turn is let through',
        )
        assert.deepNestedInclude(yield* kernel.invoke(questionsGet, { id: tone?.id ?? '' }).pipe(withInvocation(alice)), {
          status: 'answered',
          'answer.via': 'parent',
          'answer.by': 'mcp:claude-code',
        })
        assert.deepStrictEqual((yield* Fiber.join(asking)).selected, ['Formal'])
        const up = yield* kernel.invoke(questionsGet, { id: title?.id ?? '' }).pipe(withInvocation(alice))
        assert.isUndefined(up.heldBy, 'the person is asked now')
        assert.deepNestedInclude(up, { status: 'open', 'escalation.by': 'mcp:claude-code', 'escalation.reason': 'a product decision' })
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
        assert.deepNestedInclude(raised, { 'escalation.by': 'agent-loop', 'escalation.reason': 'the agent holding it did not answer in time' })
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
        assert.strictEqual(raised.escalation?.reason, 'the agent above could not be reached')
      }),
    ),
  )
})

describe.concurrent('a timeout with a recommended option', () => {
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

// Owner 2026-12-20: questions asked deep in an orchestrator's tree never reached it. A question climbs one agent at a
// time, even when no call waits on it, and only the top of the chain hands it to the person.
describe.concurrent('a question climbs the delegation chain one agent at a time', () => {
  it.live('a question asked without waiting goes to the parent, then the grandparent, and only the top passes it to the person', () =>
    withQuestions({ pollMillis: 10 }, (kernel, wakes) =>
      Effect.gen(function* () {
        const top = yield* createThread(kernel, 'Orchestrate')
        const middle = yield* delegated(kernel, top.id, 'Ship the release')
        const leaf = yield* delegated(kernel, middle.id, 'Write the notes')
        const asked = yield* kernel
          .invoke(questionsAsk, {
            questions: [{ question: 'Mention the breaking change?', options: [{ label: 'Yes', recommended: true }, { label: 'No' }] }],
            wait: false,
          })
          .pipe(withInvocation(agentIn(leaf.id, 'run-leaf', 'agent:writer')))
        const stored = yield* kernel.invoke(questionsGet, { id: asked.questionId }).pipe(withInvocation(alice))
        assert.strictEqual(stored.heldBy?.threadId, middle.id, 'the agent that delegated the asking thread holds it first')
        assert.strictEqual(stored.relayThreadId, top.id)
        const [first] = yield* eventually(Ref.get(wakes), seen => seen.length === 1)
        assert.strictEqual(first?.threadId, middle.id)
        // The facts travel beside the text, so a screen reads no prose; the agent reads the same text as before.
        const facts = {
          threadId: leaf.id,
          threadTitle: 'Write the notes',
          questions: [{ id: asked.questionId, question: 'Mention the breaking change?', options: [{ label: 'Yes', recommended: true }, { label: 'No' }] }],
        }
        const factsIn = (wake: { readonly parts?: ReadonlyArray<MessagePart>; readonly from?: Participant } | undefined) =>
          (wake?.parts ?? []).flatMap(part => (part._tag === 'Extension' && part.kind === 'agent-loop.subagent-question' ? [part.data] : []))
        assert.deepStrictEqual(factsIn(first), [facts])
        assert.isTrue(
          first?.text.startsWith(
            `[subagent question] Your subagent in “Write the notes” (thread ${leaf.id}) asks:\n- ${asked.questionId}: Mention the breaking change?\n    - Yes (recommended)\n    - No\nAnswer each one you can`,
          ),
        )

        const climbed = yield* kernel
          .invoke(questionsEscalate, { id: asked.questionId, reason: 'release notes are the lead’s call' })
          .pipe(withInvocation(agentIn(middle.id, 'run-middle', 'agent:release')))
        assert.strictEqual(climbed[0]?.heldBy?.threadId, top.id, 'passed one level up, not to the person')
        const [, second] = yield* eventually(Ref.get(wakes), seen => seen.length === 2)
        assert.strictEqual(second?.threadId, top.id)
        assert.include(second?.text ?? '', 'passed up: release notes are the lead’s call')
        assert.deepStrictEqual(factsIn(second), [{ ...facts, passedUp: { reason: 'release notes are the lead’s call' } }])
        assert.deepStrictEqual(yield* questionRows(kernel), [], 'the person is not asked while an agent above holds it')
        const skipped = yield* kernel
          .invoke(questionsAnswerSubagent, { id: asked.questionId, selected: ['No'] })
          .pipe(withInvocation(agentIn(middle.id, 'run-middle', 'agent:release')), Effect.flip)
        assert.strictEqual(skipped._tag, 'QuestionRefused', 'the agent that passed it up no longer answers it')

        const raised = yield* kernel.invoke(questionsEscalate, { id: asked.questionId }).pipe(withInvocation(agentIn(top.id, 'run-top', 'agent:lead')))
        assert.isUndefined(raised[0]?.heldBy, 'the top of the chain passes it to the person')
        const form = yield* kernel.invoke(questionsPending, { threadId: top.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          form.map(question => question.id),
          [asked.questionId],
          "it shows in the top thread's form",
        )
        yield* eventually(questionRows(kernel), found => found.length === 1 && found[0]?.thread === top.id)
      }),
    ),
  )

  it.live('an agent that lets its window pass hands a question asked without waiting one level up', () =>
    withQuestions({ pollMillis: 10, parentWindowSeconds: 1, sweepMillis: 20 }, (kernel, wakes) =>
      Effect.gen(function* () {
        const top = yield* createThread(kernel, 'Orchestrate')
        const middle = yield* delegated(kernel, top.id, 'Benchmark')
        const leaf = yield* delegated(kernel, middle.id, 'Run on the M1')
        const asked = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Use the warm cache?', options: [{ label: 'Yes' }, { label: 'No' }] }], wait: false })
          .pipe(withInvocation(agentIn(leaf.id, 'run-leaf', 'agent:bench')))
        const climbed = yield* eventually(
          kernel.invoke(questionsGet, { id: asked.questionId }).pipe(withInvocation(alice)),
          found => found.heldBy?.threadId === top.id,
        )
        assert.deepNestedInclude(climbed, { 'escalation.by': 'agent-loop', 'escalation.reason': 'the agent holding it did not answer in time' })
        assert.deepStrictEqual(
          (yield* Ref.get(wakes)).map(wake => wake.threadId),
          [middle.id, top.id],
        )
        yield* eventually(kernel.invoke(questionsGet, { id: asked.questionId }).pipe(withInvocation(alice)), found => found.heldBy === undefined)
        yield* eventually(questionRows(kernel), found => found.length === 1 && found[0]?.thread === top.id)
      }),
    ),
  )
})

// Owner 2026-12-20: questions asked without waiting stayed open for days. Nothing timed them out: only a waiting call did.
describe.concurrent('a question asked without waiting times out on the server', () => {
  it.live('takes its recommended option and tells the asking thread; without one it stays with the person', () =>
    withQuestions({ pollMillis: 10, sweepMillis: 20 }, (kernel, wakes) =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel, 'Defaults')
        const ask = (question: string, options: ReadonlyArray<{ readonly label: string; readonly recommended?: boolean }>) =>
          kernel
            .invoke(questionsAsk, { questions: [{ question, options }], timeoutSeconds: 1, wait: false })
            .pipe(withInvocation(agentIn(thread.id, `run-${question}`)))
        const recommended = yield* ask('Which cache?', [{ label: 'Redis' }, { label: 'None', recommended: true }])
        const open = yield* ask('Which region?', [{ label: 'eu-west' }, { label: 'us-east' }])
        const answered = yield* eventually(
          kernel.invoke(questionsGet, { id: recommended.questionId }).pipe(withInvocation(alice)),
          found => found.status !== 'open',
        )
        assert.deepNestedInclude(answered, { status: 'answered', 'answer.via': 'recommended', 'answer.by': 'agent-loop' })
        const told = yield* eventually(kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(alice)), page =>
          page.messages.some(message => message.parts.some(part => part._tag === 'Text' && part.text.includes('timed out'))),
        )
        assert.include(
          told.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))).join('\n'),
          `[answer] Question ${recommended.questionId} (“Which cache?”) timed out without an answer, so its recommended option applies: None.`,
        )
        yield* eventually(Ref.get(wakes), seen => seen.some(wake => wake.threadId === thread.id))
        const unanswered = yield* kernel.invoke(questionsGet, { id: open.questionId }).pipe(withInvocation(alice))
        assert.strictEqual(unanswered.status, 'open', 'no recommended option: the person still decides')
      }),
    ),
  )
})

const sweptSentinel = (kernel: KernelShape, name: string) =>
  Effect.gen(function* () {
    const thread = yield* createThread(kernel, `Sentinel ${name}`)
    const asked = yield* kernel
      .invoke(questionsAsk, { questions: [{ question: `Sentinel ${name}?`, options: [{ label: 'Yes' }] }], wait: false })
      .pipe(withInvocation(agentIn(thread.id, `run-sentinel-${name}`)))
    yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(withInvocation(alice))
    yield* eventually(kernel.invoke(questionsGet, { id: asked.questionId }).pipe(withInvocation(alice)), found => found.status !== 'open')
  })

// Owner 2026-12-20: six of the eight open questions waited in archived threads, where no agent would read the answer.
describe('a question nobody can use any more', () => {
  it.live('is withdrawn with a reason once its asking thread is archived, and kept', () =>
    withQuestions({ pollMillis: 10, sweepMillis: 20 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel, 'Spike')
        const asked = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Keep the spike branch?', options: [{ label: 'Yes' }, { label: 'No' }] }], wait: false })
          .pipe(withInvocation(agentIn(thread.id, 'run-spike')))
        yield* eventually(questionRows(kernel), found => found.length === 1)
        yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(withInvocation(alice))
        const withdrawn = yield* eventually(kernel.invoke(questionsGet, { id: asked.questionId }).pipe(withInvocation(alice)), found => found.status !== 'open')
        assert.deepNestedInclude(withdrawn, { status: 'withdrawn', withdrawnReason: 'the asking thread was archived' })
        yield* eventually(questionRows(kernel), found => found.length === 0)
      }),
    ),
  )

  it.live('with staleAdvice decide, is withdrawn once the judge reads it as moot from what the thread did since', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      const moot = (staleAdvice: 'off' | 'decide') =>
        withQuestions({ pollMillis: 10, sweepMillis: 20, staleAdvice, judge: asked }, kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel, 'Hosting')
            const question = yield* kernel
              .invoke(questionsAsk, { questions: [{ question: 'Which region?', options: [{ label: 'eu-west' }, { label: 'us-east' }] }], wait: false })
              .pipe(withInvocation(agentIn(thread.id, 'run-hosting')))
            yield* kernel
              .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Went with eu-west: the billing docs settle it.' }] })
              .pipe(withInvocation(agentIn(thread.id, 'run-hosting')))
            const read = kernel.invoke(questionsGet, { id: question.questionId }).pipe(withInvocation(alice))
            if (staleAdvice === 'decide') return yield* eventually(read, found => found.status !== 'open')
            // Two archived sentinels withdrawn one after the other: the second proves a whole sweep ran past the quiet window.
            yield* Effect.forEach(['first', 'second'], name => sweptSentinel(kernel, name), { discard: true })
            return yield* read
          }),
        )

      const kept = yield* moot('off')
      assert.strictEqual(kept.status, 'open')
      assert.deepStrictEqual(yield* Ref.get(asked), [], 'off by default: the judge is never asked')
      const withdrawn = yield* moot('decide')
      assert.deepNestedInclude(withdrawn, { status: 'withdrawn', withdrawnReason: 'the thread moved on: the agent chose eu-west itself' })
      const [evidence] = yield* Ref.get(asked)
      assert.include(evidence ?? '', 'Question: Which region?')
      assert.include(evidence ?? '', 'Went with eu-west: the billing docs settle it.')
    }),
  )
})

// Owner 2026-12-20: every question stored before they climbed had no relay, so none showed in the top thread's form.
describe('a question asked before questions climbed', () => {
  it.live('is withdrawn, settled, kept for the person or sent climbing once, by a pass before the first sweep', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const wakes = yield* Ref.make<ReadonlyArray<Wake>>([])
      const ask = (kernel: KernelShape, thread: string, question: string) =>
        kernel.invoke(questionsAsk, { questions: [{ question, options: [{ label: 'Yes', recommended: true }, { label: 'No' }] }], wait: false }).pipe(
          withInvocation(agentIn(thread, `run-${question}`)),
          Effect.map(asked => asked.questionId),
        )
      const seeded = yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* questionsKernel({ pollMillis: 10, sweepMillis: 600_000 }, wakes)
          const root = yield* createThread(kernel, 'Lead')
          const child = yield* delegated(kernel, root.id, 'Child')
          const spike = yield* delegated(kernel, root.id, 'Spike')
          const ids = {
            root: root.id,
            archived: yield* ask(kernel, spike.id, 'Keep the spike?'),
            kept: yield* ask(kernel, child.id, 'Land it?'),
            settled: yield* ask(kernel, child.id, 'Retry the flake?'),
            climbing: yield* ask(kernel, child.id, 'Which region?'),
          }
          yield* kernel.invoke(threadsArchive, { thread: spike.id }).pipe(withInvocation(alice))
          // The shape these rows had before questions climbed: no relay, no holder, and two of them long past their timeout.
          yield* sql`UPDATE inbox_questions SET relay_thread_id = NULL,
              question = json_remove(question, '$.relayThreadId', '$.threadTitle', '$.heldBy', '$.escalation')`
          yield* sql`UPDATE inbox_questions SET question = json_set(question, '$.expiresAt', 1) WHERE id IN (${ids.kept}, ${ids.settled})`
          yield* sql`UPDATE inbox_questions SET question = json_remove(question, '$.detached') WHERE id = ${ids.settled}`
          yield* sql`DELETE FROM inbox_questions_earlier_pass`

          return ids
        }),
      )
      yield* Ref.set(wakes, [])
      const kernel = yield* questionsKernel({ pollMillis: 10, sweepMillis: 20, parentWindowSeconds: 600 }, wakes)
      const read = (id: string) => kernel.invoke(questionsGet, { id }).pipe(withInvocation(alice))
      const pass = yield* eventually(sql<{ readonly summary: string }>`SELECT summary FROM inbox_questions_earlier_pass`, found => found.length > 0)
      assert.deepStrictEqual(JSON.parse(pass[0]?.summary ?? '{}').counts, { withdrawn: 1, keptWithPerson: 1, settled: 1, climbing: 1 })

      assert.deepNestedInclude(yield* read(seeded.archived), { status: 'withdrawn', withdrawnReason: 'the asking thread was archived' })
      assert.deepNestedInclude(yield* read(seeded.settled), { status: 'answered', 'answer.selected': ['Yes'], 'answer.via': 'recommended' })
      assert.deepNestedInclude(yield* read(seeded.climbing), { status: 'open', relayThreadId: seeded.root, 'heldBy.threadId': seeded.root })
      assert.isTrue((yield* Ref.get(wakes)).some(woken => woken.threadId === seeded.root && woken.text.includes('Which region?')))
      yield* Effect.forEach(['first', 'second'], name => sweptSentinel(kernel, name), { discard: true })
      const kept = yield* read(seeded.kept)
      assert.deepNestedInclude(kept, { status: 'open', relayThreadId: seeded.root, waitsForPerson: true })
      assert.isUndefined(kept.heldBy)
    }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
