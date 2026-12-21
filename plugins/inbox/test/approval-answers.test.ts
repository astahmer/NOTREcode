import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { awaitApproval, runKind, runsPlugin } from '@notrecode/runs'
import { NotificationKinds, notifyPublish, notifyResolve } from '@notrecode/runtime-contracts/notifications'
import { type ApprovalView, contributeUi } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { threadsPlugin } from '@notrecode/threads'
import { Clock, Effect, Schema } from 'effect'
import { inboxPlugin, makeInboxPlugin } from '../src/index.ts'
import { alice, aliceRef, approve, bob, countsInbox, createThread, database, listInbox, startRun, takeUntil, upsertedByKind, watchInbox } from './harness.ts'

/**
 * A run waiting on a question its agent asked: the inbox row keeps the tool it waits on, and `inbox.list` hands it the
 * answers that tool's `ApprovalView` declares, filled from the run, so the web row draws them and `notre inbox` prints
 * their commands. A tool nobody declares keeps a row with no answers.
 */

const question: ApprovalView = {
  _tag: 'ApprovalView',
  plugin: 'asker',
  id: 'asker.approval.question',
  tool: 'question',
  decide: false,
  actions: [
    {
      label: 'Answer',
      command: 'page.panel.open',
      input: { kind: 'questions.questions', params: { thread: '$threadId' } },
      primary: true,
      cli: 'notre questions list --thread $threadId',
    },
    { label: 'Skip', command: 'runs.approve', input: { runId: '$runId' }, quiet: true, cli: 'notre runs approve $runId' },
  ],
}

/** Parks on a wait for `tool`, as a CLI's question parks its turn; the layout's base answer for `ui.contributions`. */
const asker = definePlugin({
  id: 'asker',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([
    contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
    contributeUi({ plugin: 'asker', entries: [question] }),
    ...runKind({
      kind: 'fixture.asks',
      description: 'Waits on a tool the person answers.',
      input: Schema.Struct({ tool: Schema.String, question: Schema.optionalKey(Schema.String) }),
      output: Schema.Struct({}),
      run: input =>
        Effect.as(
          awaitApproval(`codex asks: ${input.question ?? 'Which style?'}`, {
            request: { tool: input.tool, input: { question: input.question ?? 'Which style?' }, cwd: null, agent: 'codex' },
          }),
          {},
        ),
    }),
  ]),
})

const plugins = () => [threadsPlugin, runsPlugin(), inboxPlugin, asker]

/** The notice an asked question publishes (agent-loop's `questions.asked`): its subject is a `question` in the thread. */
const asked = NotificationKinds.define({
  id: 'fixture.asked',
  title: 'An agent asks you a question',
  version: 1,
  producer: 'fixture',
  severity: 'blocking',
  payload: Schema.Struct({ questionId: Schema.String }),
})

const askingPlugins = () => [threadsPlugin, runsPlugin(), makeInboxPlugin({ notificationKinds: [{ kind: asked, owner: aliceRef }] }), asker]

/** The questions plugin's read of one question (`questions.get`), as far as the inbox reads it: open, one choice answers. */
const questionsGet = defineOperation({
  id: 'questions.get',
  kind: 'query',
  description: 'One question by id (fixture).',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({
    id: Schema.String,
    question: Schema.String,
    status: Schema.String,
    multiSelect: Schema.Boolean,
    options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) })),
  }),
})
const questionsFixture = (multiSelect: boolean) =>
  definePlugin({
    id: 'questions-fixture',
    version: '1.0.0',
    operations: [questionsGet],
    setup: Effect.succeed([
      contribute(questionsGet).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.succeed({
            id: input.id,
            question: 'codex asks: Which style?',
            status: 'open',
            multiSelect,
            options: [{ label: 'Concise', description: 'Short pages.' }, { label: 'Detailed' }],
          }),
      }),
    ]),
  })

const ask = (kernel: KernelShape, thread: string) =>
  kernel
    .invoke(notifyPublish, {
      schemaVersion: 1,
      eventId: 'q-1',
      producer: asked.producer,
      kind: asked.id,
      kindVersion: asked.version,
      severity: asked.severity,
      occurredAt: 1,
      audience: { _tag: 'Participant', participant: 'alice' },
      subject: { kind: 'question', id: 'q-1', thread },
      // As agent-loop stores a CLI's question: the asker's `codex asks: ` prefix leads both.
      title: 'codex asks: Which style?',
      body: 'codex asks: Which style?\n- Concise\n- Detailed',
      payload: { questionId: 'q-1' },
      actions: [],
      groupKey: 'questions',
      dedupeKey: 'q-1',
    })
    .pipe(withInvocation(alice))

