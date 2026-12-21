import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { build } from 'vite'
import { describeBuildError } from '../src/build.ts'

/**
 * Breaker W-B3 (plans/work/true-hmr.md, round 5): deleting a view leaves its row in the generated
 * `plugin-islands.gen.ts` table, so the next build fails. Rolldown names the generated table as the importer, never the
 * missing source file the package's export maps the specifier to.
 */
const scratchTree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-build-error-' }))
  yield* fs.makeDirectory(path.join(root, 'plugins', 'agents'), { recursive: true })
  yield* fs.makeDirectory(path.join(root, 'apps', 'web', 'src', 'web'), { recursive: true })
  yield* fs.writeFileString(
    path.join(root, 'plugins', 'agents', 'package.json'),
    JSON.stringify({ name: '@notrecode/agents', exports: { './ui/agents': './src/ui/agents.ts' } }),
  )
  yield* fs.writeFileString(
    path.join(root, 'apps', 'web', 'src', 'web', 'plugin-islands.gen.ts'),
    "export const pluginIslands = {\n  '@notrecode/agents/ui/agents': () => import('@notrecode/agents/ui/agents'),\n}\n",
  )

  return root
})

describe('the web build error hint', () => {
  it.live(
    'names the deleted view source file when plugin-islands.gen.ts cannot resolve its import',
    () =>
      Effect.gen(function* () {
        const root = yield* scratchTree
        const error = yield* Effect.tryPromise({
          try: () =>
            build({
              root,
              configFile: false,
              logLevel: 'silent',
              build: { write: false, lib: { entry: 'apps/web/src/web/plugin-islands.gen.ts', formats: ['es'] } },
            }),
          catch: cause => cause,
        }).pipe(Effect.flip)
        const hint = yield* describeBuildError(error instanceof Error ? error : new Error(String(error)))
        assert.include(hint, 'plugins/agents/src/ui/agents.ts', 'the hint names the deleted source file, not only the generated table')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
