import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { runWorker } from '../src/worker.ts'
import { live } from './cluster.ts'

/**
 * A coordinator a tailnet access rule hides looks like a dead port from the worker. The hint has to name the rule and the
 * exact host and port, not only "start the coordinator again": emi-fixe's worker was diagnosed as an outbound network fault
 * while the coordinator ran and the tailnet admitted it on one port only (2026-12-19).
 */
describe('worker dial failure', () => {
  it.live('names the access rule and the host and port it needs', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unreachable-' })
        // Port 1 (tcpmux) has no listener on loopback: the dial is refused, as a dropped one ends.
        const error = yield* Effect.flip(
          Effect.scoped(runWorker({ url: 'ws://127.0.0.1:1', token: 'unused', workerId: 'w1', homeDirectory: path.join(home, 'w1') })),
        )
        assert.strictEqual(error._tag, 'CoordinatorUnreachable')
        assert.include(error.message, 'ws://127.0.0.1:1')
        assert.include(error.hint, 'access rule must let this machine reach 127.0.0.1:1 over TCP')
      }),
    ),
  )
})
