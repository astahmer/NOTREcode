import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { TestClock } from 'effect/testing'
import { startServerUptime } from '../src/server-uptime.ts'

/** Owner 2026-12-17: the Update panel shows how long the server has served and the updates it took in since. */
describe('server uptime ledger', () => {
  it.effect('a takeover keeps the cold start and counts one restart; a reload is counted and kept on disk', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-uptime-' })
      yield* TestClock.setTime(1_000)
      const cold = yield* startServerUptime({ home, takeover: false })
      assert.deepStrictEqual(cold.first, { since: 1_000, restarts: 0, reloads: 0 })
      assert.deepStrictEqual(yield* cold.reloaded, { since: 1_000, restarts: 0, reloads: 1 })

      yield* TestClock.setTime(9_000)
      const successor = yield* startServerUptime({ home, takeover: true })
      assert.deepStrictEqual(successor.first, { since: 1_000, restarts: 1, reloads: 1 })

      const again = yield* startServerUptime({ home, takeover: false })
      assert.deepStrictEqual(again.first, { since: 9_000, restarts: 0, reloads: 0 })

      yield* fs.writeFileString(path.join(home, 'servers', 'uptime.json'), 'not json')
      const unreadable = yield* startServerUptime({ home, takeover: true })
      assert.deepStrictEqual(unreadable.first, { since: 9_000, restarts: 0, reloads: 0 })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
