import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { ConfigStore, type JsonObject, LiveConfig } from '@notrecode/runtime-contracts/services'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { lockedThreads } from '@notrecode/threads/ancestry'
import { messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Layer, Queue, Schema, Stream } from 'effect'
import { local } from '../src/index.ts'
import { builtin } from '../src/builtin.ts'
import type { BuiltinPlugin } from '../src/builtins.ts'
import { environment, platform, scratch } from './harness.ts'

/** Offers once each time the message stream starts: at the subscription, then at every restart. */
const startsOf = (starts: Queue.Queue<string>) =>
  definePlugin({
    id: 'fixture-stream-starts',
    version: '1.0.0',
    setup: Effect.succeed([contribute(messagesWatch).prepare({ name: 'count', map: input => Effect.as(Queue.offer(starts, input.thread), input) })]),
  })

const configOf = (id: string, config: Schema.Json) =>
  Effect.flatMap(ConfigStore, store => store.write({ scope: 'installation' }, { plugins: { builtin: { [id]: { config } } } }))

/** A boot with `plugin` set to `config` and one thread whose message stream is open. */
const withOpenStream = <A, E>(
  { plugin, config }: { readonly plugin: string; readonly config: JsonObject },
  use: (session: { readonly thread: string; readonly starts: Queue.Queue<string> }) => Effect.Effect<A, E, Kernel | ConfigStore | LiveConfig>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const starts = yield* Queue.unbounded<string>()
    yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { [plugin]: { config } } } })

    return yield* Effect.gen(function* () {
      const kernel = yield* Kernel
      const thread = yield* kernel.invoke(threadsCreate, { title: 'coordinator' })
      yield* Effect.forkScoped(Stream.runDrain(kernel.stream(messagesWatch, { thread: thread.id })), { startImmediately: true })
      yield* Queue.take(starts)

      return yield* use({ thread: thread.id, starts })
    }).pipe(
      Effect.provide(
        local({
          project: dirs.project,
          pluginLoad: 'off',
          // The pool reads the backlog, off in a new installation. Switched on here and not in the file: each case replaces
          // the whole file, which would switch it off again.
          builtins: distribution => distribution.map(entry => (entry.id === 'backlog' ? { ...entry, enabledByDefault: true } : entry)),
          plugins: [startsOf(starts)],
        }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
      ),
    )
  }).pipe(Effect.scoped, Effect.provide(platform))

/** Why `agent.delegate` refuses `count` tasks: past the limit it starts nothing, so no case here needs a model. */
const refusal = (thread: string, count: number) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const tasks = Array.from({ length: count }, (_, index) => ({ task: `task ${index}` }))

    return JSON.stringify(yield* Effect.flip(kernel.invokeEncoded('agent.delegate', { threadId: thread, tasks })))
  })

const OpenedSideChat = Schema.Struct({ sideChat: Schema.Struct({ threadId: Schema.String }) })

/** Whether a side chat a person opens now, always a new one, only reads (`held`) or may change files (`free`). */
const newSideChat = (thread: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const opened = yield* kernel.invokeEncoded('threads.side.open', { thread, new: true }).pipe(withInvocation(human('alice')))
    const { sideChat } = yield* Schema.decodeUnknownEffect(OpenedSideChat)(opened)

    return yield* OnlyReads.stateOf(sideChat.threadId, lockedThreads)
  })

const Resolved = Schema.Struct({ preset: Schema.NullOr(Schema.Struct({ id: Schema.String })) })
const Listed = Schema.Struct({ presets: Schema.Array(Schema.Struct({ id: Schema.String, active: Schema.String })) })

/** Writes `agent-presets.<field>` and proves that no plugin loads again; then `picker`, which does load them again. */
const presetSetting = (options: { readonly field: string; readonly value: Schema.Json; readonly read: Effect.Effect<Schema.Json, unknown, Kernel> }) =>
  withOpenStream({ plugin: 'agent-presets', config: {} }, ({ starts }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const live = yield* LiveConfig
      const generation = (yield* kernel.generation).id
      // Read once before the change, so a kept catalog would show.
      assert.notDeepEqual(yield* options.read, options.value)

      yield* configOf('agent-presets', { [options.field]: options.value })
      const applied = yield* live.apply()
      assert.deepStrictEqual([...applied.changed], ['plugins.builtin.agent-presets'])
      assert.isNull(applied.generation)
      assert.deepStrictEqual(yield* options.read, options.value)
      assert.strictEqual((yield* kernel.generation).id, generation)

      // Taken back, as `config.unset` leaves the file: the last setting goes with every parent it leaves empty.
      yield* Effect.flatMap(ConfigStore, store => store.write({ scope: 'installation' }, {}))
      assert.isNull((yield* live.apply()).generation)
      assert.notDeepEqual(yield* options.read, options.value)
      assert.strictEqual((yield* kernel.generation).id, generation)

      yield* configOf('agent-presets', { [options.field]: options.value, picker: false })
      assert.strictEqual((yield* live.apply()).generation, generation + 1)
      yield* Queue.take(starts)
      assert.strictEqual(yield* Queue.size(starts), 0, 'the stream started again once, for the rebuild alone')
    }),
  )

