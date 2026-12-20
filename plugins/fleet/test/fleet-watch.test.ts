import { assert, describe, it } from '@effect/vitest'
import { Effect, Queue, Ref, Schedule, Stream } from 'effect'
import { fleetHosts, fleetHostSet, fleetWatch } from '../src/contracts.ts'
import { live, startCluster } from './cluster.ts'

/**
 * The status bar's fleet count read `fleet.hosts` every 10 s while nothing changed (32 reads in five idle minutes).
 * `fleet.watch` says when a host's connection, status, pause, weight, name or note moved, so the count reads only then.
 */

describe('fleet.watch', () => {
  // 10 s: a real coordinator; nothing joins.
  it.live(
    'says when a person pauses or resumes a host',
    () =>
      live(
        Effect.gen(function* () {
          const cluster = yield* startCluster({ workers: 0 })
          const seen = yield* Queue.unbounded<number>()
          yield* Effect.forkScoped(Stream.runForEach(cluster.kernel.stream(fleetWatch, {}), change => Queue.offer(seen, change.at)))
          // The subscription goes live a few turns after it is asked for: a write before that is no change it could miss.
          const paused = yield* Ref.make(false)
          const toggle = Effect.flatMap(
            Ref.getAndUpdate(paused, value => !value),
            wasPaused => cluster.kernel.invoke(fleetHostSet, wasPaused ? { host: 'wsl-box', resume: true } : { host: 'wsl-box', pauseMinutes: 5 }),
          )
          yield* Effect.raceFirst(Queue.take(seen), Effect.repeat(toggle, Schedule.spaced('250 millis'))).pipe(Effect.timeout('5 seconds'))
          yield* Queue.clear(seen)
          const before = (yield* cluster.kernel.invoke(fleetHosts, {})).hosts.find(host => host.id === 'wsl-box')
          yield* toggle
          yield* Queue.take(seen).pipe(Effect.timeout('5 seconds'))
          const after = (yield* cluster.kernel.invoke(fleetHosts, {})).hosts.find(host => host.id === 'wsl-box')
          assert.notStrictEqual(before?.paused, after?.paused)
        }),
      ),
    10_000,
  )
})
