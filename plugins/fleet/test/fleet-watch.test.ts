import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Queue, Schema, Stream } from 'effect'
import { fleetHosts, fleetHostSet, fleetWatch, type WatchedHost } from '../src/contracts.ts'
import { live, startCluster } from './cluster.ts'

const landingQueue = defineOperation({
  id: 'landing.queue',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Struct({ entries: Schema.Array(Schema.Never), open: Schema.Array(Schema.Never) }),
})

/**
 * The status bar read `fleet.machines` again each time `fleet.watch` said that something moved, and each of those reads asked
 * the landing queue, for a chip that draws names and states. The watch carries them, so nobody has to ask.
 */
describe('fleet.watch', () => {
  // 10 s: a real coordinator; nothing joins.
  it.live(
    'says the hosts at once and again when a person pauses one, without asking the landing queue',
    () =>
      live(
        Effect.gen(function* () {
          let queueReads = 0
          const landing = definePlugin({
            id: 'landing',
            version: '1.0.0',
            operations: [landingQueue],
            setup: Effect.succeed([
              contribute(landingQueue).impl({
                name: 'counted',
                run: () =>
                  Effect.sync(() => {
                    queueReads += 1
                    return { entries: [], open: [] }
                  }),
              }),
            ]),
          })
          const cluster = yield* startCluster({ workers: 0, plugins: [landing] })
          yield* cluster.kernel.invoke(fleetHostSet, { host: 'wsl-box', note: 'Windows' })
          const seen = yield* Queue.unbounded<ReadonlyArray<WatchedHost>>()
          yield* Effect.forkScoped(Stream.runForEach(cluster.kernel.stream(fleetWatch, {}), ({ hosts }) => Queue.offer(seen, hosts)))
          const next = Queue.take(seen).pipe(
            Effect.map(hosts => hosts.map(host => [host.id, host.status, host.paused, host.takesThreads, host.offlineSince])),
            Effect.timeout('5 seconds'),
          )
          assert.deepStrictEqual(yield* next, [['wsl-box', 'offline', false, true, null]])
          yield* cluster.kernel.invoke(fleetHostSet, { host: 'wsl-box', pauseMinutes: 5 })
          assert.deepStrictEqual(yield* next, [['wsl-box', 'offline', true, true, null]])
          yield* cluster.kernel.invoke(fleetHostSet, { host: 'wsl-box', takesThreads: false })
          assert.deepStrictEqual(yield* next, [['wsl-box', 'offline', true, false, null]], 'the "Runs on" menu draws this without a read of its own')
          assert.strictEqual(queueReads, 0)
          // The full read is the one that asks it.
          yield* cluster.kernel.invoke(fleetHosts, {})
          assert.strictEqual(queueReads, 1)
        }),
      ),
    10_000,
  )
})