const FillRefusal = Schema.Struct({ refused: Schema.String })

/** The boot's own `delegation` entry kept beside the `runs` one: a write replaces the whole document, and dropping it would rebuild. */
const poolConfigOf = (config: Schema.Json) =>
  Effect.flatMap(ConfigStore, store =>
    store.write({ scope: 'installation' }, { plugins: { builtin: { delegation: { config: { maxTasksPerCall: 28 } }, runs: { config } } } }),
  )

/**
 * A `runs` setting the automatic pool reads in each call: one write per step, each keeping the generation, then the
 * control — a `runs` key the plugin copies at setup still rebuilds, which is what would restart an open stream.
 */
const poolSetting = (steps: ReadonlyArray<{ readonly config: JsonObject; readonly refused: string }>) =>
  withOpenStream({ plugin: 'delegation', config: { maxTasksPerCall: 28 } }, ({ starts }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const live = yield* LiveConfig
      const generation = (yield* kernel.generation).id
      // No target: `runs.minRunningTurns` decides, and `runs.pool` holds the guards the decision reads.
      const refused = () =>
        Effect.gen(function* () {
          const answer = yield* Schema.decodeUnknownEffect(FillRefusal)(
            // A load gate no machine is under: the proof reads the band and the queue, not how busy this host is.
            yield* kernel.invokeEncoded('delegation.fill', { loadBelow: 2_000, max: 1 }).pipe(withInvocation(human('alice'))),
          )

          return answer.refused
        })
      // Never set, as on every new installation: the minimum is 0, so nothing starts on its own.
      assert.strictEqual(yield* refused(), 'off')

      for (const step of steps) {
        yield* poolConfigOf(step.config)
        const applied = yield* live.apply()
        assert.deepStrictEqual([...applied.changed], ['plugins.builtin.runs'])
        assert.isNull(applied.generation)
        assert.strictEqual((yield* kernel.generation).id, generation)
        assert.strictEqual(yield* refused(), step.refused)
      }

      const last = steps[steps.length - 1]
      yield* poolConfigOf({ ...last?.config, maxRunningTurns: 7 })
      assert.strictEqual((yield* live.apply()).generation, generation + 1)
      yield* Queue.take(starts)
      assert.strictEqual(yield* Queue.size(starts), 0, 'the stream started again once, for the rebuild alone')
    }),
  )

/** One proof per declared live setting: while it was never set the plugin's default counts, then a new value counts at the
 * next call. A setting without one may not be declared.
 */
