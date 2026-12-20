import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Option, Schema } from 'effect'
import { Socket } from 'effect/socket'
import { fleetReadHost } from '../src/contracts.ts'
import { CoordinatorMessageJson, fleetWireVersions, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { live, startCluster } from './cluster.ts'

/**
 * The Host panel reads a connected worker through the coordinator: no pairing, no notrecode server on the worker. A
 * worker answers its own CPU, memory, load and processes over the channel it already holds; a worker from before this
 * frame is refused with the upgrade that fixes it instead of being asked something it cannot answer.
 */

/** Joins with a hand-written `Hello` that does not advertise host readings, and holds the session for the scope. */
const joinWithoutReadings = (input: { readonly url: string; readonly token: string; readonly workerId: string }) =>
  Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(input.url)
    const writer = yield* socket.writer
    const pull = yield* Socket.readerString(socket)
    const welcomed = yield* Deferred.make<void>()
    yield* Effect.forkScoped(
      pull.pipe(
        Effect.flatMap(texts =>
          Effect.sync(() => {
            for (const text of texts) {
              const frame = Schema.decodeUnknownOption(CoordinatorMessageJson)(text)
              if (Option.isSome(frame) && frame.value._tag === 'Welcome') Deferred.doneUnsafe(welcomed, Effect.void)
            }
          }),
        ),
        Effect.forever,
        Effect.ignore,
      ),
    )
    const hello: WorkerMessage = {
      _tag: 'Hello',
      token: input.token,
      workerId: input.workerId,
      capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'test', streams: true },
      cachedBlobs: [],
      wireVersions: [...fleetWireVersions],
    }
    yield* writer.write(Schema.encodeSync(WorkerMessageJson)(hello))
    yield* Deferred.await(welcomed).pipe(Effect.timeout('5 seconds'))
  })

describe('fleet.readHost', () => {
  it.live('a connected worker answers its machine and its processes; an older worker and an unknown one are refused', () =>
    live(
      Effect.gen(function* () {
        const cluster = yield* startCluster({ workers: 1 })

        const metrics = yield* cluster.kernel.invoke(fleetReadHost, { worker: 'worker-1', ask: { _tag: 'Metrics' } })
        assert.strictEqual(metrics._tag, 'Metrics')
        if (metrics._tag === 'Metrics') assert.isAbove(metrics.metrics.host.cores, 0)

        const listed = yield* cluster.kernel.invoke(fleetReadHost, { worker: 'worker-1', ask: { _tag: 'Processes', input: { scope: 'all', limit: 2 } } })
        assert.strictEqual(listed._tag === 'Processes' ? listed.processes.processes.length : 0, 2)

        const token = yield* cluster.coordinator.issueEnrollmentToken(60_000, { workerId: 'old-1' })
        yield* joinWithoutReadings({ url: cluster.coordinator.url, token, workerId: 'old-1' })
        const older = yield* cluster.kernel.invoke(fleetReadHost, { worker: 'old-1', ask: { _tag: 'Metrics' } }).pipe(Effect.flip)
        assert.include(older.message, 'old-1 did not answer: worker old-1 runs a notrecode without host readings')
        assert.include(older.hint, 'notre upgrade')

        const unknown = yield* cluster.kernel.invoke(fleetReadHost, { worker: 'nobody', ask: { _tag: 'Metrics' } }).pipe(Effect.flip)
        assert.include(unknown.message, 'nobody did not answer')
      }),
    ),
  )
})
