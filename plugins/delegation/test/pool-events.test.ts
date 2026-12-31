import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { local } from '@notrecode/runtime'
import { ConfigProvider, Deferred, Duration, Effect, FileSystem, Layer, PubSub, Schedule, Schema, type Scope, Stream } from 'effect'
import {
  backlogList,
  backlogStart,
  backlogWatch,
  type BacklogChange,
  BacklogFailure,
  type Item,
  type StartResult,
  TrackerFailure,
} from '@notrecode/backlog/contracts'
import { hostMetrics, type HostMetrics } from '@notrecode/host-monitor/contracts'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { ConfigStore, LiveConfig } from '@notrecode/runtime-contracts/services'
import { runsList, type RunSummary } from '@notrecode/runs/contracts'
import { delegationPlugin, PoolRules } from '../src/plugin.ts'

/** Handed to the runtime below with settings of its own. */
const ownPlugins = new Set(['delegation'])

/**
 * The automatic pool (D5): nothing arms it but the settings themselves, and nothing else the person who sets
 * `runs.minRunningTurns` should have to do. These tests drive the loop the plugin forks — a tick, the deficit it
 * starts, the guards that hold it, a live change that arms and disarms it, and the end of the scope that owns it.
 * Time is real here: `runs.pool.every` is whole seconds, and the runtime these boot is the one a person runs.
 */

interface PoolState {
  readonly keepQueued?: boolean
  runs: Array<{ readonly threadId: string; readonly queued?: boolean }>
  /** What `config.resolve` answers, by key: the band, and the guard object a decision reads. */
  readonly settings: Record<string, Schema.Json | null>
  load: number | null
  /** Free space on the home volume, as `machine.metrics` reports it; left out, no disk is read. */
  readonly diskFreeBytes?: number
  ready: Array<{ readonly id: string }>
  /** The items a start worked on, in order: what the loop started, and how often it tried. */
  readonly starts: Array<string>
  /** How often `backlog.list` was read: what one pass costs, and how many passes a burst of events earns. */
  reads: number
  /** How often the band was read, so a test knows the loop reached the read it holds. */
  minReads: number
  /** A start that reached the gate a test holds, before it recorded anything. */
  startWaits: number
  /** Set when a held read of the band really started, so a test knows the loop is inside it. */
  gated: boolean
  /** Every start that claimed its item, before it answered: a start killed halfway leaves its mark here. */
  readonly attempts: Array<string>
  /** The board's changes, as `backlog.watch` carries them; unset, the watch never sends one. */
  readonly watch?: PubSub.PubSub<BacklogChange>
  /** How many subscriptions to `watch` have opened: from then on a published change is heard. */
  listeners?: number
  /** How many `backlog.watch` subscriptions to fail before one opens: a source that stopped answering. */
  failWatch?: number
  /** An item whose start fails with a fault that hit everything, rather than the item's own refusal. */
  failSharedOn?: string | undefined
  /** Who `backlog.start` saw as its caller, as `id:kind`, in the last start it read. */
  participant: string
  /** Held while set: the next `backlog.start` waits on it before it records the start, so a test can act mid-pass. */
  holdStart?: Deferred.Deferred<void> | undefined
  /** Held while set: a read of `runs.minRunningTurns` waits on it after reading, so a test can publish under that read. */
  holdMin?: Deferred.Deferred<void> | undefined
}

/** One item change as the board sends it: not a removal, so it can make an item ready. */
const changed = (id: string): BacklogChange => ({ _tag: 'Changed', id, revision: 2, removed: false })

const readyIds = ['aaaa', 'aaab', 'aaac', 'aaad', 'aaae'] as const

const itemOf = (id: string): Item => ({
  id,
  project: null,
  title: `Item ${id}`,
  body: '',
  status: 'todo',
  priority: 'none',
  tags: [],
  assignee: null,
  parent: null,
  attention: 'none',
  attentionNote: null,
  links: [],
  claim: null,
  external: null,
  budgetMicros: null,
  estimate: null,
  dueOn: null,
  rank: 0,
  revision: 1,
  createdBy: { id: 'local', kind: 'human' },
  createdAt: 1,
  updatedAt: 1,
})

const runOf = (entry: PoolState['runs'][number], index: number): RunSummary => ({
  runId: `run-${index}`,
  kind: 'agent.turn',
  threadId: entry.threadId,
  state: entry.queued ? 'queued' : 'running',
  reason: null,
  pendingApproval: null,
  pendingWait: null,
  createdAt: 0,
  updatedAt: 0,
})

