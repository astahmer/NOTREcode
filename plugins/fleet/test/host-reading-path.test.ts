import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { HostReadings } from '../src/host-reading.ts'

/**
 * A Mac's worker starts from launchd with a PATH that can lack `/usr/sbin`, where macOS keeps `sysctl`: the coordinator
 * then showed a dash for its memory and disk (2026-12-26). Linux reads `/proc` and meets no such PATH.
 */

const shortPath = Effect.acquireRelease(
  Effect.sync(() => {
    const before = globalThis.process.env['PATH']
    globalThis.process.env['PATH'] = '/usr/bin:/bin'
    return before
  }),
  before => Effect.sync(() => void (before === undefined ? delete globalThis.process.env['PATH'] : (globalThis.process.env['PATH'] = before))),
)

describe('fleet: what a worker says of its machine', () => {
  it.live.skipIf(globalThis.process.platform !== 'darwin')('a Mac started without /usr/sbin on its PATH still says its free memory and disk', () =>
    Effect.gen(function* () {
      yield* shortPath
      const reading = Option.getOrThrow(yield* HostReadings.live('/'))
      assert.isAbove(reading.freeMemoryBytes ?? 0, 0)
      assert.isAbove(reading.freeDiskBytes ?? 0, 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
