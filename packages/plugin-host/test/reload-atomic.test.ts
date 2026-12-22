import { assert, describe, it } from '@effect/vitest'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Fiber, Ref, Stream } from 'effect'
import { pluginsRevert } from '../src/index.ts'
import { basePlugin, greet } from './fixtures.ts'
import { expectTag, platform, workspace } from './workspace.ts'

/** A base plugin whose setup fails while `failing` holds true: a port in use, a missing binary, a bad setting. */
const switchable = (failing: Ref.Ref<boolean>, id = 'switchable') =>
  definePlugin({ id, version: '1.0.0', setup: Effect.flatMap(Ref.get(failing), fails => (fails ? Effect.fail(`${id} exploded`) : Effect.succeed([]))) })

describe.concurrent('plugin host reload is atomic', () => {
  it.live('a failing setup never publishes a generation without the plugin that was serving', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
      const { host } = yield* ws.boot()
      const loaded = yield* expectTag(yield* host.reload, 'Reloaded')

      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'broken', setupFails: true })
      const kept = yield* expectTag(yield* host.reload, 'Kept')
      assert.include(kept.reason, 'greeter')
      assert.include(kept.reason, 'setup exploded')
      assert.strictEqual(kept.generation, loaded.generation, 'the rejected edit published no generation at all')

      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hey' })
      const fixed = yield* expectTag(yield* host.reload, 'Reloaded')
      assert.deepStrictEqual(fixed.changes, { added: [], removed: [], changed: ['greeter'] }, 'the fix replaces the version that kept serving')
    }).pipe(Effect.provide(platform)),
  )

  it.live('an edit that would drop a serving base plugin is kept out, and loads once that plugin sets up again', () =>
    Effect.gen(function* () {
      const failing = yield* Ref.make(false)
      const ws = yield* workspace
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
      const { kernel, host } = yield* ws.boot({ base: [basePlugin, switchable(failing)] })
      yield* expectTag(yield* host.reload, 'Reloaded')

      yield* Ref.set(failing, true)
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hey' })
      assert.include((yield* expectTag(yield* host.reload, 'Kept')).reason, 'switchable exploded')
      assert.isTrue((yield* kernel.generation).plugins.some(plugin => plugin.id === 'switchable'))
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'hi a')

      yield* Ref.set(failing, false)
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'hey a')
    }).pipe(Effect.provide(platform)),
  )

  it.live('a base plugin already failing at boot blocks neither a plugin edit, a revert nor a config change, and joins once it recovers', () =>
    Effect.gen(function* () {
      const failing = yield* Ref.make(true)
      const ws = yield* workspace
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
      const base = [basePlugin, switchable(failing)]
      const { kernel, host } = yield* ws.boot({ base })
      const serves = Effect.map(kernel.generation, info => info.plugins.some(plugin => plugin.id === 'switchable'))
      yield* expectTag(yield* host.reload, 'Reloaded')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hey' })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'hey a')
      yield* kernel.invoke(pluginsRevert, { to: 1, restoreFiles: true })
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'hi a')

      yield* expectTag(yield* host.reconfigure({ base: [...base, switchable(yield* Ref.make(false), 'added')] }), 'Reloaded')
      assert.isTrue((yield* kernel.generation).plugins.some(plugin => plugin.id === 'added'))
      assert.isFalse(yield* serves)

      const refused = yield* expectTag(yield* host.reconfigure({ base: [...base, switchable(yield* Ref.make(true), 'newcomer')] }), 'Kept')
      assert.include(refused.reason, 'newcomer exploded', 'a plugin the change turns on must set up')

      yield* Ref.set(failing, false)
      yield* expectTag(yield* host.reconfigure({ base }), 'Reloaded')
      assert.isTrue(yield* serves)

      yield* Ref.set(failing, true)
      const now = yield* expectTag(yield* host.reconfigure({ base: [basePlugin, switchable(failing)] }), 'Kept')
      assert.include(now.reason, 'switchable exploded', 'once it serves, it is protected like any other')
    }).pipe(Effect.provide(platform)),
  )

  it.live('subscribers of the kernel generations see only whole plugin sets across failed edits', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'v0' })
      const { kernel, host } = yield* ws.boot()
      const first = yield* expectTag(yield* host.reload, 'Reloaded')
      const seen = yield* Effect.forkChild(
        kernel.generations.pipe(
          Stream.takeUntil(info => info.plugins.some(plugin => plugin.version.startsWith('last+'))),
          Stream.runCollect,
        ),
        { startImmediately: true },
      )
      for (const attempt of [1, 2, 3]) {
        yield* ws.write('installation', 'greeter.plugin.ts', { greeting: `v${attempt}`, setupFails: true })
        yield* expectTag(yield* host.reload, 'Kept')
      }
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'last' })
      const last = yield* expectTag(yield* host.reload, 'Reloaded')
      const generations = yield* Fiber.join(seen)
      assert.deepStrictEqual(
        generations.map(info => info.id),
        [first.generation, last.generation],
      )
      assert.isTrue(generations.every(info => info.plugins.some(plugin => plugin.id === 'greeter')))
    }).pipe(Effect.provide(platform)),
  )
})
