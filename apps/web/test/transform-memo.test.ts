import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path } from 'effect'
import { build, type Plugin } from 'vite'
import { TransformMemo } from '../src/transform-memo.ts'

/**
 * The `--hot` watch build re-ran every plugin transform on every save: yumcss alone took ~8 s of a ~9 s rebuild for one
 * edited file. The memo keeps a transform's answer while the module's code is the same, and drops it for the edited file
 * and its importers two levels up, since yumcss folds a constant imported through one barrel into the importer's output.
 */
const files = {
  'index.html': '<!doctype html><script type="module" src="./main.ts"></script>',
  'main.ts': "import { label } from './app.ts'\nimport { other } from './other.ts'\nconsole.log(label, other)\n",
  'app.ts': "import { tone } from './barrel.ts'\nexport const label = ['app', tone]\n",
  'barrel.ts': "export { tone } from './constants.ts'\n",
  'constants.ts': "export const tone = 'blue'\n",
  'other.ts': "export const other = 'one'\n",
} satisfies Record<string, string>

/** Like yumcss: app.ts's output carries the constant it reads from disk through the barrel. */
const foldingPlugin = (input: { readonly root: string; readonly transformed: Array<string>; readonly constants: () => Promise<string> }): Plugin => ({
  name: 'folding',
  enforce: 'pre',
  transform: async (code, id) => {
    if (!id.startsWith(input.root) || !id.endsWith('.ts')) return null
    input.transformed.push(id.slice(input.root.length + 1))
    if (!id.endsWith('app.ts')) return null
    const tone = /'(\w+)'/u.exec(await input.constants())?.[1] ?? ''
    return { code: code.replace("'app'", `'app ${tone}'`), map: null }
  },
})

const watchFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-transform-memo-' }))
  yield* Effect.forEach(Object.entries(files), ([file, text]) => fs.writeFileString(path.join(root, file), text))
  const transformed: Array<string> = []
  let running = false
  let ends = 0
  const watcher = yield* Effect.acquireRelease(
    Effect.promise(() =>
      build({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [
          TransformMemo.wrap(foldingPlugin({ root, transformed, constants: () => Effect.runPromise(fs.readFileString(path.join(root, 'constants.ts'))) })),
        ],
        build: { outDir: path.join(root, 'dist'), minify: false, write: true, watch: {} },
      }),
    ),
    instance => Effect.promise(() => ('close' in instance ? instance.close() : Promise.resolve())),
  )
  if (!('on' in watcher)) return yield* Effect.die('vite build returned no watcher')
  watcher.on('event', event => {
    if (event.code === 'BUNDLE_END' || event.code === 'ERROR') void event.result?.close()
    if (event.code === 'START') running = true
    if (event.code === 'END') {
      running = false
      ends += 1
    }
  })
  // A save can reach the watcher as two events, the second one build later: a build is over once the watcher stays idle.
  const settled = (after: number) =>
    Effect.gen(function* () {
      let seen = -1
      while (running || ends <= after || ends !== seen) {
        seen = ends
        // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- a watcher going idle has no event: only a quiet span shows it
        yield* Effect.sleep('400 millis')
      }
    })
  yield* settled(0)
  const bundled = () =>
    Effect.flatMap(fs.readDirectory(path.join(root, 'dist', 'assets')), names =>
      Effect.forEach(
        names.filter(name => name.endsWith('.js')),
        name => fs.readFileString(path.join(root, 'dist', 'assets', name)),
      ),
    ).pipe(Effect.map(texts => texts.join('\n')))
  /** Saves one file and waits for its rebuilds; answers the modules they transformed. */
  const save = (file: string, text: string) =>
    Effect.gen(function* () {
      transformed.length = 0
      const rebuilt = settled(ends)
      yield* fs.writeFileString(path.join(root, file), text)
      yield* rebuilt

      return [...new Set(transformed)].toSorted()
    })

  return { save, bundled }
})

describe('TransformMemo', () => {
  it.live(
    'transforms again only the saved file, or its importers two levels up when it carries a constant',
    () =>
      Effect.gen(function* () {
        const fixture = yield* watchFixture
        // main.ts imports other.ts, so it goes again too; app.ts and its imports do not.
        assert.deepStrictEqual(yield* fixture.save('other.ts', "export const other = 'two'\n"), ['main.ts', 'other.ts'])
        assert.deepStrictEqual(yield* fixture.save('constants.ts', "export const tone = 'red'\n"), ['app.ts', 'barrel.ts', 'constants.ts'])
        assert.include(yield* fixture.bundled(), 'app red')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
