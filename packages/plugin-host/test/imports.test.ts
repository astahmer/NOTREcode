import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Fiber, FileSystem, PubSub } from 'effect'
import { type ReloadOutcome } from '../src/index.ts'
import { greet } from './fixtures.ts'
import { expectTag, platform, untilOutcome, workspace } from './workspace.ts'

/** One defect during the window: enough to condemn the version the host is probing. */
const probation = { window: '10 seconds', maxDefects: 1 } as const

const nextReverted = (outcomes: PubSub.Subscription<ReloadOutcome>) =>
  Effect.repeat(PubSub.take(outcomes), { until: outcome => outcome._tag === 'Reverted' }).pipe(Effect.flatMap(outcome => expectTag(outcome, 'Reverted')))

/**
 * `plugins.imports`: what one plugin version is made of. Node never unloads an ES module, so under the plain loader a
 * helper a plugin imports stays the one it imported first; `closure` versions the plugin by its whole relative import
 * graph and loads it through Vite's module runner, which can drop that helper.
 */
describe.concurrent('plugin imports', () => {
  it.live('a helper file is part of the version it belongs to: editing it alone reloads the plugin that imports it', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const fs = yield* FileSystem.FileSystem
      const helper = (value: string) => fs.writeFileString(ws.fileOf('installation', 'helper.ts'), `export const helperGreeting = '${value}'\n`)
      yield* helper('salut')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: '1.0.0', fromHelper: true })
      const { kernel, host } = yield* ws.boot({ imports: 'closure' })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada')

      const outcomes = yield* host.subscribe
      const watcher = yield* Effect.forkChild(host.watch)
      // The plugin file itself does not change: only a file it imports does.
      const edited = yield* expectTag(yield* untilOutcome(helper('bonjour'), outcomes), 'Reloaded')
      assert.deepStrictEqual(edited.changes.changed, ['greeter'], 'the plugin whose graph changed is the one that reloads')
      assert.deepStrictEqual(edited.imported, ['installation/greeter.plugin.ts'])
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'bonjour ada')
      yield* Fiber.interrupt(watcher)
    }).pipe(Effect.provide(platform)),
  )

  it.live('a helper in a subdirectory of the source is watched too: a plugin laid out as a package reloads on its edit', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(ws.fileOf('installation', 'src'), { recursive: true })
      const helper = (value: string) => fs.writeFileString(ws.fileOf('installation', 'src/helper.ts'), `export const helperGreeting = '${value}'\n`)
      yield* helper('salut')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: '1.0.0', fromHelper: true, helperAt: './src/helper.ts' })
      const { kernel, host } = yield* ws.boot({ imports: 'closure' })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada')

      const outcomes = yield* host.subscribe
      const watcher = yield* Effect.forkChild(host.watch)
      const edited = yield* expectTag(yield* untilOutcome(helper('bonjour'), outcomes), 'Reloaded')
      assert.deepStrictEqual(edited.changes.changed, ['greeter'])
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'bonjour ada')
      yield* Fiber.interrupt(watcher)
    }).pipe(Effect.provide(platform)),
  )

  it.live('a JavaScript helper is watched like a TypeScript one', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const fs = yield* FileSystem.FileSystem
      const helper = (value: string) => fs.writeFileString(ws.fileOf('installation', 'helper.js'), `export const helperGreeting = '${value}'\n`)
      yield* helper('salut')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: '1.0.0', fromHelper: true, helperAt: './helper.js' })
      const { kernel, host } = yield* ws.boot({ imports: 'closure' })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada')

      const outcomes = yield* host.subscribe
      const watcher = yield* Effect.forkChild(host.watch)
      // The host also reads everything by itself while its watchers arm, which hid the first three saves of an unwatched file.
      for (const word of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
        yield* expectTag(yield* untilOutcome(helper(word), outcomes), 'Reloaded')
        assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), `${word} ada`)
      }
      yield* Fiber.interrupt(watcher)
    }).pipe(Effect.provide(platform)),
  )

  it.live('a rebuilt view under ui/ is a new version of the plugin beside it, so its panel loads the new build', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(ws.fileOf('installation', 'ui'), { recursive: true })
      const view = (value: string) => fs.writeFileString(ws.fileOf('installation', 'ui/panel.js'), `export default '${value}'\n`)
      yield* view('one')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: '1.0.0' })
      const { host } = yield* ws.boot({ imports: 'closure' })
      yield* expectTag(yield* host.reload, 'Reloaded')

      const outcomes = yield* host.subscribe
      const watcher = yield* Effect.forkChild(host.watch)
      const rebuilt = yield* expectTag(yield* untilOutcome(view('two'), outcomes), 'Reloaded')
      assert.deepStrictEqual(rebuilt.changes.changed, ['greeter'])
      yield* Fiber.interrupt(watcher)
    }).pipe(Effect.provide(platform)),
  )

  it.live('the plain loader keeps the helper a plugin imported first, which is why closure exists', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const fs = yield* FileSystem.FileSystem
      const helper = (value: string) => fs.writeFileString(ws.fileOf('installation', 'helper.ts'), `export const helperGreeting = '${value}'\n`)
      yield* helper('salut')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: '1.0.0', fromHelper: true })
      const { kernel, host } = yield* ws.boot()
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada')

      // Nothing the host hashes moved: the file that serves is the same, so a reload is `Unchanged` and the answer stands.
      yield* helper('bonjour')
      assert.strictEqual((yield* host.reload)._tag, 'Unchanged')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada')

      // Editing the plugin file itself re-imports it under a new URL, and it still answers from the helper loaded first:
      // Node's module cache is keyed by resolved URL, and `./helper.ts` resolves to the same one.
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: '1.0.1', fromHelper: true })
      const edited = yield* expectTag(yield* host.reload, 'Reloaded')
      assert.deepStrictEqual(edited.changes.changed, ['greeter'])
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada')
    }).pipe(Effect.provide(platform)),
  )

  it.live('a version whose graph changed that throws during probation is reverted, and the version before it answers again', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(ws.fileOf('installation', 'helper.ts'), "export const helperGreeting = 'salut'\n")
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: '1.0.0', fromHelper: true })
      const { kernel, host } = yield* ws.boot({ imports: 'closure', probation })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada')
      const outcomes = yield* host.subscribe

      // A new version of the plugin file that throws: it loads, so only its behavior can condemn it.
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'oops', broken: true })
      yield* expectTag(yield* host.reload, 'Reloaded')
      const defect = yield* Effect.exit(kernel.invoke(greet, { name: 'ada' }))
      assert.isTrue(Exit.hasDies(defect), `the new version throws: ${String(defect)}`)

      const reverted = yield* nextReverted(outcomes)
      assert.deepStrictEqual(reverted.plugins, ['greeter'])
      assert.match(reverted.reason, /1 defects in greeter during probation/)
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada', 'the version that served before answers again')
    }).pipe(Effect.provide(platform)),
  )

  it.live('a helper edit that breaks the plugin keeps the generation that serves and names the file', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(ws.fileOf('installation', 'helper.ts'), "export const helperGreeting = 'salut'\n")
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: '1.0.0', fromHelper: true })
      const { kernel, host } = yield* ws.boot({ imports: 'closure' })
      yield* expectTag(yield* host.reload, 'Reloaded')

      // A helper with a syntax error: the graph does not load, so the version serving now keeps serving.
      yield* fs.writeFileString(ws.fileOf('installation', 'helper.ts'), 'export const helperGreeting = {{{ not typescript\n')
      const kept = yield* expectTag(yield* host.reload, 'Kept')
      assert.include(kept.reason, 'helper.ts')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada', 'the last good version answers')

      // Fixing it is one more reload, with no restart.
      yield* fs.writeFileString(ws.fileOf('installation', 'helper.ts'), "export const helperGreeting = 'bonjour'\n")
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'bonjour ada')
    }).pipe(Effect.provide(platform)),
  )
})
