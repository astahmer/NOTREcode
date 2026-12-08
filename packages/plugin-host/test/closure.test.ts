import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Layer, Path } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { importClosure, relativeSpecifiers } from '../src/closure.ts'

const platform = Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto)

/** The hash the host uses: sha256 of the text, so two runs of one graph agree. */
const hashOf = Effect.gen(function* () {
  const digest = yield* Digest.Digest
  const encoder = new TextEncoder()
  return (text: string) => digest.digestHex(Digest.sha256, encoder.encode(text))
})

describe.concurrent('import closure', () => {
  it.effect('relative specifiers only: a bare name is left to Node, and each is listed once', () =>
    Effect.sync(() => {
      const source = [
        "import { a } from './a.ts'",
        "import './b.ts'",
        "import { c } from '../c.ts'",
        "export * from './d.ts'",
        "const lazy = () => import('./e.ts')",
        "import { effect } from 'effect'",
        "import { kernel } from '@maocode/kernel'",
        "import { same } from './a.ts'",
      ].join('\n')
      assert.deepStrictEqual(relativeSpecifiers(source), ['./a.ts', './b.ts', '../c.ts', './d.ts', './e.ts'])
    }),
  )

  it.effect('hashes the plugin file and every relative import under it, deterministically', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const hash = yield* hashOf
      const root = path.join(import.meta.dirname, '..', '.runtime', `closure-${Math.random().toString(36).slice(2)}`)
      const plugins = path.join(root, 'plugins')
      const nested = path.join(plugins, 'lib')
      yield* fs.makeDirectory(nested, { recursive: true })
      yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
      const entry = path.join(plugins, 'greeter.plugin.ts')
      yield* fs.writeFileString(entry, "import { helper } from './lib/helper.ts'\nexport default helper\n")
      yield* fs.writeFileString(path.join(nested, 'helper.ts'), "export { deep } from './deep.ts'\nexport const helper = 'one'\n")
      yield* fs.writeFileString(path.join(nested, 'deep.ts'), 'export const deep = 1\n')

      const closureOf = importClosure({ entry, read: file => fs.readFileString(file), hash })
      const first = yield* closureOf
      assert.deepStrictEqual(first.files, ['greeter.plugin.ts', path.join('lib', 'deep.ts'), path.join('lib', 'helper.ts')].sort())
      assert.strictEqual((yield* closureOf).hash, first.hash, 'the same graph on disk hashes the same')

      // A file two levels down: still the plugin file's version.
      yield* fs.writeFileString(path.join(nested, 'deep.ts'), 'export const deep = 2\n')
      const changed = yield* closureOf
      assert.notStrictEqual(changed.hash, first.hash)
      assert.deepStrictEqual(changed.files, first.files, 'the same files, different content')

      // A file nothing imports is not part of it, so its edit is not a new version.
      yield* fs.writeFileString(path.join(plugins, 'unrelated.ts'), 'export {}\n')
      assert.strictEqual((yield* closureOf).hash, changed.hash)
    }).pipe(Effect.provide(platform)),
  )

  it.effect('the built UI beside a plugin file is part of its version: a rebuilt island is a new version', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const hash = yield* hashOf
      const root = path.join(import.meta.dirname, '..', '.runtime', `closure-${Math.random().toString(36).slice(2)}`)
      const built = path.join(root, 'ui', 'panels')
      yield* fs.makeDirectory(built, { recursive: true })
      yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
      const entry = path.join(root, 'printers.plugin.ts')
      yield* fs.writeFileString(entry, 'export default 1\n')
      yield* fs.writeFileString(path.join(built, 'panel.js'), 'export default 1\n')
      yield* fs.writeFileString(path.join(built, 'panel.css'), '.a{color:red}\n')
      yield* fs.writeFileString(path.join(root, 'ui', 'notes.txt'), 'not served\n')

      const closureOf = importClosure({
        entry,
        read: file => fs.readFileString(file),
        hash,
        list: directory => fs.readDirectory(directory, { recursive: true }),
      })
      const first = yield* closureOf
      assert.deepStrictEqual(first.files, ['printers.plugin.ts', path.join('ui', 'panels', 'panel.css'), path.join('ui', 'panels', 'panel.js')])

      yield* fs.writeFileString(path.join(built, 'panel.js'), 'export default 2\n')
      assert.notStrictEqual((yield* closureOf).hash, first.hash, 'a rebuilt module is a new version')
      const rebuilt = (yield* closureOf).hash
      yield* fs.writeFileString(path.join(root, 'ui', 'notes.txt'), 'still not served\n')
      assert.strictEqual((yield* closureOf).hash, rebuilt, 'a file ui.module never serves is not part of it')
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a plugin file that is gone is the one hard failure; a missing helper is simply not in the graph', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const hash = yield* hashOf
      const root = path.join(import.meta.dirname, '..', '.runtime', `closure-${Math.random().toString(36).slice(2)}`)
      yield* fs.makeDirectory(root, { recursive: true })
      yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
      const entry = path.join(root, 'a.plugin.ts')
      yield* fs.writeFileString(entry, "import './gone.ts'\nexport const a = 'a'\n")
      const closure = yield* importClosure({ entry, read: file => fs.readFileString(file), hash })
      assert.deepStrictEqual(closure.files, ['a.plugin.ts'])

      const failure = yield* Effect.flip(importClosure({ entry: path.join(root, 'missing.plugin.ts'), read: file => fs.readFileString(file), hash }))
      assert.include(String(failure), 'missing.plugin.ts')
    }).pipe(Effect.provide(platform)),
  )
})
