import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeSampler } from '@notrecode/host-monitor/sampler'
import { makeStatusSampler } from '@notrecode/host-monitor/status-sampler'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Option } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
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

  it.live.skipIf(globalThis.process.platform !== 'darwin')('its load and memory reach the Hosts page through both readings', () =>
    Effect.gen(function* () {
      yield* shortPath
      const host = yield* Host
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const full = yield* makeSampler({
        spawner,
        fs,
        platform: host.platform,
        selfPid: host.pid,
        hostname: host.hostname,
        home: Effect.succeed(null),
        diskPath: '/',
        intervalMs: 1000,
        historySize: 1,
        supervised: Effect.succeed([]),
        harnesses: Effect.succeed([]),
      })
      const light = yield* makeStatusSampler({ host, spawner, fs, diskPath: '/', intervalMs: 1000 })
      const { metrics } = yield* full.current
      const status = yield* light
      for (const reading of [metrics, status]) {
        assert.isNotNull(reading.load)
        assert.isAbove(reading.memory?.totalBytes ?? 0, 0)
        assert.isAbove(reading.memory?.usedBytes ?? 0, 0)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
