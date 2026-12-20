import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { BuildInputs } from '../src/build-inputs.ts'

const files = {
  'package.json': '{}',
  'pnpm-lock.yaml': 'lockfileVersion: 9',
  'apps/web/index.html': '<!doctype html>',
  'apps/web/src/main.ts': 'export {}',
  'packages/runtime/src/value.ts': 'export const value = 1',
  'plugins/threads/src/ui/view.ts': 'export {}',
  'plugins/threads/src/server.ts': 'export {}',
  'docs/readme.md': '# docs',
} satisfies Record<string, string>

const scratchTree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-build-inputs-' })
  yield* Effect.forEach(Object.entries(files), ([file, text]) =>
    fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }).pipe(Effect.andThen(fs.writeFileString(path.join(root, file), text))),
  )
  const outDir = path.join(root, 'apps', 'web', 'dist')
  yield* fs.makeDirectory(outDir, { recursive: true })
  yield* BuildInputs.record({ root, outDir, moduleIds: [`${root}/apps/web/src/main.ts`, `${root}/packages/runtime/src/value.ts?worker`, '\0virtual:x'] })
  const write = (file: string, text: string) =>
    fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }).pipe(Effect.andThen(fs.writeFileString(path.join(root, file), text)))

  return { root, outDir, write, current: BuildInputs.current({ root, outDir }) }
})

describe('the web build input record', () => {
  it.live('keeps the build while nothing it read changed, and only then', () =>
    Effect.gen(function* () {
      const tree = yield* scratchTree
      assert.isTrue(yield* tree.current, 'a fresh record matches the tree it was taken from')
      yield* tree.write('docs/readme.md', '# changed')
      yield* tree.write('plugins/threads/src/server.ts', 'export const server = 1')
      yield* tree.write('apps/web/node_modules/dep/index.js', 'export {}')
      assert.isTrue(yield* tree.current, 'server code, docs and dependencies under node_modules are not web inputs')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('rebuilds when a bundled module, a scanned file, a new scanned file or the lockfile changed', () =>
    Effect.gen(function* () {
      const edits: ReadonlyArray<readonly [string, string]> = [
        ['packages/runtime/src/value.ts', 'export const value = 2'],
        ['plugins/threads/src/ui/view.ts', 'export const css = 1'],
        ['plugins/threads/src/ui/new-view.ts', 'export {}'],
        ['pnpm-lock.yaml', 'lockfileVersion: 10'],
        ['apps/web/vite.config.ts', 'export {}'],
      ]
      for (const [file, text] of edits) {
        const tree = yield* scratchTree
        yield* tree.write(file, text)
        assert.isFalse(yield* tree.current, `${file} changed`)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('has no answer but rebuild without a record', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const tree = yield* scratchTree
      yield* fs.remove(`${tree.outDir}/.inputs.json`)
      assert.isFalse(yield* tree.current)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
