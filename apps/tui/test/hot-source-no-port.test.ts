import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { hotSource } from '../src/hot/vite-source.ts'

/** The TCP servers this process listens on. The file has one test, so nothing else opens one meanwhile. */
const listening = Effect.sync(() => globalThis.process.getActiveResourcesInfo().filter(kind => kind === 'TCPServerWrap').length)

describe('notre tui --hot: the module source', () => {
  it.live(
    'opens no port: the screens load in this process, no browser connects to it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-tui-hot-port-' })
        yield* fs.writeFileString(path.join(root, 'channel.ts'), 'export const subscribe = () => () => {}\n')
        yield* fs.writeFileString(path.join(root, 'entry.ts'), 'export const candidate = () => ({})\n')
        const before = yield* listening

        yield* hotSource({ root, entry: 'entry.ts', cacheDir: yield* fs.makeTempDirectoryScoped() })
        assert.strictEqual(yield* listening, before)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Starts a Vite server and imports two files through its module runner.
    60_000,
  )
})
