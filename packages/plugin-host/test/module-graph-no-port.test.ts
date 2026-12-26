import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { makeModuleGraph } from '../src/index.ts'

/** The TCP servers this process listens on. The file has one test, so nothing else opens one meanwhile. */
const listening = Effect.sync(() => globalThis.process.getActiveResourcesInfo().filter(kind => kind === 'TCPServerWrap').length)

describe('a module graph', () => {
  it.live('opens no port: Vite only reads and compiles here, no browser connects to it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const entry = path.join(root, 'entry.ts')
      yield* fs.writeFileString(entry, 'export const answer = 1\n')
      const before = yield* listening

      const graph = yield* makeModuleGraph({ root, cacheDir: yield* fs.makeTempDirectoryScoped() })
      yield* graph.import(entry)
      assert.strictEqual(yield* listening, before)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