const fixture = (state: PoolState) =>
  definePlugin({
    id: 'fixture-pool-events',
    version: '1.0.0',
    operations: [backlogList, backlogStart, backlogWatch],
    setup: Effect.succeed([
      contribute(runsList).impl({
        name: 'fixture-pool-events',
        strength: 'force',
        run: () => Effect.sync(() => state.runs.map(runOf)),
      }),
      contribute(configResolve).impl({
        name: 'fixture-pool-events',
        strength: 'force',
        run: input =>
          Effect.gen(function* () {
            // The value is read now and answered after the gate, so a test can publish a change while this read is open.
            const value = state.settings[input.key] ?? null
            const hold = input.key === 'runs.minRunningTurns' ? state.holdMin : undefined
            if (input.key === 'runs.minRunningTurns') state.minReads += 1
            if (hold !== undefined) {
              state.gated = true
              yield* Deferred.await(hold)
            }

            return {
              key: input.key,
              value,
              source: value === null ? ('default' as const) : ('installation' as const),
              apply: 'live' as const,
              threadScoped: false,
            }
          }),
      }),
      contribute(hostMetrics).impl({
        name: 'fixture-pool-events',
        strength: 'force',
        run: () =>
          Effect.succeed<HostMetrics>({
            host: { name: 'test-host', platform: 'test', cores: 8 },
            at: 0,
            cpuPercent: 0,
            load: state.load === null ? null : { one: state.load, five: state.load, fifteen: state.load },
            memory: null,
            disk: state.diskFreeBytes === undefined ? null : { path: '/home', totalBytes: 500_000_000_000, availableBytes: state.diskFreeBytes },
            network: null,
            history: [],
            notrecode: [],
            threads: [],
            unavailable: [],
          }),
      }),
      contribute(backlogList).impl({
        name: 'fixture-pool-events',
        strength: 'force',
        run: () => {
          state.reads += 1

          // A started item is claimed, so it is no longer ready: the next pass offers the one after it.
          return Effect.succeed({
            columns: [],
            items: state.ready.filter(entry => !state.starts.includes(entry.id)).map(entry => itemOf(entry.id)),
          })
        },
      }),
      contribute(backlogStart).impl({
        name: 'fixture-pool-events',
        strength: 'force',
        run: input =>
          Effect.gen(function* () {
            // A start a test holds mid-way: its item is claimed here and it answers only once the gate opens, so a pass
            // killed between the two leaves a claim with no thread — the pair `attempts` and `starts` show apart.
            state.attempts.push(input.id)
            const invocation = yield* CurrentInvocation
            state.participant = `${invocation.participant.id}:${invocation.participant.kind}`
            if (state.failSharedOn === input.id)
              return yield* Effect.fail(
                new TrackerFailure({ source: 'github', message: 'the tracker could not be reached', hint: 'Retry once the tracker answers.' }),
              )
            const gate = state.holdStart
            if (gate !== undefined) {
              state.startWaits += 1
              yield* Deferred.await(gate)
            }
            state.starts.push(input.id)
            state.runs.push({ queued: state.keepQueued ?? false, threadId: `thread-${input.id}` })

            return {
              item: itemOf(input.id),
              threadId: `thread-${input.id}`,
              runId: `run-${input.id}`,
              workspace: null,
              reviewMode: 'off',
            } satisfies StartResult
          }),
      }),
      // The board's changes come from the queue a test holds; unset, the watch never sends one, as on a quiet install.
      contribute(backlogWatch).impl({
        name: 'fixture-pool-events',
        strength: 'force',
        run: (): Stream.Stream<BacklogChange, BacklogFailure> => {
          if (state.failWatch !== undefined && state.failWatch > 0) {
            state.failWatch -= 1

            return Stream.fail(new BacklogFailure({ message: 'the board stopped answering', hint: 'Retry once it answers.' }))
          }

          // Long-lived, as the board's own watch is: only a subscription that is listening hears a change, so it says when
          // it is, and a test waits for that before it publishes (see `listening`).
          return state.watch === undefined
            ? Stream.never
            : PubSub.subscribe(state.watch).pipe(
                Effect.tap(() => Effect.sync(() => (state.listeners = (state.listeners ?? 0) + 1))),
                Effect.map(Stream.fromSubscription),
                Stream.unwrap,
              )
        },
      }),
    ]),
  })

