import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Duration, Effect, FileSystem, Option, Path, type Scope } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type QueueConfig, QueueConfigRules } from '../src/landing-config.ts'
import { makeLandingHostSteps } from '../src/landing-host-steps.ts'
import { makeLandingLedger } from '../src/landing-ledger.ts'

/**
 * A take-over's `stopOwner` on the queue host (orchestrator review of R3b-2, 6113e371): the old lease owner is signalled
 * only when the lease names a `landq run` consumer and that pid still runs that consumer, started before it claimed the
 * lease. Each case spawns a real process here and passes its pid; the landers are `.invalid`, so nothing leaves this host.
 */
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const steps = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const fleet = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-stop-owner-' })
  const decoded = QueueConfigRules.decode(
    '/srv/fleet/landq.conf',
    `fleet=${fleet}\nhost m1,ssh=m1.invalid,config=/m1/lander.conf,cmd=bash /m1/land-git.sh\nhost cachy,ssh=cachy.invalid,config=/c/lander.conf,cmd=bash /c/land-git.sh`,
    () => Option.none(),
  )
  if (QueueConfigRules.problem(decoded)) return yield* Effect.die(decoded.message)
  const config: QueueConfig = { ...decoded, landGitDrift: false, guard: { ...decoded.guard, on: false } }
  yield* fs.makeDirectory(config.directory, { recursive: true })
  const ledger = yield* makeLandingLedger({ directory: config.directory })

  return yield* makeLandingHostSteps({ config, ledger, pid: '4242', hostname: 'queue-host' })
})

/** A process whose command reads as `landq.sh run`'s consumer (`node landing-ledger-main.ts … run --pid <its pid>`), or a plain `sleep`. */
const spawn = (consumer: boolean) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const script = consumer ? 'exec -a "node landing-ledger-main.ts --conf /x/landq.conf run --pid $$" sleep 30' : 'exec sleep 30'

    return yield* spawner.spawn(ChildProcess.make('bash', ['-c', script], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }))
  })

/** Whether the process ended (a signal ends it with no exit code) within a second of the take-over; a signal, when sent, was sent before `stopOwner` returned. */
const ended = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  Effect.map(Effect.timeoutOption(handle.exitCode.pipe(Effect.exit), Duration.seconds(1)), Option.isSome)

const now = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))

describe('fleet take-over stopOwner', () => {
  it.live('never signals a server owner, even when its pid runs a consumer command', () =>
    run(
      Effect.gen(function* () {
        const handle = yield* spawn(true)
        yield* (yield* steps).ports.stopOwner(`${String(handle.pid)} queue-host ${String(yield* now)} notre serve`, [])
        assert.isFalse(yield* ended(handle), 'the server owner was signalled')
      }),
    ),
  )

  it.live('never signals a reused pid: another command, or a consumer started after the lease was claimed', () =>
    run(
      Effect.gen(function* () {
        const other = yield* spawn(false)
        yield* (yield* steps).ports.stopOwner(`${String(other.pid)} queue-host ${String(yield* now)} landq run`, [])
        assert.isFalse(yield* ended(other), 'a pid running another command was signalled')
        const later = yield* spawn(true)
        yield* (yield* steps).ports.stopOwner(`${String(later.pid)} queue-host ${String((yield* now) - 3600)} landq run`, [])
        assert.isFalse(yield* ended(later), 'a consumer younger than the lease was signalled')
      }),
    ),
  )

  it.live('signals a stale `landq run` owner that still runs the consumer it claimed the lease as', () =>
    run(
      Effect.gen(function* () {
        const handle = yield* spawn(true)
        yield* (yield* steps).ports.stopOwner(`${String(handle.pid)} queue-host ${String(yield* now)} landq run`, [])
        assert.isTrue(yield* ended(handle), 'the stale consumer was left running')
      }),
    ),
  )
})
