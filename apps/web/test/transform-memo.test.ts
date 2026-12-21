import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path } from 'effect'
import { build, type Plugin } from 'vite'
import { yumcssExtractVite } from 'yumcss/vite'
import { css } from '@notrecode/design/css'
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

const watchBuild = (input: {
  readonly files: Record<string, string>
  readonly plugins: (state: { readonly root: string; readonly transformed: Array<string>; readonly fs: FileSystem.FileSystem }) => ReadonlyArray<Plugin>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-transform-memo-' }))
    yield* Effect.forEach(Object.entries(input.files), ([file, text]) => fs.writeFileString(path.join(root, file), text))
    const transformed: Array<string> = []
    let running = false
    let ends = 0
    const watcher = yield* Effect.acquireRelease(
      Effect.promise(() =>
        build({
          root,
          configFile: false,
          logLevel: 'silent',
          plugins: [...input.plugins({ root, transformed, fs })],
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
    /** Files with one extension under `dist`, joined. */
    const outputs = (extension: string) =>
      Effect.flatMap(fs.readDirectory(path.join(root, 'dist', 'assets')), names =>
        Effect.forEach(
          names.filter(name => name.endsWith(extension)),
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

    return { save, bundled: () => outputs('.js'), css: () => outputs('.css') }
  })

const watchFixture = watchBuild({
  files,
  plugins: ({ root, transformed, fs }) => [
    TransformMemo.wrap(foldingPlugin({ root, transformed, constants: () => Effect.runPromise(fs.readFileString(`${root}/constants.ts`)) })),
  ],
})

/** A style constant re-exported through a barrel: the class lives in constants.ts, view.ts reads it through barrel.ts. */
const barrelFiles = {
  'index.html': '<!doctype html><script type="module" src="./main.ts"></script>',
  'main.ts': "import { row, width } from './view.ts'\nconsole.log(row, width)\n",
  'css.ts': "export const css = { class: (..._styles: Array<unknown>) => '' }\n",
  'view.ts': "import { css } from './css.ts'\nimport { tone } from './barrel.ts'\nexport const row = css.class(tone)\nexport const width = tone.minWidth\n",
  'barrel.ts': "export { tone } from './constants.ts'\n",
  'constants.ts': "export const tone = { minWidth: '155px' }\n",
} satisfies Record<string, string>

const barrelFixture = watchBuild({
  files: barrelFiles,
  plugins: ({ root }) => [TransformMemo.wrap(yumcssExtractVite(css, { root, include: [/\.ts$/u] }))],
})

/** The class an atomic rule for one declaration uses, unescaping CSS hex escapes. */
const classFor = (sheet: string, declaration: string) => {
  const at = sheet.indexOf(`{${declaration}}`)
  assert.isAtLeast(at, 0)
  const selector = sheet.slice(Math.max(sheet.lastIndexOf('}', at), sheet.lastIndexOf('\n', at)) + 1, at)
  return selector.replace(/^\./u, '').replace(/\\([0-9a-f]+) /gu, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
}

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

  it.live(
    're-extracts a style constant re-exported through a barrel when its source changes',
    () =>
      Effect.gen(function* () {
        const fixture = yield* barrelFixture
        const coldCss = yield* fixture.css()
        assert.include(coldCss, 'min-width:155px')
        const before = classFor(coldCss, 'min-width:155px')
        assert.include(yield* fixture.bundled(), before)
        yield* fixture.save('constants.ts', "export const tone = { minWidth: '157px' }\n")
        const savedCss = yield* fixture.css()
        assert.include(savedCss, 'min-width:157px')
        assert.notInclude(savedCss, 'min-width:155px')
        const after = classFor(savedCss, 'min-width:157px')
        const savedBundle = yield* fixture.bundled()
        assert.include(savedBundle, after)
        assert.notInclude(savedBundle, before)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