describe('a row waiting on a tool that declares its answers', () => {
  it.live('keeps the tool it waits on and lists the declared answers with the run filled in', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const thread = yield* createThread(kernel)
      const inbox = yield* watchInbox(kernel, {})
      const run = yield* startRun(kernel, { kind: 'fixture.asks', input: { tool: 'question' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('needsApproval'))
      const [row] = (yield* listInbox(kernel, {})).items
      assert.strictEqual(row?.waitingOn, 'question')
      assert.deepStrictEqual(row?.answers, [
        {
          label: 'Answer',
          command: 'page.panel.open',
          input: { kind: 'questions.questions', params: { thread: thread.id } },
          primary: true,
          quiet: false,
          cli: `notre questions list --thread ${thread.id}`,
        },
        { label: 'Skip', command: 'runs.approve', input: { runId: run.runId }, primary: false, quiet: true, cli: `notre runs approve ${run.runId}` },
      ])
    }).pipe(Effect.provide(database)),
  )

  it.live('a tool nobody declares keeps a row with no answers', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      const thread = yield* createThread(kernel)
      const inbox = yield* watchInbox(kernel, {})
      yield* startRun(kernel, { kind: 'fixture.asks', input: { tool: 'fs.write' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('needsApproval'))
      const [row] = (yield* listInbox(kernel, {})).items
      assert.strictEqual(row?.waitingOn, 'fs.write')
      assert.isUndefined(row?.answers)
    }).pipe(Effect.provide(database)),
  )

  /** The question's row and the waiting run's row are the same ask: the question's row stays, with the run's answers. */
  const oneRowPerAsk = (kernel: KernelShape, input: { readonly thread: string; readonly runId: string }) =>
    Effect.gen(function* () {
      const items = (yield* listInbox(kernel, {})).items
      assert.deepStrictEqual(
        items.map(item => ({
          kind: item.kind,
          subject: item.notification?.subject.kind,
          title: item.title,
          body: item.body,
          reason: item.reason,
          threadTitle: item.threadTitle,
          answers: item.answers?.map(answer => [answer.label, answer.input]),
        })),
        [
          {
            kind: 'needsApproval',
            subject: 'question',
            title: 'Which style?',
            body: 'Which style?\n- Concise\n- Detailed',
            reason: 'codex asked you',
            threadTitle: 'Fix login',
            // No chip answers this one (no questions plugin to read its choices): Open takes the person to its card.
            answers: [
              ['Open', { threadId: input.thread }],
              ['Skip', { runId: input.runId }],
            ],
          },
        ],
      )
      assert.strictEqual((yield* countsInbox(kernel)).unread, 1)
    })

  it.live('a question asked after its run parked replaces the run row: one row per ask, with Open and Skip', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(askingPlugins())
      const thread = yield* createThread(kernel)
      const inbox = yield* watchInbox(kernel, {})
      const run = yield* startRun(kernel, { kind: 'fixture.asks', input: { tool: 'question' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('needsApproval'))
      assert.strictEqual((yield* ask(kernel, thread.id))._tag, 'Accepted')
      yield* oneRowPerAsk(kernel, { thread: thread.id, runId: run.runId })
    }).pipe(Effect.provide(database)),
  )

  it.live('a run that parks on an open question writes no row of its own for that person', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(askingPlugins())
      const thread = yield* createThread(kernel)
      assert.strictEqual((yield* ask(kernel, thread.id))._tag, 'Accepted')
      // Bob starts it, so his row (he holds no question) proves the run was observed before Alice's inbox is read.
      const bobs = yield* watchInbox(kernel, {}, bob)
      const run = yield* startRun(kernel, { kind: 'fixture.asks', input: { tool: 'question' }, threadId: thread.id }, bob)
      yield* takeUntil(bobs.next, upsertedByKind('needsApproval'))
      yield* oneRowPerAsk(kernel, { thread: thread.id, runId: run.runId })
    }).pipe(Effect.provide(database)),
  )

  const askedWith = (multiSelect: boolean) =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([...askingPlugins(), questionsFixture(multiSelect)])
      const thread = yield* createThread(kernel, { title: 'Docs style' })
      const inbox = yield* watchInbox(kernel, {})
      yield* startRun(kernel, { kind: 'fixture.asks', input: { tool: 'question' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('needsApproval'))
      assert.strictEqual((yield* ask(kernel, thread.id))._tag, 'Accepted')
      const [row] = (yield* listInbox(kernel, {})).items

      assert.strictEqual(row?.threadTitle, 'Docs style')
      return {
        choices: row?.choices?.map(choice => [choice.label, choice.command, choice.input]),
        hints: row?.choices?.map(choice => choice.hint),
        actor: row?.actor,
        answers: row?.answers?.map(answer => answer.label),
      }
    })

  it.live('an ask one choice answers names its thread and carries each choice as its answer in place', () =>
    Effect.gen(function* () {
      const row = yield* askedWith(false)
      assert.deepStrictEqual(row.choices, [
        ['Concise', 'questions.answer', { id: 'q-1', selected: ['Concise'] }],
        ['Detailed', 'questions.answer', { id: 'q-1', selected: ['Detailed'] }],
      ])
      // Codex-ask12: the chips are the answer, so the row offers no Answer button beside them; Skip stays.
      assert.deepStrictEqual(row.answers, ['Skip'])
      // Codex-ask13: each chip keeps its option's description as its hint, and the row names who asks for its avatar.
      assert.deepStrictEqual(row.hints, ['Short pages.', undefined])
      assert.strictEqual(row.actor, 'codex')
    }).pipe(Effect.provide(database)),
  )

  it.live('two runs of one thread wait on questions: the notice answers the run that asked its own question', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([...askingPlugins(), questionsFixture(false)])
      const thread = yield* createThread(kernel)
      const inbox = yield* watchInbox(kernel, {})
      const asking = yield* startRun(kernel, { kind: 'fixture.asks', input: { tool: 'question' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('needsApproval'))
      const other = yield* startRun(kernel, { kind: 'fixture.asks', input: { tool: 'question', question: 'Ship it?' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('needsApproval'))
      assert.notStrictEqual(other.runId, asking.runId)
      assert.strictEqual((yield* ask(kernel, thread.id))._tag, 'Accepted')
      const row = (yield* listInbox(kernel, {})).items.find(item => item.notification?.subject.kind === 'question')
      assert.deepStrictEqual(row?.answers?.find(answer => answer.label === 'Skip')?.input, { runId: asking.runId })
    }).pipe(Effect.provide(database)),
  )

  it.live('an ask that takes several choices carries none: Open takes the person to its card', () =>
    Effect.gen(function* () {
      const row = yield* askedWith(true)
      assert.isUndefined(row.choices)
      assert.deepStrictEqual(row.answers, ['Open', 'Skip'])
    }).pipe(Effect.provide(database)),
  )

  /** Answers (or not) the question its run waits on, lets the run go on, and reads the finished row it ends with. */
  const finishedAfter = (answered: boolean) =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(askingPlugins())
      const thread = yield* createThread(kernel, { title: 'Docs style' })
      const inbox = yield* watchInbox(kernel, { status: 'all' })
      const run = yield* startRun(kernel, { kind: 'fixture.asks', input: { tool: 'question' }, threadId: thread.id })
      yield* takeUntil(inbox.next, upsertedByKind('needsApproval'))
      assert.strictEqual((yield* ask(kernel, thread.id))._tag, 'Accepted')
      if (answered) {
        const resolvedAt = yield* Clock.currentTimeMillis
        const receipt = yield* kernel
          .invoke(notifyResolve, { schemaVersion: 1, producer: asked.producer, kind: asked.id, dedupeKey: 'q-1', resolution: 'resolved', resolvedAt })
          .pipe(withInvocation(alice))
        assert.strictEqual(receipt._tag, 'Accepted')
      }
      yield* approve(kernel, run.runId)
      const finished = yield* takeUntil(inbox.next, upsertedByKind('finished'))

      return { status: finished._tag === 'Upserted' ? finished.item.status : undefined, unread: (yield* countsInbox(kernel)).unread }
    })

  it.live('a run whose question the person just answered ends read: its thread keeps no badge for it', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* finishedAfter(true), { status: 'read', unread: 0 })
    }).pipe(Effect.provide(database)),
  )

  it.live('a run nobody answered here still ends unread', () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* finishedAfter(false)).status, 'unread')
    }).pipe(Effect.provide(database)),
  )
})
