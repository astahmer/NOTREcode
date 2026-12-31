import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { mcpPlugin } from '@notrecode/mcp/plugin'
import { awaitEvent, runKind, runsPlugin, runsStart, WaitOutcome } from '@notrecode/runs'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Queue, Schema, Stream } from 'effect'
import { inboxList } from '@notrecode/inbox/contracts'
import { makeInboxPlugin } from '@notrecode/inbox'
import { integrationsList } from '@notrecode/integration-queue/contracts'
import { integrationQueuePlugin } from '@notrecode/integration-queue'
import { type Fire, triggersCreate, triggersHistory, triggersPlugin, triggersRun } from '../src/index.ts'

/**
 * A completion hand-back is a notification to the owner, never a landing. This is the pilot a
 * `docs/guide/fleet-completion-trigger.md` recipe configures: one `run` trigger on the exact run ids of a bounded batch,
 * watching `waiting` (the lane a person has to review) and `completed` (the lane that needs no review), whose whole
 * action is `notifications.send`. The run that failed, and a completed run of another thread the pilot never listed, are
 * the two the allowlist keeps out; the integration queue stays empty, because landing is the owner's separate call after
 * reading the review.
 */

/** The human-review lane: the run parks as `waiting` until a person hands the work on. */
const reviewLane = 'fixture.review'
/** The lane that needs no review: the run completes on its own. */
const noReviewLane = 'fixture.noreview'
/** A run of the same batch that failed: a failure is a person's to read, never a landing request. */
const failingLane = 'fixture.broken'

/** The installation's owner, as a notification recipient and as the caller who configured the trigger. */
const owner = { id: 'owner', kind: 'human', installation: null } as const
const alice = human('owner', { correlationId: 'test:owner' })
const as = <A, E, R>(effect: Effect.Effect<A, E, R>) => withInvocation(alice)(effect)

const fixturePlugin = definePlugin({
  id: 'fixture-fleet-completion',
  version: '1.0.0',
  setup: Effect.succeed([
    ...runKind({
      kind: reviewLane,
      description: 'Parks as waiting: the work is done and a person has to review it.',
      input: Schema.Struct({ event: Schema.String }),
      output: WaitOutcome,
      run: input => awaitEvent(input.event, { key: 'event' }),
    }),
    ...runKind({
      kind: noReviewLane,
      description: 'Completes at once: nothing about it needs a person.',
      input: Schema.Struct({ label: Schema.String }),
      output: Schema.Struct({ label: Schema.String }),
      run: input => Effect.succeed(input),
    }),
    ...runKind({
      kind: failingLane,
      description: 'Fails at once.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      run: () => Effect.fail(new Error('the build broke')),
    }),
  ]),
})

/** A scratch home and its database: one served runtime's trigger store, kept across a restart by its path. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-completion-' })

  return { dir, db: path.join(dir, 'notrecode.sqlite') }
})

/** One process lifetime on `db`: threads, runs, the event hub, the inbox, the integration queue and the triggers. */
const boot = (db: string) =>
  Effect.flatMap(
    Layer.build(
      Layer.mergeAll(
        SqlitePlatform.node({ filename: db }),
        NodeServices.layer,
        layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
      ),
    ),
    services =>
      makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        mcpPlugin({}),
        makeInboxPlugin(),
        integrationQueuePlugin(),
        triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
        fixturePlugin,
      ]).pipe(Effect.provideContext(services)),
  )

type Kernel = Effect.Success<ReturnType<typeof boot>>

/** Runs the supervisor (`triggers.run`) and hands out its fires one by one: nothing here calls `triggers.runNow`. */
const supervise = (kernel: Kernel) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Fire>()
    yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(queue, fire)))

    return { next: Queue.take(queue) }
  })

/** The pilot: the exact run ids of one bounded batch, `waiting` and `completed`, one notification and no action. */
const pilot = (runIds: ReadonlyArray<string>, threads: ReadonlyArray<string>) => ({
  name: 'candidate ready to review',
  source: { type: 'run', config: { runIds, states: ['waiting', 'completed'] } },
  where: [{ path: 'data.threadId', in: threads }],
  action: {
    _tag: 'Invoke' as const,
    operation: 'notifications.send',
    input: {
      participant: owner,
      title: 'Candidate ready to review: {{event.data.kind}}',
      body: 'Run {{event.data.runId}} in thread {{event.data.threadId}} reached {{event.data.state}}. Read the review; landing is a separate call.',
      thread: '{{event.data.threadId}}',
      source: { kind: 'run', id: '{{event.data.runId}}' },
    },
  },
})

const inbox = (kernel: Kernel) => Effect.map(as(kernel.invoke(inboxList, {})), page => page.items)
const queued = (kernel: Kernel) => as(kernel.invoke(integrationsList, {}))
const history = (kernel: Kernel) => as(kernel.invoke(triggersHistory, { limit: 20 }))

