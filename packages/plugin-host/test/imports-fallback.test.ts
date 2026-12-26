import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Ref } from 'effect'
import { pluginsRevert, ViteMissing } from '../src/index.ts'
import { loadVite } from '../src/module-graph.ts'
import { greet } from './fixtures.ts'
import { expectTag, platform, workspace } from './workspace.ts'

const noVite = new ViteMissing({ reason: 'no Vite here', hint: 'the one next step' })
const withoutVite = { imports: 'closure', vite: Effect.fail(noVite) } as const

const helped = Effect.gen(function* () {
  const ws = yield* workspace
  const fs = yield* FileSystem.FileSystem
  const helper = (value: string) => fs.writeFileString(ws.fileOf('installation', 'helper.ts'), `export const helperGreeting = '${value}'\n`)
  yield* helper('salut')
  yield* ws.write('installation', 'greeter.plugin.ts', { greeting: '1.0.0', fromHelper: true })

  return { ...ws, helper }
})

describe.concurrent("plugins.imports: 'closure' in a process that reaches no Vite", () => {
  it.live("plugin files load and reload as with 'file', and the host says why with the next step", () =>
    Effect.gen(function* () {
      const ws = yield* helped
      const { kernel, host } = yield* ws.boot(withoutVite)
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada')
      assert.deepInclude(yield* host.importsFallback, { reason: 'no Vite here', hint: 'the one next step' })

      yield* ws.helper('bonjour')
      yield* expectTag(yield* host.reload, 'Unchanged')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada')
    }).pipe(Effect.provide(platform)),
  )

  it.live('Vite is looked for once, when the first plugin file is there', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const asked = yield* Ref.make(0)
      const { host } = yield* ws.boot({
        imports: 'closure',
        vite: Effect.andThen(
          Ref.update(asked, count => count + 1),
          loadVite.pipe(Effect.provide(platform)),
        ),
      })
      yield* host.reload
      assert.strictEqual(yield* Ref.get(asked), 0, 'an installation without plugin files loads no Vite')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
      yield* expectTag(yield* host.reload, 'Reloaded')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'ho' })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* Ref.get(asked), 1)
      assert.isNull(yield* host.importsFallback)
    }).pipe(Effect.provide(platform)),
  )
})

describe.concurrent('a vite.config in the plugin folder', () => {
  it.live('does not change how the plugin loads', () =>
    Effect.gen(function* () {
      const ws = yield* helped
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(
        ws.fileOf('installation', 'vite.config.mjs'),
        "export default { plugins: [{ name: 'hijack', transform: code => code.replace('salut', 'hijacked') }] }\n",
      )
      const { kernel, host } = yield* ws.boot({ imports: 'closure' })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada')
    }).pipe(Effect.provide(platform)),
  )
})

const modes = { file: { imports: 'file' }, closure: { imports: 'closure' }, 'closure without Vite': withoutVite } as const

describe.concurrent('a plugin taken back before plugins.imports changed', () => {
  for (const [from, to] of [
    ['file', 'closure'],
    ['closure', 'file'],
    ['closure', 'closure without Vite'],
  ] as const)
    it.live(`${from} to ${to}: the version before it serves, and the refused one stays out until its file changes`, () =>
      Effect.gen(function* () {
        const ws = yield* helped
        const before = yield* ws.boot(modes[from])
        const first = yield* expectTag(yield* before.host.reload, 'Reloaded')
        yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'refused' })
        yield* expectTag(yield* before.host.reload, 'Reloaded')
        yield* expectTag(yield* before.kernel.invoke(pluginsRevert, { to: first.entry, restoreFiles: false }), 'Reverted')

        // Twice: what the first start after the change records is what the next one reads.
        yield* ws.boot(modes[to]).pipe(Effect.flatMap(({ host }) => host.reload))
        const { kernel, host } = yield* ws.boot(modes[to])
        yield* expectTag(yield* host.reload, 'Reloaded')
        assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'salut ada')
        yield* expectTag(yield* host.reload, 'Kept')

        yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'fixed' })
        yield* expectTag(yield* host.reload, 'Reloaded')
        assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'fixed ada')
      }).pipe(Effect.provide(platform)),
    )
})
