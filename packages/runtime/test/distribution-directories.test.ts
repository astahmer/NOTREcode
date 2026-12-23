import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { distributionDirectories } from '../src/distribution-directories.ts'
import { buildPluginIndex } from '../src/plugin-index.ts'

/** The plugin packages a runtime in `runtime` finds, when `packages` lie under one scratch root: id → folder. */
const found = (runtime: string, packages: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped()
    yield* fs.makeDirectory(path.join(root, runtime), { recursive: true })
    for (const [directory, id] of Object.entries(packages)) {
      yield* fs.makeDirectory(path.join(root, directory), { recursive: true })
      yield* fs.writeFileString(path.join(root, directory, 'package.json'), JSON.stringify({ name: `@notrecode/${id}`, notrecode: { id } }))
    }
    const ids = [...new Set(Object.values(packages))]
    const index = yield* buildPluginIndex({
      profile: { name: 'distribution', layers: [Object.fromEntries(ids.map(id => [id, {}]))] },
      sources: (yield* distributionDirectories(path.join(root, runtime))).map(directory => ({
        kind: 'distribution' as const,
        directory,
        packages: ids.map(id => `@notrecode/${id}`),
      })),
    })

    return Object.fromEntries(index.plugins.map(row => [row.id, path.relative(root, row.directory)]))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('where the distribution finds its plugin packages', () => {
  it.effect('reads only the plugins folder of the checkout the runtime runs from', () =>
    Effect.gen(function* () {
      const plugins = yield* found('packages/runtime/src', { 'plugins/goals': 'goals', 'node_modules/@notrecode/runs': 'runs' })

      assert.deepStrictEqual(plugins, { goals: 'plugins/goals' })
    }),
  )

  it.effect('finds the packages installed beside it, in a flat and in a pnpm folder', () =>
    Effect.gen(function* () {
      const flat = yield* found('app/node_modules/@notrecode/runtime/src', { 'app/node_modules/@notrecode/runs': 'runs' })
      const pnpm = yield* found('app/node_modules/.pnpm/@notrecode+runtime@1/node_modules/@notrecode/runtime/src', {
        'app/node_modules/@notrecode/goals': 'goals',
        'app/node_modules/.pnpm/node_modules/@notrecode/runs': 'runs',
      })

      assert.deepStrictEqual(flat, { runs: 'app/node_modules/@notrecode/runs' })
      assert.deepStrictEqual(pnpm, { goals: 'app/node_modules/@notrecode/goals', runs: 'app/node_modules/.pnpm/node_modules/@notrecode/runs' })
    }),
  )

  it.effect('prefers the sources of the repository it is installed in over an installed copy', () =>
    Effect.gen(function* () {
      const many = yield* found('repo/node_modules/@notrecode/runtime/src', { 'repo/plugins/goals': 'goals', 'repo/node_modules/@notrecode/goals': 'goals' })
      const one = yield* found('goals/node_modules/@notrecode/runtime/src', { goals: 'goals', 'goals/node_modules/@notrecode/runs': 'runs' })

      assert.deepStrictEqual(many, { goals: 'repo/plugins/goals' })
      assert.deepStrictEqual(one, { goals: 'goals', runs: 'goals/node_modules/@notrecode/runs' })
    }),
  )
})
