import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path } from 'effect'
import { type WorkspacePackage, WorkspaceGraph } from '../cycles.ts'

const peerUsers = ['@effect/ui-kit', '@effect/ui-devtools']

const declared = (manifest: WorkspacePackage) => WorkspaceGraph.dependencyFields.flatMap(field => Object.keys(manifest[field] ?? {}))

/**
 * `@effect/ui` is published only on pkg.pr.new, so pnpm cannot resolve ui-kit's or ui-devtools' `^0.0.0` peer from npm:
 * a package that uses either without declaring `@effect/ui` itself makes every `pnpm install --lockfile-only` that
 * re-resolves it fail with a 404 (2026-12-19: `plugins/branch-map/test`).
 */
describe('@effect/ui declared next to its peer users', () => {
  it.effect('every workspace package that depends on ui-kit or ui-devtools declares @effect/ui', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
      const manifests = yield* WorkspaceGraph.load(root)
      const missing = manifests
        .filter(manifest => {
          const names = declared(manifest)
          return names.some(name => peerUsers.includes(name)) && !names.includes('@effect/ui')
        })
        .map(manifest => path.relative(root, manifest.directory))
      assert.deepStrictEqual(missing, [], `add "@effect/ui": "catalog:" next to @effect/ui-kit in these package.json files`)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
