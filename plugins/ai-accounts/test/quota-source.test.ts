import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { triggersPlugin, triggersSource } from '@notrecode/triggers'
import { Deferred, Effect, Fiber, FileSystem, Layer, Path, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { type AccountView, accountsList, type Quota, type QuotaWindow } from '../src/contracts.ts'
import { accountQuotaSource } from '../src/quota-source.ts'

const account = (id: string) => ({
  id,
  kind: 'claude' as const,
  displayName: 'Claude Max',
  host: 'local',
  profileDir: null,
  secret: null,
  provider: null,
  enabled: true,
  priority: 0,
  labels: [],
  allowExtraUsage: false,
  createdAt: 0,
})

const quota = (
  id: string,
  changes: {
    readonly remainingPercent: number | null
    readonly checkedAt: number
    readonly exhausted?: boolean
    readonly exhaustedUntil?: number
    readonly state?: 'known' | 'unknown'
    readonly reason?: string
    readonly windows?: ReadonlyArray<QuotaWindow>
  },
): Quota => ({
  account: id,
  state: changes.state ?? 'known',
  windows: changes.windows ?? [],
  extraUsage: null,
  exhausted: changes.exhausted ?? false,
  exhaustedUntil: changes.exhaustedUntil ?? null,
  remainingPercent: changes.remainingPercent,
  reason: changes.reason ?? null,
  checkedAt: changes.checkedAt,
})

/** A spent session window: the plan is used up until `resetsAt`. */
const spentWindow = (resetsAt: number): QuotaWindow => ({
  id: 'five_hour',
  label: 'Session',
  kind: 'session',
  usedPercent: 100,
  resetsAt,
  windowMinutes: 300,
})

const view = (accountId: string, reading: Quota | null): AccountView => ({ account: account(accountId), auth: null, quota: reading, readDueAt: null })

/**
 * A stand-in for the `accounts.list` the source reads: the next answer per call, the last one repeated. It contributes
 * only the query, so no account CLI can run and nothing is stored.
 */
const fixture = (answers: ReadonlyArray<ReadonlyArray<AccountView>>): Effect.Effect<Plugin> =>
  Effect.map(Ref.make(0), calls =>
    definePlugin({
      id: 'fixture-quota',
      version: '1.0.0',
      operations: [accountsList],
      setup: Effect.succeed([
        contribute(accountsList).impl({
          name: 'fixture',
          run: () =>
            Effect.map(
              Ref.updateAndGet(calls, count => count + 1),
              count => answers[Math.min(count - 1, answers.length - 1)] ?? [],
            ),
        }),
        ...accountQuotaSource,
      ]),
    }),
  )

/** A kernel on a fresh SQLite file: triggers (which owns the source registry) plus the fixture answers. */
const kernel = (answers: ReadonlyArray<ReadonlyArray<AccountView>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-quota-source-' })
    const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: path.join(root, 'notrecode.sqlite') })))
    const answersPlugin = yield* fixture(answers)
    return yield* makeKernel([triggersPlugin({ reconcileInterval: '1 day', restartDelay: '1 day' }), answersPlugin]).pipe(Effect.provideContext(services))
  })

const stream = (built: KernelShape, config: typeof Schema.Json.Type) =>
  built.stream(triggersSource, { triggerId: 'probe', type: 'accounts.quota', config, cursor: null, createdAt: 0 })

const checkpoints = <A extends { readonly checkpoint?: boolean }>(events: ReadonlyArray<A>) => events.filter(event => event.checkpoint !== true)

/**
 * One start of the source from a cursor, the way a restart resumes it: the single event it yields. A start that carries
 * a cursor sleeps `everyMs` first, so the test clock moves until the poll has answered.
 */
const cycle = (built: KernelShape, cursor: typeof Schema.Json.Type) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>()
    const fiber = yield* built.stream(triggersSource, { triggerId: 'probe', type: 'accounts.quota', config: { everyMs: 10 }, cursor, createdAt: 0 }).pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.map(collected => [...collected][0]!),
      Effect.tap(() => Deferred.succeed(done, undefined)),
      Effect.forkChild,
    )
    while (!(yield* Deferred.isDone(done))) {
      yield* TestClock.adjust(10)
      yield* Effect.yieldNow
    }
    return yield* Fiber.join(fiber)
  })