describe('a completion hand-back', () => {
  it.live(
    'notifies the owner for the allowlisted runs only, and lands nothing',
    () =>
      Effect.gen(function* () {
        const { db } = yield* scratch
        const kernel = yield* boot(db)
        const reviewThread = yield* as(kernel.invoke(threadsCreate, { title: 'a candidate to review' }))
        const noReviewThread = yield* as(kernel.invoke(threadsCreate, { title: 'a lane that needs no review' }))
        const otherThread = yield* as(kernel.invoke(threadsCreate, { title: 'someone else’s work' }))

        const reviewRun = 'run-review'
        const noReviewRun = 'run-noreview'
        const failedRun = 'run-failed'
        const foreignRun = 'run-foreign'

        yield* as(kernel.invoke(triggersCreate, pilot([reviewRun, noReviewRun, failedRun], [reviewThread.id, noReviewThread.id])))
        const fires = yield* supervise(kernel)

        yield* kernel.invoke(runsStart, { kind: failingLane, input: {}, runId: failedRun, threadId: reviewThread.id })
        yield* kernel.invoke(runsStart, { kind: noReviewLane, input: { label: 'foreign' }, runId: foreignRun, threadId: otherThread.id })
        yield* kernel.invoke(runsStart, { kind: noReviewLane, input: { label: 'ready' }, runId: noReviewRun, threadId: noReviewThread.id })
        yield* Effect.forkScoped(kernel.invoke(runsStart, { kind: reviewLane, input: { event: 'review.done' }, runId: reviewRun, threadId: reviewThread.id }))

        const first = yield* fires.next
        const second = yield* fires.next
        assert.deepStrictEqual(
          [first.event.subject, second.event.subject].toSorted(),
          [`run:${noReviewRun}`, `run:${reviewRun}`].toSorted(),
          'the two allowlisted lanes fired, and nothing else did',
        )

        // The inbox also derives its own attention rows from every run (a failure, a finished turn): the pilot's
        // notifications are the rows the trigger stored, correlated to the run and thread the event named.
        const items = (yield* inbox(kernel)).filter(item => item.kind === 'notification')
        assert.deepStrictEqual(
          items.map(item => [item.thread, item.source?.kind, item.source?.id]).toSorted(),
          [
            [noReviewThread.id, 'run', noReviewRun],
            [reviewThread.id, 'run', reviewRun],
          ].toSorted(),
          'one notification per allowlisted completion, correlated to its run and thread',
        )
        assert.isTrue(
          items.every(item => item.title.startsWith('Candidate ready to review') && item.needsYou === false),
          'the notification is a review cue, never an approval request or a verdict',
        )
        assert.deepStrictEqual(yield* queued(kernel), [], 'nothing was queued for landing')

        assert.deepStrictEqual(
          (yield* history(kernel)).map(fire => fire.dedupKey).toSorted(),
          [`run:${noReviewRun}:completed`, `run:${reviewRun}:waiting`].toSorted(),
          'the failed run and the other thread’s run asked for nothing',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a restart replays neither the notification nor the fire',
    () =>
      Effect.gen(function* () {
        const { db } = yield* scratch
        const reviewRun = 'run-review'
        yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* boot(db)
            const thread = yield* as(kernel.invoke(threadsCreate, { title: 'a candidate to review' }))
            yield* as(kernel.invoke(triggersCreate, pilot([reviewRun], [thread.id])))
            const fires = yield* supervise(kernel)
            yield* Effect.forkScoped(kernel.invoke(runsStart, { kind: reviewLane, input: { event: 'review.done' }, runId: reviewRun, threadId: thread.id }))
            const fire = yield* fires.next
            assert.strictEqual(fire.event.subject, `run:${reviewRun}`)
            assert.lengthOf(
              (yield* inbox(kernel)).filter(item => item.kind === 'notification'),
              1,
              'the first lifetime notified the owner once',
            )
          }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
        )

        const again = yield* boot(db)
        const fires = yield* supervise(again)
        // The run is already `waiting` when this process reads its journal, so the source delivers nothing a second time.
        const next = yield* fires.next.pipe(Effect.timeout('1 second'), Effect.option)
        assert.isTrue(next._tag === 'None', 'a restart of the served runtime fires nothing again')
        assert.lengthOf(
          (yield* inbox(again)).filter(item => item.kind === 'notification'),
          1,
          'the owner has one notification, not two',
        )
        assert.deepStrictEqual(
          (yield* history(again)).map(fire => [fire.outcome, fire.dedupKey]),
          [['fired', `run:${reviewRun}:waiting`]],
          'the trigger store kept its one fire rather than re-running the action',
        )
        assert.deepStrictEqual(yield* queued(again), [], 'a restart lands nothing either')
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
