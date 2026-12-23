import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, layer } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

layer(NodeServices.layer)('a worker asks for a whole module graph at once', it => {
  it.effect('a module imported by a computed URL brings what it imports', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: 'graph-fetch-' }), made => fs.realPath(made))
      yield* fs.writeFileString(path.join(directory, 'deepest.ts'), `export const word: string = 'deepest'\n`)
      yield* fs.writeFileString(path.join(directory, 'middle.ts'), `export { word } from './deepest.ts'\n`)
      yield* fs.writeFileString(path.join(directory, 'entry.ts'), `export { word } from './middle.ts'\n`)
      const fetches = globalThis.__notrecode_graph_fetch__
      const before = fetches?.counts.answered ?? 0
      const url = yield* path.toFileUrl(path.join(directory, 'entry.ts'))
      const entry: { readonly word: string } = yield* Effect.promise(() => import(url.href))

      assert.strictEqual(entry.word, 'deepest')
      assert.strictEqual(fetches?.refused, false, 'Vitest refused the question: see tooling/vitest/graph-fetch.ts')
      // The entry is the one exchange; the two modules below it were already here.
      assert.isAtLeast((fetches?.counts.answered ?? 0) - before, 2)
    }),
  )

  it('the worker finds each setup file by the address it resolves to, so it evaluates it again before the next test file', () => {
    const worker = globalThis.__vitest_worker__
    const { root = '', setupFiles = [] } = worker?.config ?? {}
    // Vite's address of a file inside the root is its path from there.
    const missing = setupFiles.filter(file => worker?.evaluatedModules.getModuleByUrl(file.replace(root, '')) === undefined)

    assert.isTrue(setupFiles.some(file => file.endsWith('/tooling/vitest/test-boot.ts')))
    assert.deepStrictEqual(missing, [])
  })
})
