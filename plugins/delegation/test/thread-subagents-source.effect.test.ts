import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Fiber, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { ThreadSubagent } from '../src/contracts.ts'
import { RecallRowSubagents, RowSubagentsNoDeps, watchHands } from '../src/ui/row-subagents.ts'
import { RecallCard } from '../src/ui/subagents-card.ts'
import { ThreadSubagentsSource, type ThreadSubagentsAnswer } from '../src/ui/thread-subagents-source.ts'
import { RecallTurnSubagents, TurnSubagentsMessage, TurnSubagentsNoDeps } from '../src/ui/turn-subagents.ts'

/**
 * Owner 2026-12-20: on the orchestrator the thread row's subagent lines flickered between none and five running, and the
 * folded subagents banner above the composer blinked too, while the Subagents card never did. All three now draw the
 * page's one subagents source: whatever one of them read, the others draw at once when they mount again.
 */

const subagent = (id: string, over: Partial<ThreadSubagent> = {}): ThreadSubagent => ({
  source: 'notrecode',
  id,
  name: id,
  task: `Task: ${id}`,
  state: 'running',
  result: null,
  detail: null,
  current: null,
  steps: [],
  model: null,
  startedAt: 1_000,
  finishedAt: null,
  threadId: `child-${id}`,
  callId: null,
  retryBlockedBy: null,
  parent: null,
  depth: 0,
  openKind: 'thread',
  openThreadId: `child-${id}`,
  mark: 'running',
  modelName: null,
  since: 1_000,
  ...over,
})

const answerOf = (rows: ReadonlyArray<ThreadSubagent>): ThreadSubagentsAnswer => {
  const running = rows.filter(row => row.state === 'running').length
  return { rows, count: rows.length, running, waiting: 0, finished: rows.length - running, runningText: '', finishedText: '' }
}

const fiveRunning = [1, 2, 3, 4, 5].map(index => subagent(`run-${String(index)}`, { startedAt: index * 100 }))
const settled = subagent('done', { state: 'finished', mark: 'passed', finishedAt: 2_000, since: null })

describe('the page’s one source of a thread’s subagents', () => {
  it.effect('hands every answer one view reads to the other views of the same thread, and keeps the last one', () =>
    Effect.gen(function* () {
      const seen = yield* ThreadSubagentsSource.changes('shared').pipe(Stream.take(1), Stream.runCollect, Effect.forkChild)
      yield* Effect.yieldNow
      yield* ThreadSubagentsSource.publish('shared', answerOf(fiveRunning))
      const [first] = yield* Fiber.join(seen)
      assert.lengthOf(first?.rows ?? [], 5)
      assert.lengthOf(Option.getOrThrow(ThreadSubagentsSource.kept('shared')).rows, 5)
      assert.isTrue(Option.isNone(ThreadSubagentsSource.kept('unread')))
    }),
  )

  // The sidebar row is mounted again by the list (its params change); before, each mount drew nothing until its own read.
  it.effect('a thread row mounted again draws the running subagents the source holds before its own read answers', () =>
    Effect.gen(function* () {
      yield* ThreadSubagentsSource.publish('orchestrator', answerOf([...fiveRunning.map(row => ({ ...row, threadId: null })), settled]))
      const recalled = RecallRowSubagents.recall({ threadId: 'orchestrator', working: true, now: 2_000 })

      const s = (yield* HtmlScene.make(RowSubagentsNoDeps, {})).expectMount(watchHands())
      s.expectHas(RecallRowSubagents.make()).resolve(RecallRowSubagents, recalled)
      s.expect(Locator.attr('data-row-subagents', '5')).toExist()
      s.expect(Locator.attr('data-row-subagent', 'done')).toBeAbsent()
      // The slot reserves no thread row.
      s.emitted(IslandEvents.RowsDrawn({ ids: [], working: {} }))
    }),
  )

  it.effect('an idle row recalls nothing, so it still draws nothing', () =>
    Effect.gen(function* () {
      yield* ThreadSubagentsSource.publish('idle', answerOf(fiveRunning))
      const recalled = RecallRowSubagents.recall({ threadId: 'idle', working: false, now: 2_000 })
      assert.isFalse(recalled.working)
      assert.lengthOf(recalled.rows, 0)
    }),
  )

  // A thread shown again mounts its row anew: it would draw nothing until both its reads answered.
  it.effect('the row above the composer, mounted again, draws the thread’s running subagents at once', () =>
    Effect.gen(function* () {
      yield* ThreadSubagentsSource.publish('banner', answerOf([...fiveRunning, settled]))
      const recalled = RecallTurnSubagents.recall({ threadId: 'banner', runId: '', docked: true, panel: 'p1', now: 2_000 })

      const s = yield* HtmlScene.make(TurnSubagentsNoDeps, {})
      s.expectHas(RecallTurnSubagents.make()).resolve(RecallTurnSubagents, recalled)
      s.expect(Locator.attr('data-turn-subagents', '5')).toExist()
      s.subscription(
        Subscription.keyOf('rows', [0]),
        TurnSubagentsMessage.Loaded({ threadId: 'banner', runId: '', rows: fiveRunning, now: 2_000, docked: true, panel: 'p1' }),
      )
      s.expect(Locator.attr('data-turn-subagents', '5')).toExist()
    }),
  )

  it.effect('the Subagents card recalls the same answer the row and the banner drew', () =>
    Effect.gen(function* () {
      yield* ThreadSubagentsSource.publish('card', answerOf([...fiveRunning, settled]))
      const recalled = RecallCard.recall({ threadId: 'card', now: 2_000 })
      assert.strictEqual(recalled._tag, 'Recalled')
      assert.lengthOf(recalled._tag === 'Recalled' ? recalled.rows : [], 6)
    }),
  )

  // Live :7340 2026-12-21: 10 `delegation.subagentsWatch` of one thread each at boot, as the shell gives each island its own client.
  it.effect('rows on islands with their own copy of the page’s client follow through one subscription', () =>
    Effect.gen(function* () {
      const watched: Array<unknown> = []
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: operation => Effect.die(`no ${operation.id} in this test`),
        invokeById: operation => Effect.die(`no ${operation} in this test`),
        stream: (operation, input) =>
          Stream.suspend(() => {
            watched.push(input)

            return operation.id === 'delegation.subagentsWatch' ? Stream.never : Stream.die(`no ${operation.id} in this test`)
          }),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      for (const threadId of ['row-a', 'row-b', 'row-c']) {
        yield* ThreadSubagentsSource.follow(threadId).pipe(
          Stream.runDrain,
          Effect.provideService(KernelClient, KernelClient.of(Connection.derived({ base: client, derived: { ...client } }))),
          Effect.forkScoped,
        )
      }
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 10 }))
      yield* TestClock.adjust('1 second')
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 10 }))
      assert.deepStrictEqual(watched, [{ threads: ['row-a', 'row-b', 'row-c'] }])
    }).pipe(Effect.scoped),
  )
})