const session = <A, E>(state: PoolState, use: Effect.Effect<A, E, Kernel | LiveConfig | ConfigStore | Scope.Scope>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-pool-events-' })
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: distribution => distribution.filter(entry => !ownPlugins.has(entry.id)),
      plugins: [delegationPlugin(), fixture(state)],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))

    return yield* use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
  })

/** Waits for `check` to hold, waking every 20 ms for up to about 5 s, and answers whether it did. */
const until = (check: () => boolean) =>
  Effect.void.pipe(
    Effect.repeat({ until: check, schedule: Schedule.spaced('20 millis') }),
    Effect.timeout('5 seconds'),
    Effect.ignore,
    Effect.map(() => check()),
  )

/** Whether `check` holds within `ms`: a test that must beat the next tick measures its own window. */
const within = (ms: number, check: () => boolean) =>
  Effect.void.pipe(
    Effect.repeat({ until: check, schedule: Schedule.spaced('20 millis') }),
    Effect.timeout(Duration.millis(ms)),
    Effect.ignore,
    Effect.map(() => check()),
  )

/** Long enough for two ticks of a one-second pool, so a pass that would start anything has had its chance. */
// oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- proves an absence: no signal says a second pass will not come, and the pool's tick is real seconds
const quiet = Effect.sleep('1.2 seconds')

/** Waits until the loop hears the board, `more` subscriptions after the first: a change published before that is lost. */
const listening = (state: PoolState, more = 0) =>
  Effect.map(
    until(() => (state.listeners ?? 0) > more),
    heard => assert.isTrue(heard, 'the pool follows the board'),
  )

const live = (name: string, test: () => Effect.Effect<void, unknown, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 30_000)

