import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { missingLinks, requireInstalled } from '../missing-links.ts'

const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  yield* fs.writeFileString(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'plugins/*'\n")
  yield* fs.makeDirectory(path.join(root, 'plugins/disk/node_modules/effect'), { recursive: true })
  yield* fs.makeDirectory(path.join(root, 'plugins/store'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'plugins/store/package.json'), JSON.stringify({ name: '@x/store' }))
  const writeDisk = (dependencies: Record<string, string>) =>
    fs.writeFileString(path.join(root, 'plugins/disk/package.json'), JSON.stringify({ name: '@x/disk', dependencies, peerDependencies: { react: '*' } }))

  return { root, writeDisk }
})

describe('install check', () => {
  it.effect('names a workspace dependency the install never linked, and passes once every listed one is linked', () =>
    Effect.gen(function* () {
      const scratch = yield* workspace
      yield* scratch.writeDisk({ effect: '4.1.5' })
      assert.deepStrictEqual(yield* missingLinks(scratch.root), [])
      yield* requireInstalled(scratch.root)

      yield* scratch.writeDisk({ effect: '4.1.5', '@x/store': 'workspace:*' })
      assert.deepStrictEqual(yield* missingLinks(scratch.root), ['plugins/disk → @x/store'])
      const error = yield* Effect.flip(requireInstalled(scratch.root))
      assert.strictEqual(error._tag, 'StaleInstall')
      assert.include(error.hint, 'pnpm install')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
