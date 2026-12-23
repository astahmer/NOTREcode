import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { parseSync } from 'oxc-parser'
import { Tree } from '../../composition/tree.ts'
import { CacheKey } from '../cache-key.ts'

/**
 * Every workspace module `vitest.config.ts` and the unit project's global setup load. Vitest records them as the project's
 * inputs, and an edit to one runs the whole unit project, so a module joins this list only when it must: import the one
 * file you need, not a package's index. What a setup loads later with `import()` is not an input, so it is not followed.
 */
const expected = [
  'packages/host/src/contracts.ts',
  'packages/host/src/heavy-runs.ts',
  'packages/host/src/host.ts',
  'packages/host/src/node.ts',
  'packages/host/src/test-owner.ts',
  'packages/runtime-contracts/src/wall-clock.ts',
]

/** The folders a tsconfig can sit in, besides the root. */
const sourceRoots = ['apps', 'packages', 'plugins', 'tooling', 'deploy', 'poc', 'docs', 'verification']

const entries = ['vitest.config.ts', 'tooling/test-leaks/global.ts', 'apps/web/test/production-build-global.ts']

const Manifest = Schema.fromJsonString(Schema.Struct({ exports: Schema.Record(Schema.String, Schema.Unknown) }))

/** The specifiers one source loads, `import type` left out: Vitest never evaluates those. */
const loadedBy = (path: string, text: string): ReadonlyArray<string> => {
  const { module, errors } = parseSync(path, text)
  expect(errors, path).toStrictEqual([])
  const runs = (list: ReadonlyArray<{ readonly isType: boolean }>) => list.length === 0 || list.some(entry => !entry.isType)
  return [
    ...module.staticImports.filter(found => runs(found.entries)).map(found => found.moduleRequest.value),
    ...module.staticExports.flatMap(found => found.entries.flatMap(entry => (entry.moduleRequest === null || entry.isType ? [] : [entry.moduleRequest.value]))),
  ]
}

describe('the unit project config', () => {
  it.effect('names every tsconfig in the cache key, so a changed one never serves an old compiled module', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL('../../../', import.meta.url))
      const keep = (file: string) => /(?:^|\/)tsconfig[^/]*\.json$/u.test(file)
      const walked = yield* Effect.forEach(sourceRoots, directory => Tree.files({ root, directory, keep, unlisted: () => {} }), { concurrency: 4 })
      const atRoot = (yield* fs.readDirectory(root)).filter(keep)

      expect([...CacheKey.tsconfigs].toSorted()).toStrictEqual([...atRoot, ...walked.flat()].toSorted())
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('loads only the workspace modules named here', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL('../../../', import.meta.url))
      const resolve = Effect.fn('resolve')(function* (from: string, specifier: string) {
        if (specifier.startsWith('.')) return path.join(path.dirname(from), specifier)
        const [, name, entry] = /^@notrecode\/([^/]+)(?:\/(.+))?$/u.exec(specifier) ?? []
        if (name === undefined) return undefined
        const folder = (yield* fs.exists(path.join(root, 'packages', name))) ? `packages/${name}` : `plugins/${name}`
        const manifest = yield* fs.readFileString(path.join(root, folder, 'package.json')).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Manifest)))
        const target = manifest.exports[entry === undefined ? '.' : `./${entry}`]
        expect(target, `${specifier} in ${from}`).toBeTypeOf('string')

        return path.join(folder, String(target))
      })
      const seen = new Set<string>()
      const queue = [...entries]
      for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
        if (seen.has(file)) continue
        seen.add(file)
        if (!/\.tsx?$/u.test(file)) continue
        for (const specifier of loadedBy(file, yield* fs.readFileString(path.join(root, file)))) {
          const next = yield* resolve(file, specifier)
          if (next !== undefined) queue.push(next)
        }
      }

      expect([...seen].filter(file => /^(packages|plugins)\//u.test(file)).toSorted()).toStrictEqual(expected)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
