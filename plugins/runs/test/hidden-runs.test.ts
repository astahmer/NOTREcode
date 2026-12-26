import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsAtWork, threadsPlacementFacts } from '@notrecode/threads/facts'
import { threadsCreate, threadsCreateTemporary, threadsGet } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, Layer, Ref, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { runKind } from '../src/authoring.ts'
import { recoverRuns, runsGet, runsList, runsPlugin, runsStart, runsTakeOver, runsWatch } from '../src/index.ts'
import { makeJournal, migrations } from '../src/journal.ts'
import { platform, scratch } from './fixtures.ts'

const alice = human('alice')

const hiddenKind = definePlugin({
  id: 'fixture-hidden',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'fixture.hidden',
      description: 'A turn of a temporary thread.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      startOperation: 'agent.run',
      run: () => Effect.succeed({}),
    }),
  ),
})

const hiddenHangingKind = (calls: Ref.Ref<number>, entered: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-hidden-hanging',
    version: '1.0.0',
    setup: Effect.succeed(
      runKind({
        kind: 'fixture.hidden.hanging',
        description: 'A temporary thread run whose first drive hangs until interrupted.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        startOperation: 'agent.run',
        run: () =>
          Effect.gen(function* () {
            const seen = yield* Ref.updateAndGet(calls, count => count + 1)
            if (seen === 1) {
              yield* Deferred.succeed(entered, undefined)
              return yield* Effect.never
            }

            return {}
          }),
      }),
    ),
  })

const openHiddenKernel = (db: string, plugin: ReturnType<typeof hiddenHangingKind>) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(Layer.merge(NodeServices.layer, SqlitePlatform.node({ filename: db })))
    return yield* makeKernelWithBus([runsPlugin(), threadsPlugin, plugin]).pipe(Effect.provideContext(context))
  })

