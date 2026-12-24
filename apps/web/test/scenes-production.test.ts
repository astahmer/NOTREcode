import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option } from 'effect'
import { measureBuild } from '../src/bundle-size.ts'
import { buildTimeout, productionBuild } from './production-build.ts'
import { buildSandbox, sandboxIndex } from '../sandbox/serve.ts'

/**
 * The scene tooling and its viewer are development-only (`packages/ui-scenes`, `apps/web/sandbox`, plans/sandbox.md §4.9):
 * a plugin's `ui/scenes.ts`, the fake kernel and the viewer that lists them answer tests, a person looking at a scene and
 * the screenshot runner — never a person using the app. This is the explicit check the plan asks for, next to the bundle
 * budget: no production chunk — lazy ones included, since an island's `load` is a dynamic import a chunk holds all the
 * same — renders a module of the tooling, a declaration, or the viewer.
 *
 * The check reads the modules Vite rendered, not a string search of the output: a name in a comment or a source map is
 * not a module in the bundle. The production build never reads `apps/web/sandbox`; the viewer builds its own graph from
 * its own entry, and this test proves the two stay apart in both directions.
 */

/** A module id of the scene tooling, a plugin's declaration, or the viewer. */
const sceneModule = /\/packages\/ui-scenes\/|\/plugins\/[^/]+\/ui\/scenes\.ts$|\/apps\/web\/sandbox\//u

/** When the folder a viewer build would write last changed; none where no build ever wrote it. An earlier build's folder may still lie there. */
const viewerFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const folder = yield* Effect.option(fs.stat(new URL('../sandbox/dist', import.meta.url).pathname))

  return Option.getOrNull(Option.flatMap(folder, info => info.mtime))
})

const modulesByChunk = (measured: Effect.Success<ReturnType<typeof measureBuild>>) =>
  measured.chunks.flatMap(chunk => chunk.modules.map(module => `${chunk.fileName} <- ${module.id}`))

describe('the production bundle holds no scene tooling', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'no chunk, initial or lazy, renders packages/ui-scenes, a plugin scene declaration or the viewer',
      () =>
        Effect.gen(function* () {
          const measured = yield* productionBuild.pipe(Effect.flatMap(measureBuild))
          assert.isAbove(measured.chunks.length, 0, 'the build produced chunks to scan')
          assert.deepStrictEqual(
            modulesByChunk(measured).filter(line => sceneModule.test(line)),
            [],
            'the scene tooling or the viewer reached the production bundle: import them from tests only',
          )
        }),
      buildTimeout,
    )

    it.effect(
      'the production page serves no viewer route or asset, and the viewer ships neither the app entry nor its shell',
      () =>
        Effect.gen(function* () {
          const written = yield* viewerFolder
          const sandbox = yield* buildSandbox(yield* sandboxIndex())
          assert.deepStrictEqual(yield* viewerFolder, written, 'the viewer build wrote apps/web/sandbox/dist: keep `write: false` in its Vite config')
          const names = sandbox.map(file => file.fileName)
          // The viewer is its own page: one index, its chunks and one stylesheet, outside apps/web/dist.
          assert.include(names, 'index.html')
          assert.deepStrictEqual(
            names.filter(name => /(?:^|\/)(?:manifest\.webmanifest|sw\.js|icons\/)/u.test(name)),
            [],
            'the viewer kept the app shell assets: it is one page, not the installed app',
          )
          const code = sandbox.filter(file => file.fileName.endsWith('.js')).map(file => file.text)
          assert.isAbove(code.length, 0, 'the viewer built JavaScript to read')
          // Nothing of the app shell arrives with a scene: the viewer lists scenes, and a scene loads its island alone.
          assert.deepStrictEqual(
            ['/web/entry.ts', '/web/views/thread-view.ts', '/web/layout.ts', '/src/dev.ts'].filter(marker => code.some(text => text.includes(marker))),
            [],
            'the viewer must not inherit the app entry: it draws a scene, not the shell',
          )
          // And the declarations travel as data: the page holds the index, never the tooling that produced it.
          assert.deepStrictEqual(
            code.filter(text => text.includes('/packages/ui-scenes/')),
            [],
            'the viewer imported the scene tooling: it is handed the index as data',
          )
        }),
      120_000,
    )
  })
})
