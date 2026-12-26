import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Ref } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { makeStatusSampler } from '../src/status-sampler.ts'

/**
 * What the status bar costs the machine: listing every process every five seconds was most of it (0.09 s of CPU per `ps`
 * with 900 processes, M4, 2026-12-23), for three numbers that need none of it.
 */

/** This machine's real programs, with the name of each one started; the CPU counters advance 25% busy per read. */
const sampler = (intervalMs: number, unstartable: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const host = yield* Host
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const started: Array<string> = []
    const reads = yield* Ref.make(0)
    const read = yield* makeStatusSampler({
      host: {
        platform: host.platform,
        hostname: host.hostname,
        totalMemory: host.totalMemory,
        loadAverage: Effect.succeed([3, 2, 1]),
        cpuTimes: Effect.map(
          Ref.updateAndGet(reads, count => count + 1),
          count => ({ cores: 10, busyMs: 9_000 + count * 25, totalMs: 10_000 + count * 100 }),
        ),
      },
      spawner: ChildProcessSpawner.ChildProcessSpawner.of({
        ...spawner,
        spawn: command =>
          Effect.suspend(() => {
            const name = command._tag === 'StandardCommand' ? command.command : command._tag
            started.push(name)
            return spawner.spawn(unstartable.includes(name) ? ChildProcess.make('/nowhere/program', []) : command)
          }),
      }),
      fs: yield* FileSystem.FileSystem,
      diskPath: '/',
      intervalMs,
    })

    return { read, started }
  })

describe('the status bar sampler', () => {
  it.live('never lists the processes, and asks for the free disk once a minute', () =>
    Effect.gen(function* () {
      const { read, started } = yield* sampler(0)
      yield* read
      yield* read
      const third = yield* read
      assert.isAbove(third.disk?.totalBytes ?? 0, 0)
      assert.isAbove(third.memory?.usedBytes ?? 0, 0)
      assert.deepStrictEqual(third.load, { one: 3, five: 2, fifteen: 1 })
      assert.notInclude(started, 'ps')
      assert.lengthOf(
        started.filter(name => name === 'df'),
        1,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a number it could not read comes with its reason, and one it read does not', () =>
    Effect.gen(function* () {
      const { read } = yield* sampler(0, ['df'])
      const reading = yield* read
      assert.isNull(reading.disk)
      assert.deepStrictEqual(
        reading.unavailable?.map(({ probe, reason }) => ({ probe, reason })),
        [{ probe: 'disk', reason: 'df could not be started' }],
      )
      assert.notProperty(yield* (yield* sampler(0)).read, 'unavailable')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('shows the CPU used between two reads, from the first reading on, not the average since boot', () =>
    Effect.gen(function* () {
      const { read } = yield* sampler(0)
      assert.strictEqual((yield* read).cpuPercent, 25)
      assert.strictEqual((yield* read).cpuPercent, 25)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('pages asking at the same time share one reading', () =>
    Effect.gen(function* () {
      const { read, started } = yield* sampler(60_000)
      const [first, second] = yield* Effect.all([read, read], { concurrency: 'unbounded' })
      assert.strictEqual(first, second)
      assert.lengthOf(started, new Set(started).size)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
