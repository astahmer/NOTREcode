import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { testPlugins } from '../../vitest/database-template.ts'

/** Defined under `packages/` and brought by every boot: `packages/runtime/test/database-copies.test.ts` proves the runtime names them. */
const broughtByTheRuntime = ['runtime', 'ui-host']

/** Plugins of ours taken for a test's: a home that boots one applies its migrations itself, slower and never wrong. */
const migrateInEachHome = ['cli-contracts', 'conformance-exposure-base', 'plugin-host', 'serve-access-announcer', 'serve-drain-gate', 'shared-server']

/** Every plugin id written outside `plugins/`, where no folder name says it is ours. */
const idsOutsidePlugins = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL('../../..', import.meta.url))
  const files = yield* fs.glob('{apps,packages}/*/src/**/*.{ts,tsx}', { root })
  assert.isAbove(files.length, 500, 'the scan reached the sources')
  const ids = yield* Effect.forEach(
    files,
    file =>
      Effect.map(fs.readFileString(path.join(root, file)), source =>
        [...source.matchAll(/\bdefinePlugin\(\{(?:\s*id: '([^']+)')?/gu)].map(([, id]) => id ?? `${file}: write the id as the first field`),
      ),
    { concurrency: 16 },
  )

  return ids.flat()
})

describe('the plugins a migrated test database is shared for', () => {
  it.live('are the repository’s: a plugin of the test is left out', () =>
    Effect.gen(function* () {
      const ours = { plugins: [...broughtByTheRuntime, 'config', 'demo-tools'], distributed: broughtByTheRuntime }
      assert.deepStrictEqual(yield* testPlugins(ours), [])
      assert.deepStrictEqual(yield* testPlugins({ ...ours, plugins: ['probe', ...ours.plugins] }), ['probe'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('are known: a new plugin outside plugins/ is shared or named here', () =>
    Effect.gen(function* () {
      const ids = yield* idsOutsidePlugins
      const others = yield* testPlugins({ plugins: ids, distributed: broughtByTheRuntime })
      assert.deepStrictEqual(
        others.toSorted(),
        migrateInEachHome,
        'share a new plugin of ours in tooling/vitest/database-template.ts, or name it in migrateInEachHome',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
