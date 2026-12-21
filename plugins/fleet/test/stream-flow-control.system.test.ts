import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Option, PubSub, Schedule, Stream } from 'effect'
import { fleetExec } from '../src/contracts.ts'
import { live, startCluster } from './cluster.ts'

/**
 * A stream paused on its credit is still watched by its worker's lease: a worker that freezes while its program waits on
 * a full pipe is declared lost and the stream fails, instead of the caller waiting on credit nobody will ever use.
 */

const window = 4

/** Writes forever, respecting the pipe: it blocks on `drain` when nobody reads. */
const endlessScript = [
  "console.error('pid:' + process.pid)",
  "const chunk = 'y'.repeat(65536)",
  "const pump = () => { while (process.stdout.write(chunk)); process.stdout.once('drain', pump) }",
  'pump()',
].join('\n')

/** SIGSTOP and SIGCONT carry no message; a refused send means the process already exited. */
const signal = (pid: number, name: 'SIGSTOP' | 'SIGCONT') => Effect.try(() => process.kill(pid, name)).pipe(Effect.ignore)

describe('fleet stream flow control and the lease', () => {
  // 15 s: a worker booted as its own OS process (~0.5 s, more under load), then a 400 ms lease to wait out.
  it.live(
    'a worker frozen while its stream is paused on credit loses its lease, and the stream fails instead of hanging',
    () =>
      live(
        Effect.gen(function* () {
          // Heartbeat 50 ms vs lease 400 ms: a paused stream must not stop the heartbeats, only a frozen process does.
          const cluster = yield* startCluster({ workers: 0, processes: 1, leaseTtlMs: 400, heartbeatMs: 50, streamWindow: window })
          const victim = cluster.processes[0]
          assert.isDefined(victim)
          if (victim === undefined) return
          const lost = yield* PubSub.subscribe(cluster.coordinator.events)
          const started = yield* Deferred.make<void>()
          const resume = yield* Deferred.make<void>()
          const consuming = yield* Effect.forkScoped(
            Stream.runForEach(
              cluster.kernel.stream(fleetExec, { workerId: victim.workerId, binary: process.execPath, args: ['-e', endlessScript], timeoutMs: 60_000 }),
              event =>
                event._tag === 'Stderr' && event.text.startsWith('pid:')
                  ? Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(resume))
                  : Deferred.await(resume),
            ).pipe(Effect.exit),
          )
          // A frozen worker process must never outlive the test, whatever the assertions do.
          yield* Effect.ensuring(
            Effect.gen(function* () {
              yield* Deferred.await(started).pipe(Effect.timeout('10 seconds'))
              const buffered = Effect.map(cluster.coordinator.liveWorkers, workers => workers.find(worker => worker.id === victim.workerId)?.buffered ?? 0)
              // A bounded wait on what the coordinator holds: the worker spent its credit and paused.
              const paused = yield* buffered.pipe(
                Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: count => count >= window - 1 }),
                Effect.timeoutOption('10 seconds'),
              )
              assert.isTrue(Option.isSome(paused), 'the stream filled its credit while its consumer held')

              yield* signal(victim.pid, 'SIGSTOP')
              // The lease expiry is the signal, not a clock: the coordinator declares the frozen worker lost.
              const declared = yield* Stream.fromSubscription(lost).pipe(
                Stream.filter(event => event._tag === 'WorkerLost' && event.workerId === victim.workerId),
                Stream.runHead,
                Effect.timeout('10 seconds'),
              )
              assert.isTrue(Option.isSome(declared) && declared.value._tag === 'WorkerLost' && declared.value.reason.startsWith('lease expired'))

              yield* Deferred.succeed(resume, undefined)
              const ended = yield* Fiber.join(consuming).pipe(Effect.timeout('10 seconds'))
              assert.isTrue(Exit.isFailure(ended), 'the paused stream failed once its worker was lost')
              if (Exit.isFailure(ended)) assert.include(String(ended.cause), 'lease expired')
            }),
            signal(victim.pid, 'SIGCONT'),
          )
        }),
      ),
    15_000,
  )
})