describe('runs of a temporary thread', () => {
  it.live('stay out of runs.list and an all-runs watch, while a direct thread read finds them', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const context = yield* Layer.build(Layer.merge(NodeServices.layer, SqlitePlatform.node({ filename: db })))
      const kernel = yield* makeKernelWithBus([runsPlugin(), threadsPlugin, hiddenKind]).pipe(Effect.provideContext(context))
      const temporary = yield* kernel.invoke(threadsCreateTemporary, { title: 'Hidden turn' }).pipe(withInvocation(alice))
      const visible = yield* kernel.invoke(threadsCreate, { title: 'Visible turn' }).pipe(withInvocation(alice))
      const hiddenRun = yield* kernel.invoke(runsStart, { kind: 'fixture.hidden', input: {}, threadId: temporary.id })
      const visibleRun = yield* kernel.invoke(runsStart, { kind: 'fixture.hidden', input: {}, threadId: visible.id })

      assert.deepStrictEqual(
        (yield* kernel.invoke(runsList, {})).map(run => run.runId),
        [visibleRun.runId],
        'the hidden run is not listed with every run',
      )
      assert.deepStrictEqual(
        (yield* kernel.invoke(runsList, { threadId: temporary.id })).map(run => run.runId),
        [hiddenRun.runId],
        'a read naming the thread still finds its run',
      )

      const watched = yield* kernel.stream(runsWatch, { after: 0 }).pipe(
        Stream.takeUntil(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed' && entry.runId === visibleRun.runId),
        Stream.runCollect,
      )
      assert.deepStrictEqual([...new Set([...watched].map(entry => entry.runId))], [visibleRun.runId], 'an all-runs watch delivered only the visible run')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live(
    'a hidden run left running by a stopped process is recovered, while runs.list still hides it',
    () =>
      Effect.gen(function* () {
        const { db } = yield* scratch
        const calls = yield* Ref.make(0)
        const entered = yield* Deferred.make<void>()
        const plugin = hiddenHangingKind(calls, entered)
        const first = yield* openHiddenKernel(db, plugin)
        const second = yield* openHiddenKernel(db, plugin)
        const temporary = yield* first.invoke(threadsCreateTemporary, { title: 'Hidden turn' }).pipe(withInvocation(alice))
        const driving = yield* Effect.forkChild(
          first.invoke(runsStart, { kind: 'fixture.hidden.hanging', input: {}, threadId: temporary.id, runId: 'hidden-running' }),
        )
        yield* Deferred.await(entered)
        assert.deepStrictEqual((yield* first.invoke(threadsPlacementFacts, {}).pipe(withInvocation(alice))).facts, [])
        assert.deepStrictEqual(
          (yield* first.invoke(threadsAtWork, {}).pipe(withInvocation(alice))).groups.flatMap(group => group.rows.map(row => row.id)),
          [],
        )
        yield* Fiber.interrupt(driving)
        assert.strictEqual((yield* first.invoke(runsGet, { runId: 'hidden-running' })).state, 'running')

        const report = yield* recoverRuns().pipe(Effect.provideService(Kernel, second), withInvocation(alice))
        assert.deepStrictEqual(report.failed, [])
        assert.strictEqual((yield* second.invoke(runsGet, { runId: 'hidden-running' })).state, 'completed')
        assert.strictEqual(yield* Ref.get(calls), 2)
        assert.deepStrictEqual(
          (yield* second.invoke(runsList, {})).map(run => run.runId),
          [],
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    20_000,
  )

  it.live(
    'a hidden run whose temporary thread was removed ends cleanly without driving it again',
    () =>
      Effect.gen(function* () {
        const { db } = yield* scratch
        const calls = yield* Ref.make(0)
        const entered = yield* Deferred.make<void>()
        const plugin = hiddenHangingKind(calls, entered)
        const first = yield* openHiddenKernel(db, plugin)
        const temporary = yield* first.invoke(threadsCreateTemporary, { title: 'Gone turn' }).pipe(withInvocation(alice))
        const queued = yield* first.invoke(runsStart, {
          kind: 'fixture.hidden.hanging',
          input: {},
          threadId: temporary.id,
          runId: 'hidden-queued',
          deferDrive: true,
        })
        assert.strictEqual(queued.state, 'queued')
        const driving = yield* Effect.forkChild(
          first.invoke(runsStart, { kind: 'fixture.hidden.hanging', input: {}, threadId: temporary.id, runId: 'hidden-gone' }),
        )
        yield* Deferred.await(entered)
        yield* Fiber.interrupt(driving)

        const second = yield* openHiddenKernel(db, plugin)
        const missing = yield* second.invoke(threadsGet, { thread: temporary.id }).pipe(Effect.flip)
        assert.strictEqual(missing._tag, 'ThreadNotFound', 'the new process removed the temporary thread at start')
        const report = yield* recoverRuns().pipe(Effect.provideService(Kernel, second), withInvocation(alice))
        assert.deepStrictEqual(report.failed, [])
        assert.strictEqual(yield* Ref.get(calls), 1, 'recovery did not drive the body again')
        assert.strictEqual((yield* second.invoke(runsGet, { runId: 'hidden-gone' })).state, 'cancelled')
        assert.strictEqual((yield* second.invoke(runsGet, { runId: 'hidden-queued' })).state, 'cancelled')
        assert.deepStrictEqual(
          (yield* second.invoke(runsList, {})).map(run => run.runId),
          [],
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    20_000,
  )

  it.live(
    'a hidden run whose temporary thread is gone is cancelled cleanly when another server takes it over',
    () =>
      Effect.gen(function* () {
        const { db } = yield* scratch
        const calls = yield* Ref.make(0)
        const entered = yield* Deferred.make<void>()
        const plugin = hiddenHangingKind(calls, entered)
        const first = yield* openHiddenKernel(db, plugin)
        const temporary = yield* first.invoke(threadsCreateTemporary, { title: 'Gone turn' }).pipe(withInvocation(alice))
        const queued = yield* first.invoke(runsStart, {
          kind: 'fixture.hidden.hanging',
          input: {},
          threadId: temporary.id,
          runId: 'hidden-queued',
          deferDrive: true,
        })
        assert.strictEqual(queued.state, 'queued')
        const driving = yield* Effect.forkChild(
          first.invoke(runsStart, { kind: 'fixture.hidden.hanging', input: {}, threadId: temporary.id, runId: 'hidden-gone' }),
        )
        yield* Deferred.await(entered)
        yield* Fiber.interrupt(driving)

        const second = yield* openHiddenKernel(db, plugin)
        const missing = yield* second.invoke(threadsGet, { thread: temporary.id }).pipe(Effect.flip)
        assert.strictEqual(missing._tag, 'ThreadNotFound', 'the new process removed the temporary thread at start')
        const handed = yield* second.invoke(runsTakeOver, { runIds: ['hidden-gone', 'hidden-queued'] })
        assert.deepStrictEqual(handed.taken.toSorted(), ['hidden-gone', 'hidden-queued'])
        assert.strictEqual(yield* Ref.get(calls), 1, 'taking the runs over did not drive the body again')
        assert.strictEqual((yield* second.invoke(runsGet, { runId: 'hidden-gone' })).state, 'cancelled')
        assert.strictEqual((yield* second.invoke(runsGet, { runId: 'hidden-queued' })).state, 'cancelled')
        assert.deepStrictEqual(
          (yield* second.invoke(runsList, {})).map(run => run.runId),
          [],
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    20_000,
  )

  it.live('listRunSummaries filters hidden runs in SQL so newer hidden runs still leave a full page of visible ones', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* migrate({ plugin: 'runs', migrations })
        const insert = (runId: string, hidden: number, updatedAt: number) => {
          const state = 'completed'
          return sql`INSERT INTO runs ${sql.insert({
            run_id: runId,
            kind: 'fixture.hidden',
            state,
            thread_id: null,
            project: null,
            updated_at: updatedAt,
            created_at: 1,
            last_activity_at: 1,
            input: '{}',
            snapshot: JSON.stringify({ value: state, context: { runId, pendingApproval: null, approvalRequests: 0, reason: null } }),
            pin_identity: 'pin',
            pin_plugins: '[]',
            hidden,
          })}`
        }
        yield* insert('visible-1', 0, 1)
        yield* insert('visible-2', 0, 2)
        yield* insert('hidden-1', 1, 3)
        yield* insert('hidden-2', 1, 4)
        yield* insert('hidden-3', 1, 5)
      }).pipe(Effect.provide(Layer.fresh(SqlitePlatform.node({ filename: db }))))

      const listed = yield* Effect.gen(function* () {
        const journal = yield* makeJournal({ onEvent: Effect.void, onSignal: Effect.void })
        return yield* journal.listRunSummaries({ limit: 2, withoutHidden: true })
      }).pipe(Effect.provide(Layer.fresh(SqlitePlatform.node({ filename: db }))))
      assert.deepStrictEqual(
        listed.map(run => run.run_id),
        ['visible-2', 'visible-1'],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