describe('the pool that runs itself', () => {
  live('is off at 0: no tick, no read of the queue, no start', () =>
    Effect.gen(function* () {
      const state: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 0, 'runs.pool': { every: 1 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
      }
      yield* session(
        state,
        Effect.gen(function* () {
          yield* quiet
          assert.deepStrictEqual(state.starts, [])
          assert.strictEqual(state.reads, 0, 'a pool that is off subscribes to nothing and reads the queue never')
        }),
      )
    }),
  )

  live('starts the gap to the minimum on its own tick, and never past the maximum', () =>
    Effect.gen(function* () {
      const state: PoolState = {
        runs: [{ threadId: 'thread-working' }],
        settings: { 'runs.minRunningTurns': 3, 'runs.maxRunningTurns': 4, 'runs.pool': { every: 1 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
      }
      yield* session(
        state,
        Effect.gen(function* () {
          assert.isTrue(yield* until(() => state.starts.length >= 2))
          // One turn works, the minimum is 3: two start, and the band is full.
          yield* quiet
          assert.deepStrictEqual(state.starts, ['aaaa', 'aaab'])
        }),
      )
    }),
  )

  live('stops at the maximum even when the minimum is higher', () =>
    Effect.gen(function* () {
      const state: PoolState = {
        runs: [{ threadId: 'thread-1' }, { threadId: 'thread-2' }],
        settings: { 'runs.minRunningTurns': 10, 'runs.maxRunningTurns': 3, 'runs.pool': { every: 1 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
      }
      yield* session(
        state,
        Effect.gen(function* () {
          assert.isTrue(yield* until(() => state.starts.length >= 1))
          yield* quiet
          // Two hold places, the maximum is 3: one start, and the floor cannot push past it.
          assert.deepStrictEqual(state.starts, ['aaaa'])
        }),
      )
    }),
  )

  live('a pause and a full disk each hold the tick', () =>
    Effect.gen(function* () {
      const paused: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 2, 'runs.pool': { every: 1, paused: true } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
      }
      yield* session(
        paused,
        Effect.gen(function* () {
          yield* quiet
          assert.deepStrictEqual(paused.starts, [])
        }),
      )

      const full: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 2, 'runs.pool': { every: 1 } },
        load: 1,
        diskFreeBytes: 1_000_000_000,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
      }
      yield* session(
        full,
        Effect.gen(function* () {
          yield* quiet
          assert.deepStrictEqual(full.starts, [])
        }),
      )
    }),
  )

  live('a live change arms it without a reload, and 0 disarms it again', () =>
    Effect.gen(function* () {
      const state: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 0, 'runs.pool': { every: 1 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const live = yield* LiveConfig
          const generation = (yield* kernel.generation).id
          yield* quiet
          assert.deepStrictEqual(state.starts, [])

          // The setting a person writes: the same process, no plugin reload, no restart.
          state.settings['runs.minRunningTurns'] = 2
          yield* Effect.flatMap(ConfigStore, store =>
            store.write({ scope: 'installation' }, { plugins: { builtin: { runs: { config: { minRunningTurns: 2, pool: { every: 1 } } } } } }),
          )
          yield* live.apply()
          assert.strictEqual((yield* kernel.generation).id, generation, 'a live setting keeps the generation')

          assert.isTrue(yield* until(() => state.starts.length >= 2))
          yield* quiet
          assert.deepStrictEqual(state.starts, ['aaaa', 'aaab'])

          // Back to 0: the loop stops deciding until the next change.
          state.settings['runs.minRunningTurns'] = 0
          yield* Effect.flatMap(ConfigStore, store => store.write({ scope: 'installation' }, {}))
          yield* live.apply()
          const before = state.reads
          yield* quiet
          assert.deepStrictEqual(state.starts, ['aaaa', 'aaab'])
          assert.strictEqual(state.reads, before, 'nothing is read once the pool is off again')
        }),
      )
    }),
  )

  live('ends with the scope that owns it', () =>
    Effect.gen(function* () {
      const state: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 3, 'runs.pool': { every: 1 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
      }
      const started = yield* Effect.scoped(
        session(
          state,
          Effect.gen(function* () {
            assert.isTrue(yield* until(() => state.starts.length >= 1))

            return { starts: state.starts.length, reads: state.reads }
          }),
        ),
      )
      yield* quiet
      assert.strictEqual(state.starts.length, started.starts)
      assert.strictEqual(state.reads, started.reads, 'a closed plugin forks nothing more')
    }),
  )

  live('a settings change published while the band is being read is lost by nobody', () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const state: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 0, 'runs.pool': { every: 3600 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const live = yield* LiveConfig
          const write = (minimum: number, pool: Record<string, Schema.Json>) =>
            Effect.gen(function* () {
              state.settings['runs.minRunningTurns'] = minimum
              state.settings['runs.pool'] = { every: 3600, ...pool }
              yield* Effect.flatMap(ConfigStore, store =>
                store.write(
                  { scope: 'installation' },
                  { plugins: { builtin: { runs: { config: { minRunningTurns: minimum, pool: { every: 3600, ...pool } } } } } },
                ),
              )
              yield* live.apply()
            })
          // Off, so the loop read 0 and now waits for a change. The change lands while the read that follows it is open:
          // a source subscribed only after that read never hears the minimum that came with it, and the pool stays off.
          yield* quiet
          state.holdMin = gate
          yield* write(0, { maxFailures: 3 })
          assert.isTrue(yield* until(() => state.gated))
          yield* write(3, { maxFailures: 3 })
          state.holdMin = undefined
          yield* Deferred.succeed(gate, undefined)

          assert.isTrue(yield* until(() => state.starts.length >= 3), 'the minimum published under the read still counts')
        }),
      )
    }),
  )

  live('a settings change during a pass lets the start it holds finish, once', () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const watch = yield* PubSub.unbounded<BacklogChange>()
      const state: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 3, 'runs.pool': { every: 3600 } },
        load: 1,
        ready: [{ id: 'aaaa' }],
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
        watch,
        // Held before the boot: an armed pool may make its first pass before this test's body runs.
        holdStart: gate,
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const live = yield* LiveConfig
          // The pass is held inside its first start — the item is claimed and its thread is not made yet — and a change
          // that has nothing to do with the band lands there.
          yield* listening(state)
          yield* PubSub.publish(watch, changed('aaaa'))
          assert.isTrue(yield* until(() => state.startWaits >= 1))
          yield* Effect.flatMap(ConfigStore, store =>
            store.write(
              { scope: 'installation' },
              { plugins: { builtin: { runs: { config: { minRunningTurns: 3, pool: { every: 3600, maxFailures: 3 } } } } } },
            ),
          )
          yield* live.apply()
          state.holdStart = undefined
          yield* Deferred.succeed(gate, undefined)

          assert.isTrue(yield* until(() => state.starts.length >= 1))
          // The change ends the period after the pass under way, and the period after it reads the queue before it decides:
          // that read is the signal that the held pass is over.
          assert.isTrue(yield* until(() => state.reads >= 2))
          // One claim: a pass killed between the claim and its answer would leave the item unfinished, and the next pass
          // would claim it again.
          assert.deepStrictEqual(state.attempts, ['aaaa'])
          assert.deepStrictEqual(state.starts, ['aaaa'])
        }),
      )
    }),
  )

  live('fifty events during one pass are one more pass, never fifty', () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const watch = yield* PubSub.unbounded<BacklogChange>()
      const state: PoolState = {
        runs: [{ threadId: 'thread-working' }],
        keepQueued: true,
        settings: { 'runs.minRunningTurns': 3, 'runs.pool': { every: 2 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
        watch,
        // Held before the boot: an armed pool may make its first pass before this test's body runs.
        holdStart: gate,
      }
      yield* session(
        state,
        Effect.gen(function* () {
          // The first pass is held inside its first start. While it works, the turn that held a place settles and fifty
          // item changes land: one place opens, and one more pass is all that may answer it.
          yield* listening(state)
          yield* PubSub.publish(watch, changed('aaaa'))
          assert.isTrue(yield* until(() => state.startWaits >= 1))
          state.runs.length = 0
          yield* Effect.forEach(
            Array.from({ length: 50 }, (_, index) => changed(readyIds[index % readyIds.length]!)),
            event => PubSub.publish(watch, event),
          )
          // Publishing only enqueues the changes. Keep the start held until the watcher takes the whole burst.
          assert.isTrue(yield* until(() => PubSub.sizeUnsafe(watch) === 0))
          state.holdStart = undefined
          yield* Deferred.succeed(gate, undefined)

          // The held pass starts two (one turn already worked), the one more that the burst earns starts the third.
          assert.isTrue(yield* until(() => state.starts.length >= 3))
          assert.deepStrictEqual(state.starts, ['aaaa', 'aaab', 'aaac'])
          assert.strictEqual(state.reads, 2, 'the pass under way, and one more for the burst it carried')

          // And the burst left the loop able to decide again: the next tick still decides, so the round did not stall.
          assert.isTrue(yield* within(2500, () => state.reads >= 3), 'the burst did not wedge the loop')
          // A fourth read proves the third pass saw the queued turns and did not fill the gap again.
          yield* PubSub.publish(watch, changed('aaad'))
          assert.isTrue(yield* until(() => state.reads >= 4))
          assert.deepStrictEqual(state.attempts, ['aaaa', 'aaab', 'aaac'])
        }),
      )
    }),
  )

  live('a source that failed is opened again on the next tick', () =>
    Effect.gen(function* () {
      const watch = yield* PubSub.unbounded<BacklogChange>()
      const state: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 2, 'runs.pool': { every: 3 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
        watch,
        failWatch: 1,
      }
      yield* session(
        state,
        Effect.gen(function* () {
          // One tick at once, one at three seconds: the board's watch failed at the start and is opened again by then.
          assert.isTrue(yield* until(() => state.reads >= 2))
          yield* listening(state)
          yield* PubSub.publish(watch, changed('aaaa'))
          // The next tick is about three seconds away: an answer inside this window is the reopened source, not the timer.
          assert.isTrue(yield* within(1500, () => state.reads >= 3), 'the source reopened, so its change decided')
        }),
      )
    }),
  )

  live('a pass starts its work as an automation, not as the person at the keyboard', () =>
    Effect.gen(function* () {
      const state: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 2, 'runs.pool': { every: 3600 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
      }
      yield* session(
        state,
        Effect.gen(function* () {
          // The band is already armed at boot, so its first pass needs no event: it must still call `backlog.start` as the
          // pool, or the claim and the thread it makes are recorded as the person's own.
          assert.isTrue(yield* until(() => state.starts.length >= 1))
          assert.strictEqual(state.participant, 'automation:delegation-pool:automation')
        }),
      )
    }),
  )

  live('a pause set during a pass stops the rest of it', () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const watch = yield* PubSub.unbounded<BacklogChange>()
      const state: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 3, 'runs.pool': { every: 3600 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
        watch,
        // Held from the first start the boot pass makes.
        holdStart: gate,
      }
      yield* session(
        state,
        Effect.gen(function* () {
          assert.isTrue(yield* until(() => state.startWaits >= 1))
          // A person pauses while the first item's thread is being made, and the board sends one change: the pass that
          // change wakes can only run after this one ended, so its read of the queue is the signal that this pass stopped.
          state.settings['runs.pool'] = { every: 3600, paused: true }
          state.holdStart = undefined
          yield* listening(state)
          yield* PubSub.publish(watch, changed('aaab'))
          yield* Deferred.succeed(gate, undefined)

          assert.isTrue(yield* until(() => state.reads >= 2))
          assert.deepStrictEqual(state.starts, ['aaaa'], 'the start under way finished, the two behind it did not begin')
        }),
      )
    }),
  )

  live('a fault that hit every start stops the rest of the pass', () =>
    Effect.gen(function* () {
      const watch = yield* PubSub.unbounded<BacklogChange>()
      const state: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 3, 'runs.pool': { every: 3600 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
        watch,
        failSharedOn: 'aaaa',
      }
      yield* session(
        state,
        Effect.gen(function* () {
          assert.isTrue(yield* until(() => state.attempts.length >= 1))
          // The change wakes one pass behind this one, and it finds the pause the fault left: its read of the queue is the
          // signal that the pass with the fault is over.
          yield* listening(state)
          yield* PubSub.publish(watch, changed('aaab'))
          assert.isTrue(yield* until(() => state.reads >= 2))
          // One attempt: the fault is nobody's item's own, so the two other items are left for the next pass.
          assert.deepStrictEqual(state.attempts, ['aaaa'])
          assert.deepStrictEqual(state.starts, [])
        }),
      )
    }),
  )

  live('a reload of runs keeps the pool deciding', () =>
    Effect.gen(function* () {
      const watch = yield* PubSub.unbounded<BacklogChange>()
      const state: PoolState = {
        runs: [],
        settings: { 'runs.minRunningTurns': 2, 'runs.pool': { every: 3600 } },
        load: 1,
        ready: readyIds.map(id => ({ id })),
        starts: [],
        reads: 0,
        minReads: 0,
        startWaits: 0,
        gated: false,
        attempts: [],
        participant: '',
        watch,
      }
      yield* session(
        state,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const live = yield* LiveConfig
          const before = (yield* kernel.generation).id
          yield* listening(state)
          yield* PubSub.publish(watch, changed('aaaa'))
          assert.isTrue(yield* until(() => state.reads >= 1))
          const opened = state.listeners

          // A setting the plugin copies at setup: every built-in is resolved again, runs included, and the loop with it.
          yield* Effect.flatMap(ConfigStore, store =>
            store.write({ scope: 'installation' }, { plugins: { builtin: { runs: { config: { minRunningTurns: 2, maxRunningTurns: 7 } } } } }),
          )
          const applied = yield* live.apply()
          assert.isNotNull(applied.generation)
          assert.isAbove((yield* kernel.generation).id, before)

          // The new loop decides at once, then its own subscription answers a change.
          assert.isTrue(yield* until(() => state.reads >= 2))
          yield* listening(state, opened)
          const decided = state.reads
          yield* PubSub.publish(watch, changed('aaab'))
          assert.isTrue(yield* within(1500, () => state.reads > decided), 'the reloaded loop still follows the board')
        }),
      )
    }),
  )
})

