import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path } from 'effect'
import type { Plugin } from 'vitest/config'

/** Every tsconfig in the repository (`test/config-inputs.test.ts` refuses a missing one). */
const tsconfigs = ['tsconfig.json', 'tsconfig.base.json', 'tooling/audit/tsconfig.json']

const contents = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL('../../', import.meta.url))

  return (yield* Effect.forEach(tsconfigs, file => fs.readFileString(path.join(root, file)))).join('\n')
})

/**
 * Puts the content of the tsconfigs into the key of Vitest's module cache. They change the compiled code, but Vitest leaves
 * them out of the key, so an edited one kept serving the old modules (vitest-dev/vitest#11575: delete this file once it is
 * fixed there). Every module gets all of them, read once per run. They are not imports of `vitest.config.ts`, although that
 * also reaches the key: test selection and the result cache would then count each `include` edit as a change to every test.
 *
 * Old modules this does not catch, which main's full run does because it keeps the cache off:
 * - a package whose `exports` point to another file while the old file stays;
 * - a file edited by hand under `node_modules` with the lockfile unchanged;
 * - a tsconfig edited during a watch session (restart it);
 * - what a Vite plugin reads from a file or the environment (no plugin of ours compiles code today).
 */
const plugin = (): Plugin => {
  const read = Effect.runPromise(contents.pipe(Effect.provide(NodeServices.layer)))

  return {
    name: 'notrecode:tsconfig-cache-key',
    async configureVitest({ defineCacheKeyGenerator }) {
      const key = await read
      defineCacheKeyGenerator(() => key)
    },
  }
}

export const CacheKey = { tsconfigs, plugin }
