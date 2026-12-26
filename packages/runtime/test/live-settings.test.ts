import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { ConfigStore, LiveConfig } from '@notrecode/runtime-contracts/services'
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
import { onlyBuiltins } from '../src/testing.ts'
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

/** A boot of `delegation` and the built-ins `also` names, with one thread whose message stream is open. */
const withOpenStream = <A, E>(
  use: (session: { readonly thread: string; readonly starts: Queue.Queue<string> }) => Effect.Effect<A, E, Kernel | ConfigStore | LiveConfig>,
  also: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const starts = yield* Queue.unbounded<string>()
    yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { delegation: { config: { maxDepth: 2, maxTasksPerCall: 28 } } } } })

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
          builtins: onlyBuiltins(['threads', 'delegation', ...also]).entries,
          pluginLoad: 'off',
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

/**
 * One proof per declared live setting: while it was never set the plugin's default counts, then a new value counts at the
 * next call. A setting without one may not be declared.
 */
const proofs = {
  'delegation.maxChildren': withOpenStream(({ thread, starts }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const live = yield* LiveConfig
      const generation = (yield* kernel.generation).id
      // Never set, as on every new installation: the plugin's own default counts.
      assert.include(yield* refusal(thread, 9), 'would exceed 8')

      yield* configOf('delegation', { maxChildren: 2, maxDepth: 2, maxTasksPerCall: 28 })
      const applied = yield* live.apply()
      assert.deepStrictEqual([...applied.changed], ['plugins.builtin.delegation'])
      assert.isNull(applied.generation)
      assert.include(yield* refusal(thread, 3), 'would exceed 2')
      assert.strictEqual((yield* kernel.generation).id, generation)

      // The control: a setting the plugin copies at setup still rebuilds, and that is what restarts the stream.
      yield* configOf('delegation', { maxChildren: 2, maxDepth: 3, maxTasksPerCall: 28 })
      assert.strictEqual((yield* live.apply()).generation, generation + 1)
      yield* Queue.take(starts)
      assert.strictEqual(yield* Queue.size(starts), 0, 'the stream started again once, for the rebuild alone')
    }),
  ),
  'side-chat.onlyReads': withOpenStream(
    ({ thread, starts }) =>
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
    ['side-chat'],
  ),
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
