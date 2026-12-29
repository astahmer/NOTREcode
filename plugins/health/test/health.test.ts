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
import { healthList, healthReport, pageStall, pageStalls } from '../src/health-contracts.ts'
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
  it.effect('a restart alone proves nothing, and a failure not seen since restart never becomes a recovery', () =>
    Effect.gen(function* () {
      const before = yield* makeKernel([healthPlugin()])
      yield* before.invoke(healthReport, failure)
      yield* TestClock.adjust('1 hour')
      const server = yield* makeKernel([healthPlugin({ serverStartedAt: 3_600_000 })])
      yield* TestClock.adjust('23 hours')
      assert.strictEqual((yield* server.invoke(healthList, {})).entries[0]?.state, 'failing')
      yield* TestClock.adjust(1)
      const [old] = (yield* server.invoke(healthList, {})).entries
      assert.include(old, { state: 'unconfirmed', count: 1, lastAt: 0 })
      // Another reader has no evidence of a restart. The read did not rewrite the recorded failure.
      assert.strictEqual((yield* before.invoke(healthList, {})).entries[0]?.state, 'failing')
      yield* server.invoke(healthReport, failure)
      yield* TestClock.adjust('2 days')
      assert.include((yield* server.invoke(healthList, {})).entries[0], { state: 'failing', count: 2 })
      yield* server.invoke(healthReport, { ...failure, status: 'recovered' })
      assert.strictEqual((yield* server.invoke(healthList, { includeRecovered: true })).entries[0]?.state, 'recovered')
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )

  it.effect('a scheduled failure waits one full reporting interval after startup, independent of the notification window', () =>
    Effect.gen(function* () {
      const before = yield* makeKernel([healthPlugin()])
      yield* before.invoke(healthReport, { ...failure, expectedEveryMillis: 60_000, notifyEveryMillis: 604_800_000 })
      yield* TestClock.adjust('2 days')
      const server = yield* makeKernel([healthPlugin({ serverStartedAt: 172_800_000 })])
      yield* TestClock.adjust('59 seconds')
      assert.strictEqual((yield* server.invoke(healthList, {})).entries[0]?.state, 'failing')
      yield* TestClock.adjust('1 second')
      assert.strictEqual((yield* server.invoke(healthList, {})).entries[0]?.state, 'unconfirmed')
      yield* server.invoke(healthReport, { ...failure, expectedEveryMillis: 60_000 })
      yield* TestClock.adjust('1 day')
      assert.strictEqual((yield* server.invoke(healthList, {})).entries[0]?.state, 'failing')
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )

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

  it.effect('both direct and helper reports redact credentials before shortening a long last error', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([healthPlugin()])
      const error = `${'x'.repeat(486)} sk-ant-${'a'.repeat(42)}`
      yield* kernel.invoke(healthReport, { ...failure, error })
      yield* reportHealth({ ...failure, source: 'other', error }).pipe(Effect.provideService(Kernel, kernel))
      const { entries } = yield* kernel.invoke(healthList, {})
      assert.lengthOf(entries, 2)
      for (const entry of entries) {
        assert.isAtMost(entry.lastError?.length ?? 0, 500)
        assert.include(entry.lastError ?? '', '[REDACTED')
        assert.notInclude(entry.lastError ?? '', 'sk-ant-')
      }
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

it.effect('keeps only the newest 50 freezes across restarts without sending Health notifications', () =>
  Effect.gen(function* () {
    const notifications: NotificationEvent[] = []
    const kernel = yield* makeKernel([healthPlugin({ notifyAfter: 1 }), receiverFixture(notifications)])
    const report = { id: 'a'.repeat(36), at: 100, durationMs: 6000, build: 'abc', view: 'thread', command: 'open', actions: 1, panels: 2, frame: null }
    for (let i = 0; i < 51; i++) yield* kernel.invoke(pageStall, { ...report, id: String(i).padStart(36, '0'), at: i })
    yield* kernel.invoke(pageStall, report)
    const frame = { ms: 6100, script: 'boot-42.js', fn: 'blockFixture' }
    yield* kernel.invoke(pageStall, { ...report, frame })
    yield* kernel.invoke(pageStall, report)
    const restarted = yield* makeKernel([healthPlugin()])
    const { reports } = yield* restarted.invoke(pageStalls, {})
    assert.lengthOf(reports, 50)
    assert.deepStrictEqual(reports[0], { ...report, frame })
    assert.equal(reports.at(-1)?.at, 2)
    assert.deepStrictEqual(notifications, [])
    assert.isTrue(
      yield* Effect.isFailure(kernel.invokeEncoded('health.pageStall', { ...report, frame: { ...frame, script: 'https://example.invalid/private' } })),
    )
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
)
