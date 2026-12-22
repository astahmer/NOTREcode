import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { healthPlugin } from '@notrecode/health'
import { healthReport } from '@notrecode/health/contracts'
import { healthNotificationKinds } from '@notrecode/health/notification'
import { runKind, runsPlugin, runsStart } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Queue, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { makeInboxPlugin } from '../src/index.ts'
import { database, listInbox } from './harness.ts'

/** `fixture.noop` completes at once; each finished `runs.storage` health report lands in `reports`. */
const fixtures = (reports: Queue.Queue<typeof healthReport.output.Type>) =>
  definePlugin({
    id: 'fixture-storage',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: 'fixture.noop',
        description: 'Completes at once.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        run: () => Effect.succeed({}),
      }),
      contribute(healthReport).observe({
        name: 'record',
        tap: event => (event._tag === 'Succeeded' && event.input.source === 'runs.storage' ? Effect.asVoid(Queue.offer(reports, event.output)) : Effect.void),
      }),
    ]),
  })

describe('run storage warning in the inbox', () => {
  it.effect('the inbox of the local human gets the warning with the prune command, once per window', () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<typeof healthReport.output.Type>()
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin({ storageWarning: { maxRuns: 1 }, timerPollInterval: '1 day' }),
        healthPlugin({ participant: { id: 'alice', kind: 'human' } }),
        makeInboxPlugin({ notificationKinds: [...healthNotificationKinds] }),
        fixtures(reports),
      ])
      for (const runId of ['r1', 'r2']) yield* kernel.invoke(runsStart, { kind: 'fixture.noop', input: {}, runId })
      const warnings = Effect.map(listInbox(kernel, { status: 'all' }), page => page.items.filter(item => item.title.startsWith('runs.storage')))

      yield* TestClock.adjust('1 minute')
      assert.isTrue((yield* Queue.take(reports)).notified)
      const [first, ...others] = yield* warnings
      assert.deepStrictEqual(others, [])
      assert.strictEqual(first?.title, 'runs.storage: run storage is past its warning threshold')
      assert.include(first?.body, 'run storage holds 2 runs (limit 1)')
      assert.include(first?.body, 'notre runs prune --older-than-days 30 --keep-latest 100 --yes')

      for (let day = 1; day <= 6; day++) {
        yield* TestClock.adjust('1 day')
        assert.isFalse((yield* Queue.take(reports)).notified)
      }
      assert.lengthOf(yield* warnings, 1, 'no new inbox row within the week')
      yield* TestClock.adjust('1 day')
      assert.isTrue((yield* Queue.take(reports)).notified)
      const [refreshed, ...stacked] = yield* warnings
      assert.deepStrictEqual(stacked, [], 'a week later the inbox is told again through the row it already holds')
      assert.isAbove(refreshed?.updatedAt ?? 0, refreshed?.createdAt ?? 0, 'the later window refreshes that row instead of stacking another')
    }).pipe(Effect.provide(database)),
  )
})