describe('a fault that is nobody’s item’s own', () => {
  it.effect('counts a routing or budget refusal as shared, and an item error as the item’s', () =>
    Effect.sync(() => {
      const shared = (tag: string) => PoolRules.itemFault({ _tag: 'UnknownOperationFailure', error: { _tag: tag } })
      const own = (tag: string) => PoolRules.itemFault({ _tag: 'UnknownOperationFailure', error: { _tag: tag } })

      // Routing and a budget refuse the turn, not the item: every start this pass fails, so none is charged.
      assert.isFalse(shared('BudgetExceeded'))
      assert.isFalse(shared('ModelFailure'))
      assert.isFalse(shared('RouteUnavailable'))
      // The item's own refusals stay the item's.
      assert.isTrue(own('BacklogFailure'))
      assert.isTrue(own('ClaimConflict'))
      assert.isTrue(own('TransitionRefused'))
    }),
  )

  it.effect('keeps a life that ends or parks, and drops a step of one', () =>
    Effect.sync(() => {
      assert.isTrue(PoolRules.opensGap({ event: { _tag: 'Lifecycle', state: 'completed' } }))
      assert.isTrue(PoolRules.opensGap({ event: { _tag: 'Lifecycle', state: 'waitingApproval' } }))
      assert.isFalse(PoolRules.opensGap({ event: { _tag: 'Lifecycle', state: 'running' } }))
      assert.isFalse(PoolRules.opensGap({ event: { _tag: 'Activity' } }))
      assert.isFalse(PoolRules.opensGap({ event: { _tag: 'Cancelled' } }))

      assert.isTrue(PoolRules.readiesItem(changed('aaaa')))
      assert.isFalse(PoolRules.readiesItem({ ...changed('aaaa'), removed: true }))
      assert.isFalse(PoolRules.readiesItem({ _tag: 'Subscribed', removed: false }))
    }),
  )
})
