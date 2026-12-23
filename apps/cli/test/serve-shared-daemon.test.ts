import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { served } from '../src/served.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

/** A shared-server slot as `notre server` writes it: `servers/<build>-<env>/server.json`, with a pid and an address. */
const slot = (options: { readonly home: string; readonly name: string; readonly pid: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(options.home, 'servers', options.name)
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(
      path.join(directory, 'server.json'),
      JSON.stringify({
        schema: 2,
        pid: options.pid,
        url: 'http://127.0.0.1:7399/',
        build: 'b1',
        builtAt: null,
        envKey: 'e1',
        startedAt: 1,
      }),
    )
  })

describe('the shared server another command started', () => {
  it.live(
    'is named by `notre serve`, since killing the pid it printed leaves the daemon running; a stale slot is not',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // This run's own process is a live pid that is not the daemon, and this one is not the process `notre serve` runs as.
        const daemon = process.ppid
        yield* slot({ home: dirs.home, name: 'live-e1', pid: daemon })
        yield* slot({ home: dirs.home, name: 'stale-e1', pid: 999_999 })
        const others = yield* served.otherServers(dirs.home)
        assert.deepStrictEqual(
          others.map(other => other.pid),
          [daemon],
          'the live daemon is named, the stale slot is not',
        )
        assert.strictEqual(others[0]?.url, 'http://127.0.0.1:7399/')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    20_000,
  )
})