const proofs = {
  'runs.minRunningTurns': poolSetting([{ config: { minRunningTurns: 3 }, refused: 'emptyQueue' }]),
  // The pool's own guards, read by the same call: a pause a person set is what a decision answers with.
  'runs.pool': poolSetting([
    { config: { minRunningTurns: 3 }, refused: 'emptyQueue' },
    { config: { minRunningTurns: 3, pool: { paused: true } }, refused: 'paused' },
  ]),
  'delegation.maxChildren': withOpenStream({ plugin: 'delegation', config: { maxDepth: 2, maxTasksPerCall: 28 } }, ({ thread, starts }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const live = yield* LiveConfig
      const generation = (yield* kernel.generation).id
      // Never set, as on every new installation: the plugin's own default counts.
      const past = yield* refusal(thread, 9)
      assert.include(past, 'of 8 allowed')
      assert.include(past, 'would exceed maxChildren')

      yield* configOf('delegation', { maxChildren: 2, maxDepth: 2, maxTasksPerCall: 28 })
      const applied = yield* live.apply()
      assert.deepStrictEqual([...applied.changed], ['plugins.builtin.delegation'])
      assert.isNull(applied.generation)
      assert.include(yield* refusal(thread, 3), 'of 2 allowed')
      assert.strictEqual((yield* kernel.generation).id, generation)

      // The control: a setting the plugin copies at setup still rebuilds, and that is what restarts the stream.
      yield* configOf('delegation', { maxChildren: 2, maxDepth: 3, maxTasksPerCall: 28 })
      assert.strictEqual((yield* live.apply()).generation, generation + 1)
      yield* Queue.take(starts)
      assert.strictEqual(yield* Queue.size(starts), 0, 'the stream started again once, for the rebuild alone')
    }),
  ),
  /**
   * `maxUncollected` refuses only results that already ended, so a call with nothing collected passes it: the proof
   * needs a refusal that answers after the limit, and that is the load gate at 0, which no machine is under.
   */
  'delegation.maxUncollected': withOpenStream({ plugin: 'delegation', config: { maxTasksPerCall: 28, loadBelow: 0 } }, ({ thread, starts }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const live = yield* LiveConfig
      const generation = (yield* kernel.generation).id
      // Never set: the default 32 lets three more be asked for, and the load gate is what answers.
      const underDefault = yield* refusal(thread, 3)
      assert.include(underDefault, 'at or above 0')
      assert.notInclude(underDefault, 'maxUncollected')

      yield* configOf('delegation', { maxTasksPerCall: 28, loadBelow: 0, maxUncollected: 2 })
      const applied = yield* live.apply()
      assert.deepStrictEqual([...applied.changed], ['plugins.builtin.delegation'])
      assert.isNull(applied.generation)
      const lowered = yield* refusal(thread, 3)
      assert.include(lowered, 'uncollected (of 2 allowed)')
      assert.include(lowered, 'would exceed maxUncollected')
      assert.strictEqual((yield* kernel.generation).id, generation)

      // The control: a setting the plugin copies at setup still rebuilds, and that is what restarts the stream.
      yield* configOf('delegation', { maxTasksPerCall: 2, loadBelow: 0, maxUncollected: 2 })
      assert.strictEqual((yield* live.apply()).generation, generation + 1)
      yield* Queue.take(starts)
      assert.strictEqual(yield* Queue.size(starts), 0, 'the stream started again once, for the rebuild alone')
    }),
  ),
  'side-chat.onlyReads': withOpenStream({ plugin: 'delegation', config: { maxDepth: 2, maxTasksPerCall: 28 } }, ({ thread, starts }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const store = yield* ConfigStore
      const live = yield* LiveConfig
      const generation = (yield* kernel.generation).id
      const write = (maxDepth: number) =>
        store.write(
          { scope: 'installation' },
          { plugins: { builtin: { delegation: { config: { maxDepth, maxTasksPerCall: 28 } }, 'side-chat': { config: { onlyReads: true } } } } },
        )
      // Never set: a side chat may change files like its thread.
      assert.strictEqual(yield* newSideChat(thread), 'free')

      yield* write(2)
      const applied = yield* live.apply()
      assert.deepStrictEqual([...applied.changed], ['plugins.builtin.side-chat'])
      assert.isNull(applied.generation)
      assert.strictEqual(yield* newSideChat(thread), 'held')
      assert.strictEqual((yield* kernel.generation).id, generation)

      // The control, as above: only a setting copied at setup rebuilds and restarts the stream.
      yield* write(3)
      assert.strictEqual((yield* live.apply()).generation, generation + 1)
      yield* Queue.take(starts)
      assert.strictEqual(yield* Queue.size(starts), 0, 'the stream started again once, for the rebuild alone')
    }),
  ),
  'agent-presets.preset': presetSetting({
    field: 'preset',
    value: 'reviewer',
    read: Effect.gen(function* () {
      const { preset } = yield* Schema.decodeUnknownEffect(Resolved)(yield* (yield* Kernel).invokeEncoded('agentPresets.resolve', {}))

      return preset?.id ?? null
    }),
  }),
  'agent-presets.disabled': presetSetting({
    field: 'disabled',
    value: ['reviewer'],
    read: Effect.gen(function* () {
      const { presets } = yield* Schema.decodeUnknownEffect(Listed)(yield* (yield* Kernel).invokeEncoded('agentPresets.list', {}))

      return presets.flatMap(preset => (preset.active === 'disabled' ? [preset.id] : []))
    }),
  }),
}

describe('settings read live', () => {
  for (const [setting, proof] of Object.entries(proofs))
    // Live clock: a whole local runtime boots and serves a real stream.
    it.live(`${setting}: the new value counts at the next call and no open stream restarts`, () => proof, 10_000)

  it.effect('every setting a built-in declares live has its proof here', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      let shipped: ReadonlyArray<BuiltinPlugin> = []
      yield* Effect.void.pipe(
        Effect.provide(
          local({
            project: null,
            pluginLoad: 'off',
            builtins: distribution => {
              shipped = distribution
              return []
            },
          }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
        ),
      )
      const declared = shipped.flatMap(entry => (entry.liveSettings ?? []).map(field => `${entry.id}.${field}`))
      assert.deepStrictEqual(declared.toSorted(), Object.keys(proofs).toSorted())
    }).pipe(Effect.provide(platform)),
  )

  it.effect('the loaded config holds no live setting, so none can go stale and a fallback finds nothing there', () =>
    Effect.gen(function* () {
      const seen: Array<object> = []
      const entry = builtin({
        id: 'fixture',
        description: 'Keeps the config it was loaded with.',
        enabledByDefault: true,
        config: Schema.Struct({ limit: Schema.Int, other: Schema.Int }),
        liveSettings: ['limit'],
        plugins: config => {
          seen.push(config)
          return []
        },
      })
      yield* entry.resolve({ limit: 1, other: 2 })
      assert.deepStrictEqual(seen, [{ other: 2 }])
    }),
  )
})
