import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type NotificationEvent, notifyPublish, PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { healthDismiss, reportHealth } from '@notrecode/runtime-contracts/health'
import { healthList, healthReport } from '../src/health-contracts.ts'
import { healthPlugin } from '../src/health-plugin.ts'

/** A receiver that records what it accepts: the neutral contract, with no inbox and no database behind it. */
const receiverFixture = (accepted: Array<NotificationEvent>) =>
  definePlugin({
    id: 'notification-receiver-fixture',
    version: '1.0.0',
    operations: [notifyPublish],
    setup: Effect.succeed([
      contribute(notifyPublish).impl({
        name: 'capture',
        run: input =>
          Effect.sync(() => {
            accepted.push(input)
            return PublishReceipt.make({ _tag: 'Accepted' })
          }),
      }),
    ]),
  })

const failure = { source: 'usage.record', problem: 'a model call was not recorded', hint: 'Check the database.' }

describe('health', () => {
  it.effect('folds repeated failures into one entry and publishes one finding, at the threshold', () =>
    Effect.gen(function* () {
      const sent: Array<NotificationEvent> = []
      const kernel = yield* makeKernel([healthPlugin({ notifyAfter: 3 }), receiverFixture(sent)])
      const first = yield* kernel.invoke(healthReport, { ...failure, error: 'disk I/O error' })
      yield* TestClock.adjust('1 second')
      yield* kernel.invoke(healthReport, { ...failure, error: 'disk I/O error' })
      yield* TestClock.adjust('1 second')
      const third = yield* kernel.invoke(healthReport, { ...failure, error: 'database is locked' })
      const fourth = yield* kernel.invoke(healthReport, failure)
      assert.deepStrictEqual([first.notified, third.notified, fourth.notified], [false, true, false])
      assert.include(fourth.entry, { count: 4, state: 'failing', firstAt: 0, lastAt: 2_000, notifiedAt: 2_000, lastError: null })
      assert.deepStrictEqual(
        sent.map(each => [each.audience, each.title, each.kind, each.severity, each.subject, each.payload]),
        [
          [
            { _tag: 'Participant', participant: 'local' },
            'usage.record keeps failing (3×)',
            'health.finding',
            'failed',
            { kind: 'health', id: 'usage.record|a model call was not recorded' },
            { key: 'usage.record|a model call was not recorded', count: 3, windowed: false },
          ],
        ],
      )
      const { entries } = yield* kernel.invoke(healthList, {})
      assert.deepStrictEqual(
        entries.map(entry => [entry.key, entry.count, entry.hint]),
        [['usage.record|a model call was not recorded', 4, 'Check the database.']],
      )
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )

  it.effect('a recovery closes the streak: it leaves the default list, and the next failures count and notify again', () =>
    Effect.gen(function* () {
      const sent: Array<NotificationEvent> = []
      const kernel = yield* makeKernel([healthPlugin({ notifyAfter: 2 }), receiverFixture(sent)])
      yield* kernel.invoke(healthReport, failure)
      yield* kernel.invoke(healthReport, failure)
      yield* kernel.invoke(healthReport, { ...failure, status: 'recovered' })
      assert.deepStrictEqual((yield* kernel.invoke(healthList, {})).entries, [])
      assert.deepStrictEqual(
        (yield* kernel.invoke(healthList, { includeRecovered: true })).entries.map(entry => entry.state),
        ['recovered'],
      )
      yield* kernel.invoke(healthReport, failure)
      const again = yield* kernel.invoke(healthReport, failure)
      assert.isTrue(again.notified)
      assert.strictEqual(again.entry.count, 2)
      assert.strictEqual(sent.length, 2)
      const key = again.entry.key
      assert.deepStrictEqual(yield* kernel.invoke(healthDismiss, { key }), { removed: true })
      assert.deepStrictEqual((yield* kernel.invoke(healthList, { includeRecovered: true })).entries, [])
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )

  it.effect('without a notification center, a repeated failure is still listed and not marked notified', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([healthPlugin({ notifyAfter: 1 })])
      const reported = yield* kernel.invoke(healthReport, failure)
      assert.isFalse(reported.notified)
      assert.isNull(reported.entry.notifiedAt)
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )

  it.effect('reportHealth turns a swallowed failure into an entry, and never fails without a kernel or the plugin', () =>
    Effect.gen(function* () {
      yield* reportHealth({ ...failure, error: 'no kernel here' })
      const bare = yield* makeKernel([])
      yield* reportHealth(failure).pipe(Effect.provideService(Kernel, bare))
      const kernel = yield* makeKernel([healthPlugin()])
      yield* reportHealth({ ...failure, error: 'x'.repeat(2_000) }).pipe(Effect.provideService(Kernel, kernel))
      const [entry] = (yield* kernel.invoke(healthList, { source: 'usage.record' })).entries
      assert.strictEqual(entry?.lastError?.length, 500)
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )
})
