import { assert, describe, it } from '@effect/vitest'
import { programPaths } from '@notrecode/host/programs'
import { Effect, Exit, FileSystem, Option } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { HostReadings } from '../src/host-reading.ts'
import { live } from './cluster.ts'

/**
 * The failure this file holds shut: a fleet worker runs from launchd, whose PATH holds neither `/usr/sbin` nor `/usr/bin`.
 * A probe that carried a bare program name (`sysctl`) died there with ENOENT, so the machine reported no reading and its
 * memory and load showed a dash. `host-monitor`'s `host.kill` spawns from the same table for the same reason. Absolute paths from one table are the fix, and this proves the reading, not the table:
 * under that PATH the bare name fails and the probe still parses an answer.
 */

/** What a launchd job sees of this Mac, `/bin` alone: `df` and `ps` still resolve there, `sysctl` and `vm_stat` do not. */
const launchdPath = '/bin'

/** PATH is one value per process, so it is put back whatever the body does; a test worker keeps its own env. */
const withPath = <A, E, R>(path: string, body: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const env = globalThis.process.env
      const before = env['PATH']
      env['PATH'] = path
      return before
    }),
    () => body,
    before =>
      Effect.sync(() => {
        if (before === undefined) delete globalThis.process.env['PATH']
        else globalThis.process.env['PATH'] = before
      }),
  )

/** Spawning `program` by name, as a probe used to: whatever PATH the process has decides, and a miss is a failed exit. */
const spawnByName = (program: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(program, [], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }))
      return yield* handle.exitCode
    }),
  ).pipe(Effect.exit)

describe('the programs a fleet worker spawns', () => {
  it('names each one by absolute path, so no probe depends on a PATH to find it', () => {
    const programs = [
      programPaths.ps,
      programPaths.df,
      programPaths.kill,
      programPaths.sysctl,
      programPaths.vmStat,
      programPaths.netstat.darwin,
      programPaths.netstat.linux,
    ]
    assert.isTrue(
      programs.every(program => program.startsWith('/')),
      `a probe would look these up on a PATH a launchd job does not have: ${programs.join(', ')}`,
    )
  })
})

describe.skipIf(globalThis.process.platform !== 'darwin')('a macOS probe under a PATH without /usr/sbin', () => {
  it.live('answers its macOS probes on a PATH without /usr/sbin, where their bare names find nothing', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-host-reading-path-' })
        yield* withPath(
          launchdPath,
          Effect.gen(function* () {
            // Without these two failing, the reading below would prove nothing about absolute paths.
            assert.isTrue(Exit.isFailure(yield* spawnByName('sysctl')), '`sysctl` resolved on this PATH, so this proves nothing')
            assert.isTrue(Exit.isFailure(yield* spawnByName('vm_stat')), '`vm_stat` resolved on this PATH, so this proves nothing')

            const reading = yield* HostReadings.live(home)
            assert.isTrue(Option.isSome(reading), 'the macOS probes answered nothing on a PATH without /usr/sbin')
            if (Option.isNone(reading)) return
            assert.isAbove(reading.value.freeMemoryBytes, 0)
            assert.isAbove(reading.value.freeDiskBytes, 0)
          }),
        )
      }),
    ),
  )
})
