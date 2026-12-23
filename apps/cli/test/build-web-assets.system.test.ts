import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { build } from 'rolldown'
import { prepareWebAssets, webAssetsPlugin } from '../web-assets.ts'

const root = new URL('../../../', import.meta.url)

const run = (options: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(options.command, [...options.args], { cwd: options.cwd, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/** What the probe prints: the embedded map's paths, the coding of each file, and the `index.html` it decompressed itself. */
const ProbeResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('none') }),
  Schema.Struct({
    kind: Schema.Literal('some'),
    paths: Schema.Array(Schema.String),
    codings: Schema.Array(Schema.String),
    index: Schema.String,
  }),
])

/**
 * The probe runs in its own process, from a copy outside the repo, so nothing it sees lives in a checkout: `loadWebAssets`
 * must answer from the map the plugin inlined. The loader is built with the platform it reads with, and this bundle has
 * no real one to give it: a noop stand-in is enough, because the embedded map answers before any file is asked for.
 */
const probeSource = (module: string): string => `import { Effect, FileSystem, Path } from 'effect'
import { loadWebAssets } from ${JSON.stringify(module)}

const program = Effect.gen(function* () {
  // The loader reads with the platform it is built in; the map a binary carries answers before any file is asked for.
  const load = yield* loadWebAssets.pipe(Effect.provide(FileSystem.layerNoop({})), Effect.provide(Path.layer))
  const assets = yield* load
  if (assets._tag === 'None') return { kind: 'none' }
  const files = yield* Effect.forEach([...assets.value], ([path, file]) => Effect.map(file, asset => [path, asset]))
  const entries = files.toSorted(([left], [right]) => (left < right ? -1 : 1))
  const index = new Map(files).get('/index.html')
  const html =
    index === undefined
      ? ''
      : yield* Effect.promise(() => new Response(new Blob([index.bytes]).stream().pipeThrough(new DecompressionStream('brotli'))).text())
  return { kind: 'some', paths: entries.map(([path]) => path), codings: [...new Set(entries.map(([, asset]) => asset.coding))], index: html.slice(0, 64) }
})

Effect.runPromise(program).then(
  (result) => process.stdout.write(JSON.stringify(result)),
  (error) => {
    console.error(error)
    process.exitCode = 1
  },
)
`

/** Every emitted file of a bundle, joined: the map lives in whichever chunk the bundler gives it. */
const readTree = (directory: string): Effect.Effect<string, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const parts = yield* Effect.forEach(
      (yield* fs.readDirectory(directory)).sort(),
      name => {
        const file = path.join(directory, name)
        return Effect.flatMap(fs.stat(file), info => (info.type === 'Directory' ? readTree(file) : fs.readFileString(file)))
      },
      { concurrency: 'unbounded' },
    )

    return parts.join('\n')
  })

/** Every regular file under `directory` as the served path `/relative/path`: the set the map must hold. */
const servedPaths = (directory: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const walk = (relative: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> =>
      Effect.gen(function* () {
        const found = yield* Effect.forEach(
          (yield* fs.readDirectory(path.join(directory, relative))).sort(),
          entry => {
            const child = relative === '' ? entry : `${relative}/${entry}`
            return Effect.flatMap(fs.stat(path.join(directory, child)), info => (info.type === 'Directory' ? walk(child) : Effect.succeed([`/${child}`])))
          },
          { concurrency: 'unbounded' },
        )

        return found.flat().toSorted()
      })
    return yield* walk('')
  })

