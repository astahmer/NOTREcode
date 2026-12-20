import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { build } from 'rolldown'
import { keepSideEffects } from '../src/bundle.ts'
import { bundleWorker } from '../src/build-worker.ts'

/**
 * Rolldown asks `keepSideEffects` about every module it meets in a Worker bundle. The answer is ownership: notrecode's own
 * packages have no top-level side effects, so marking them side-effect-free lets rolldown drop the exports nothing calls
 * — which is what keeps `@notrecode/transport`'s `node:http` barrel out of workerd. Everything else must keep its declared
 * side effects, because dropping a third-party module's top-level code silently changes what the bundle does.
 *
 * Ownership is this checkout's `packages/` and `plugins/`, plus an installed `@notrecode/*` package. A directory that
 * merely *names* `packages` or `plugins` — a vendored tree, or a dependency that ships its own `packages/` — is not
 * notrecode's.
 */

/** A global the fixture modules append to, so their emitted code needs no import. */
declare global {
  var notrecodeBundleKept: Array<string> | undefined
}

/** Third-party ids that carry the directory name: a vendored tree, a dependency shipping its own `packages/`, Windows. */
const thirdParty = [
  '/scratch/vendor/packages/other/init.ts',
  '/scratch/vendor/plugins/other/init.ts',
  'C:\\scratch\\vendor\\packages\\other\\init.ts',
  '/scratch/app/node_modules/some-dependency/packages/inner/init.js',
]

describe('Worker bundle: which modules keep their side effects', () => {
  it.effect('keeps the side effects of a third-party module whose path contains packages/ or plugins/', () =>
    Effect.sync(() => {
      for (const id of thirdParty) assert.isTrue(keepSideEffects(id), `${id} is not notrecode's, so its top-level code stays`)
    }),
  )

  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect('retains the top-level code of a vendored packages/ module in the emitted bundle', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-bundle-side-effects-' })
        const write = Effect.fnUntraced(function* (relative: string, source: string) {
          const file = path.join(directory, relative)
          yield* fs.makeDirectory(path.dirname(file), { recursive: true })
          yield* fs.writeFileString(file, source)

          return file
        })

        // Each fixture records itself at import time. The list is a global rather than an export, so nothing in the graph
        // uses the module and only its declared side effects can keep it: absent from the list means rolldown dropped it.
        const vendored = yield* write('vendor/packages/other/init.ts', "globalThis.notrecodeBundleKept.push('vendor/packages/other')\n")
        const nested = yield* write(
          'node_modules/some-dependency/packages/inner/init.ts',
          "globalThis.notrecodeBundleKept.push('node_modules/some-dependency/packages/inner')\n",
        )
        const entry = yield* write('entry.ts', `import ${JSON.stringify(vendored)}\nimport ${JSON.stringify(nested)}\n`)
        const file = path.join(directory, 'entry.mjs')

        const output = yield* Effect.promise(() =>
          build({
            input: entry,
            platform: 'neutral',
            treeshake: { moduleSideEffects: keepSideEffects },
            output: { file, format: 'esm', codeSplitting: false, minify: false },
            logLevel: 'silent',
          }),
        )
        assert.isDefined(output, 'rolldown reported a build')

        globalThis.notrecodeBundleKept = []
        yield* Effect.promise(() => import(file))
        assert.deepStrictEqual(
          globalThis.notrecodeBundleKept,
          ['vendor/packages/other', 'node_modules/some-dependency/packages/inner'],
          'both third-party modules ran their top-level code in the emitted bundle',
        )
      }),
    )

    it.effect('classifies this checkout and installed @notrecode packages as notrecode-owned', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '..', '..')
        for (const relative of ['packages/kernel/src/kernel.ts', 'plugins/threads/src/plugin.ts']) {
          const file = path.join(root, relative)
          assert.isTrue(yield* fs.exists(file), `${relative} is a real module of this checkout`)
          assert.isFalse(keepSideEffects(file), `${relative} is notrecode's own, so its unused exports may be dropped`)
        }
        for (const id of [
          path.join(root, 'node_modules', '@notrecode', 'transport', 'dist', 'index.js'),
          '/store/.pnpm/@notrecode+kernel@1.0.0/node_modules/@notrecode/kernel/dist/index.js',
        ]) {
          assert.isFalse(keepSideEffects(id), `${id} is an installed notrecode package`)
        }
      }),
    )

    it.effect(
      'builds the shipped Worker with no node: import and every workspace module owned',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const deploy = path.resolve(import.meta.dirname, '..')
          const root = path.resolve(import.meta.dirname, '..', '..')
          // A scratch output file: `dist/worker.js` belongs to the local workerd test, which may be building it at the same
          // time in the other project.
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-worker-graph-' })
          const bundle = yield* bundleWorker({ entry: path.join(deploy, 'src', 'worker.ts'), file: path.join(directory, 'worker.js'), minify: true })
          assert.deepStrictEqual(bundle.imports, [], 'the shipped Worker bundle imports nothing external, node: included')
          const owned = bundle.moduleIds.filter(
            id => id.startsWith(`${root}${path.sep}packages${path.sep}`) || id.startsWith(`${root}${path.sep}plugins${path.sep}`),
          )
          assert.isNotEmpty(owned, 'the shipped graph carries this checkout’s own modules')
          for (const id of owned) assert.isFalse(keepSideEffects(id), `${id} is notrecode's own, so its unused exports may be dropped`)
        }),
      // A full rolldown build of the Worker graph, on a loaded machine, is the slowest part of this file.
      30_000,
    )

    it.effect(
      'leaves the native image library out of a Worker that carries the artifacts plugin',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-worker-sharp-' })
          const entry = path.resolve(import.meta.dirname, 'fixtures', 'upload-catalog', 'worker.ts')
          const bundle = yield* bundleWorker({ entry, file: path.join(directory, 'worker.js'), minify: true })
          assert.deepStrictEqual(bundle.imports, [], 'the artifacts Worker imports nothing external, node: included')
          assert.notInclude(bundle.moduleIds.join('\n'), '/node_modules/sharp/', 'sharp is not inlined into the Worker')
        }),
      30_000,
    )
  })
})