describe('the accounts.quota source', () => {
  it.live('fires on low, exhausted and recovered, reading the recorded quota of accounts.list', () => {
    const answers = [
      [view('claude-1', quota('claude-1', { remainingPercent: 50, checkedAt: 1_000 }))],
      [view('claude-1', quota('claude-1', { remainingPercent: 5, checkedAt: 2_000 }))],
      [view('claude-1', quota('claude-1', { remainingPercent: 0, exhausted: true, exhaustedUntil: 9_000, checkedAt: 3_000 }))],
      [view('claude-1', quota('claude-1', { remainingPercent: 80, checkedAt: 4_000 }))],
    ]
    return Effect.gen(function* () {
      const built = yield* kernel(answers)
      const events = yield* stream(built, { everyMs: 10 }).pipe(
        Stream.filter(event => event.checkpoint !== true),
        Stream.take(3),
        Stream.runCollect,
        Effect.map(collected => [...collected]),
      )
      assert.deepStrictEqual(
        events.map(event => event.summary),
        ['claude-1 quota low (5% left)', 'claude-1 quota exhausted (0% left)', 'claude-1 quota recovered (80% left)'],
      )
      assert.deepStrictEqual(
        events.map(event => event.key),
        ['quota:claude-1:low:2000', 'quota:claude-1:exhausted:3000', 'quota:claude-1:recovered:4000'],
      )
      for (const event of events) assert.strictEqual(event.subject, 'account:claude-1')
      assert.deepInclude(events[1]?.data ?? {}, { account: 'claude-1', event: 'exhausted', remainingPercent: 0, exhaustedUntil: 9_000 })
    }).pipe(Effect.provide(NodeServices.layer), Effect.orDie)
  })

  it.effect('holds a spent account until a fresh positive reading, never on an elapsed cool-down', () => {
    // Only accounts.list is contributed: a source that probed `accounts.quota` or `accounts.refresh` would defect here.
    const answers = [
      [view('claude-1', quota('claude-1', { remainingPercent: 80, checkedAt: 1_000 }))],
      // A runtime refusal on an unknown quota: no percentage, a horizon, and the window that spent the plan.
      [
        view(
          'claude-1',
          quota('claude-1', {
            remainingPercent: null,
            state: 'unknown',
            exhausted: true,
            exhaustedUntil: 5_000,
            checkedAt: 2_000,
            windows: [spentWindow(12_000)],
          }),
        ),
      ],
      // The refusal's horizon passed while nothing re-read the quota: accounts.list reports it spent no more, no headroom.
      [view('claude-1', quota('claude-1', { remainingPercent: null, state: 'unknown', checkedAt: 2_000 }))],
      [view('claude-1', quota('claude-1', { remainingPercent: null, state: 'unknown', checkedAt: 6_000, reason: 'the CLI timed out' }))],
      // Known and positive, but read before the window that spent the plan had reset.
      [view('claude-1', quota('claude-1', { remainingPercent: 80, checkedAt: 11_000 }))],
      [view('claude-1', quota('claude-1', { remainingPercent: 80, checkedAt: 12_500 }))],
    ]
    return Effect.gen(function* () {
      const built = yield* kernel(answers)
      const first = yield* cycle(built, null)
      assert.strictEqual(first.checkpoint, true, 'the first poll only records where the account stands')
      const spent = yield* cycle(built, first.cursor ?? null)
      assert.strictEqual(spent.summary, 'claude-1 quota exhausted')
      assert.strictEqual(spent.key, 'quota:claude-1:exhausted:2000')

      // Past the refusal's own horizon, with nothing re-read: the timer alone is not evidence the provider admitted us.
      yield* TestClock.adjust(6_000)
      const held = yield* cycle(built, spent.cursor ?? null)
      assert.strictEqual(held.checkpoint, true, 'an elapsed cool-down fires nothing')
      assert.deepStrictEqual(held.cursor, {
        levels: { 'claude-1': { level: 'exhausted', checkedAt: 2_000, exhaustedUntil: 5_000, windows: [12_000] } },
      })

      // A failed read says nothing either: the last exhausted checkpoint stands.
      const failed = yield* cycle(built, held.cursor ?? null)
      assert.strictEqual(failed.checkpoint, true)
      assert.deepStrictEqual(failed.cursor, held.cursor)

      // Past the window's reset, a reading taken before it proves nothing about the current period.
      yield* TestClock.adjust(7_000)
      const stale = yield* cycle(built, failed.cursor ?? null)
      assert.strictEqual(stale.checkpoint, true, 'a positive reading older than the reset is no recovery')
      assert.deepStrictEqual(stale.cursor, held.cursor)

      // A known reading with headroom, taken after the reset: the one recovery, and only one.
      const recovered = yield* cycle(built, stale.cursor ?? null)
      assert.strictEqual(recovered.summary, 'claude-1 quota recovered (80% left)')
      assert.strictEqual(recovered.key, 'quota:claude-1:recovered:12500')
      assert.deepStrictEqual(Object.keys(recovered.data ?? {}).sort(), ['account', 'event', 'exhaustedUntil', 'remainingPercent'])
      const quiet = yield* cycle(built, recovered.cursor ?? null)
      assert.strictEqual(quiet.checkpoint, true, 'the same reading never recovers twice')
      const restarted = yield* cycle(built, quiet.cursor ?? null)
      assert.strictEqual(restarted.checkpoint, true, 'a restart from the checkpoint repeats nothing')
    }).pipe(Effect.provide(NodeServices.layer), Effect.orDie)
  })

  it.live('never fires for an account whose quota is unknown or never read', () => {
    const answers = [[view('claude-1', quota('claude-1', { remainingPercent: null, state: 'unknown', checkedAt: 1_000 })), view('codex-1', null)]]
    return Effect.gen(function* () {
      const built = yield* kernel(answers)
      const events = yield* stream(built, { everyMs: 10 }).pipe(
        Stream.take(3),
        Stream.runCollect,
        Effect.map(collected => [...collected]),
      )
      assert.deepStrictEqual(
        checkpoints(events).map(event => event.summary),
        [],
      )
    }).pipe(Effect.provide(NodeServices.layer), Effect.orDie)
  })
})
