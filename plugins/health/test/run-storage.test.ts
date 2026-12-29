import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runKind, runsPlugin, runsPrune, runsStart } from '@notrecode/runs'
import { type NotificationEvent, notifyPublish, PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { Effect, Queue, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { healthPlugin } from '@notrecode/health'
import { healthReport } from '@notrecode/health/contracts'

type Report = typeof healthReport.output.Type & { readonly interval: number | undefined }

/** Records published notifications and every finished `health.report`, so the test waits on the checks, not on time. */
const witness = (sent: Queue.Queue<NotificationEvent>, reports: Queue.Queue<Report>) =>
  definePlugin({
    id: 'witness',
    version: '1.0.0',
    operations: [notifyPublish],
    setup: Effect.succeed([
      contribute(notifyPublish).impl({
        name: 'record',
        run: input => Effect.as(Queue.offer(sent, input), PublishReceipt.make({ _tag: 'Accepted' })),
      }),
      contribute(healthReport).observe({
        name: 'record',
        tap: event => {
          if (event._tag !== 'Succeeded' || event.input.source !== 'runs.storage') return Effect.void
          return Effect.asVoid(Queue.offer(reports, { ...event.output, interval: event.input.expectedEveryMillis }))
        },
      }),
    ]),
  })

const noop = definePlugin({
  id: 'fixture-noop',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({ kind: 'fixture.noop', description: 'Completes at once.', input: Schema.Struct({}), output: Schema.Struct({}), run: () => Effect.succeed({}) }),
  ),
})

const prune = 'notre runs prune --older-than-days 30 --keep-latest 100 --yes'

describe('run storage health check', () => {
  it.effect('warns once per window through the neutral contract while the journal is past maxRuns, with the prune command; a prune recovers it', () =>
    Effect.gen(function* () {
      const sent = yield* Queue.unbounded<NotificationEvent>()
      const reports = yield* Queue.unbounded<Report>()
      const kernel = yield* makeKernel([
        runsPlugin({ storageWarning: { maxRuns: 2, checkEvery: '1 day', warnEvery: '7 days' }, timerPollInterval: '1 day' }),
        healthPlugin({ notifyAfter: 3 }),
        noop,
        witness(sent, reports),
      ])
      for (const runId of ['r1', 'r2', 'r3']) yield* kernel.invoke(runsStart, { kind: 'fixture.noop', input: {}, runId })

      // The first check runs a minute after boot and notifies at once, although notifyAfter is 3.
      yield* TestClock.adjust('1 minute')
      const first = yield* Queue.take(reports)
      assert.strictEqual(first.interval, 86_400_000, 'the daily check, independent of the weekly notice')
      assert.isTrue(first.notified)
      assert.include(first.entry, { source: 'runs.storage', state: 'failing', lastError: 'run storage holds 3 runs (limit 2); 3 settled runs can be pruned' })
      assert.include(first.entry.hint, prune)
      const notification = yield* Queue.take(sent)
      assert.strictEqual(notification.title, 'runs.storage: run storage is past its warning threshold')
      assert.include(notification.body, '3 runs (limit 2)')
      assert.include(notification.body, prune)

      // Daily checks inside the week stay in health.list without another notification.
      for (let check = 1; check <= 6; check++) {
        yield* TestClock.adjust('1 day')
        const report = yield* Queue.take(reports)
        assert.isFalse(report.notified, `check on day ${check}`)
        assert.strictEqual(report.entry.count, check + 1)
      }
      yield* TestClock.adjust('1 day')
      assert.isTrue((yield* Queue.take(reports)).notified, 'a week later it warns again')
      assert.strictEqual((yield* Queue.take(sent)).title, notification.title)

      yield* kernel.invoke(runsPrune, { runIds: ['r1', 'r2'], confirm: true })
      yield* TestClock.adjust('1 day')
      const recovered = yield* Queue.take(reports)
      assert.include(recovered.entry, { state: 'recovered' })
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )
})
