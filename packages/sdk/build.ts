// Builds `@notrecode/sdk/bundled` (`dist/index.mjs`): the Promise API (`src/bundled.ts`) as one self-contained Node
// bundle with code-split chunks, Effect included. Tree-shaking Effect is where the startup goes: a script's first
// `connectLocal()` call retires ~1.9 G instructions from this bundle against ~8.8 G from the sources, and ~6.5 G when
// only the workspace is bundled and `effect` stays an import (plans/20-build.md). `--out-dir <dir>` builds elsewhere.
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Stdio } from 'effect'
import { build } from 'rolldown'
import { bundleExternals } from '../../tooling/build-externals.ts'
import { emitBundledTypes } from './build-types.ts'

const buildSdk = Effect.fn('sdk build')(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const argv = yield* (yield* Stdio.Stdio).args
  const root = path.dirname(yield* path.fromFileUrl(new URL(import.meta.url)))
  const outDirFlag = argv.indexOf('--out-dir')
  const dist = outDirFlag === -1 ? path.join(root, 'dist') : path.resolve(argv[outDirFlag + 1] ?? 'dist')

  yield* fs.remove(dist, { recursive: true, force: true })
  yield* fs.makeDirectory(dist, { recursive: true })
  yield* Effect.promise(() =>
    build({
      input: { index: path.join(root, 'src/bundled.ts') },
      platform: 'node',
      external: [...bundleExternals],
      logLevel: 'warn',
      output: { dir: dist, entryFileNames: '[name].mjs', format: 'esm', minify: true, chunkFileNames: 'chunks/[name]-[hash].mjs' },
    }),
  )
  yield* emitBundledTypes({ dist })
  const entry = yield* fs.stat(path.join(dist, 'index.mjs'))
  yield* Console.log(`dist/index.mjs\t${(Number(entry.size) / 1024).toFixed(0)} KiB`)
})

buildSdk().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