describe('apps/cli/build.ts: the binary carries the web UI', () => {
  it.live(
    'embeds the built UI, leaves it out with --no-web, and a bundle copied out of the repo resolves every asset',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(root)
          const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-build-web-assets-' })
          const buildScript = path.join(project, 'apps', 'cli', 'build.ts')

          const withWeb = yield* run({ command: 'node', args: [buildScript, '--no-binaries', '--out-dir', path.join(work, 'dist')], cwd: work })
          assert.strictEqual(withWeb.exitCode, 0, withWeb.stderr)
          const logged = /^web assets\t(\d+) files\t(\d+) KiB br$/mu.exec(withWeb.stdout)
          assert.isNotNull(logged, withWeb.stdout)
          assert.isAbove(Number(logged[1]), 50, 'the map holds every file of the UI, not one')

          const withoutWeb = yield* run({
            command: 'node',
            args: [buildScript, '--no-binaries', '--out-dir', path.join(work, 'dist-no-web'), '--no-web'],
            cwd: work,
          })
          assert.strictEqual(withoutWeb.exitCode, 0, withoutWeb.stderr)
          assert.notInclude(withoutWeb.stdout, 'web assets', '--no-web must not build or embed the UI')
          assert.match(withWeb.stdout, /^plugin ui\t\d+ files\t/mu, 'a build with the UI embeds the views its plugins ship')
          assert.notInclude(withoutWeb.stdout, 'plugin ui', '--no-web has no page, so it embeds no plugin view')

          const noWebBundle = yield* readTree(path.join(work, 'dist-no-web'))
          const uiPaths = yield* servedPaths(path.join(project, 'apps', 'web', 'dist'))
          assert.isAbove(uiPaths.length, 50, 'the UI build holds every file of the page')
          assert.deepStrictEqual(
            uiPaths.filter(asset => noWebBundle.includes(`"${asset}"`)),
            [],
            '--no-web must leave the placeholder map out of the bundle',
          )
          // `notrecode-served` is the served page's own marker, and it is in the graph only once the runtime imports
          // `@notrecode/web-app`. From then on this is the shipped artifact's own assertion: the map is in the bundle, which
          // is what lets a binary answer `GET /` with no checkout beside it.
          const withWebBundle = yield* readTree(path.join(work, 'dist'))
          if (withWebBundle.includes('notrecode-served')) assert.include(withWebBundle, '"/index.html"')

          // The dist is built once here and read once, so the probe embeds exactly what the last build wrote.
          const prepared = yield* prepareWebAssets({ root: project })
          assert.isAbove(prepared.files, 50)
          assert.isAbove(prepared.compressedBytes, 0)
          const dist = path.join(project, 'apps', 'web', 'dist')
          const expected = yield* servedPaths(dist)
          assert.include(expected, '/index.html')

          const built = path.join(work, 'built')
          yield* fs.makeDirectory(built, { recursive: true })
          // The probe entry sits outside the repo; a `node_modules` link one level up lets its bare `effect` import resolve
          // while the bundle itself still ships no repository path.
          yield* fs.symlink(path.join(project, 'node_modules'), path.join(work, 'node_modules'))
          const entry = path.join(built, 'probe.mjs')
          yield* fs.writeFileString(entry, probeSource(path.join(project, 'plugins', 'web-app', 'src', 'assets-source.ts')))
          yield* Effect.promise(() =>
            build({
              input: entry,
              platform: 'node',
              logLevel: 'warn',
              plugins: [webAssetsPlugin(prepared)],
              output: { dir: built, entryFileNames: 'probe.mjs', format: 'esm' },
            }),
          )
          // A copy, not the bundle the plugin wrote into: a moved artifact must behave the same.
          const away = path.join(work, 'away')
          yield* fs.copy(built, away)
          const probeFile = path.join(away, 'probe.mjs')
          const fallback = yield* path.fromFileUrl(new URL('../../../apps/web/dist', yield* path.toFileUrl(probeFile)))
          assert.notStrictEqual(fallback, dist, 'the copied bundle sits where the disk fallback would reach the repo')
          assert.isFalse(yield* fs.exists(fallback), `the probe bundle can read ${fallback}; the test would prove nothing`)

          const loader = yield* fs.stat(probeFile)
          assert.isBelow(Number(loader.size), prepared.compressedBytes, 'the UI sits in the chunk that starts the server, so every start loads it')

          const probe = yield* run({ command: 'node', args: [probeFile], cwd: away })
          assert.strictEqual(probe.exitCode, 0, probe.stderr)
          const result = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ProbeResult))(probe.stdout)
          if (result.kind === 'none') return assert.fail('loadWebAssets found no map in a bundle that inlined one')
          assert.deepStrictEqual(result.paths, expected, 'the embedded map does not hold every file of the UI')
          assert.match(result.index, /^<!doctype html>/u, 'the embedded /index.html is not the built page')
          assert.deepStrictEqual(result.codings, ['br'], 'a binary carries every file in brotli')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // Two Vite builds, two rolldown builds, a probe bundle and its node run: all real processes.
    240_000,
  )
})
