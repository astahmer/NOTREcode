import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Option, Schema } from 'effect'
import { Socket } from 'effect/socket'
import type { HostMetrics } from '@notrecode/host-monitor/contracts'
import { fleetHostTools, fleetReadHost } from '../src/contracts.ts'
import { CoordinatorMessageJson, fleetWireVersions, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { live, startCluster } from './cluster.ts'

/**
 * The Host panel reads a connected worker through the coordinator: no pairing, no notrecode server on the worker. A
 * worker answers its own CPU, memory, load and processes over the channel it already holds; a worker from before this
 * frame is refused with the upgrade that fixes it instead of being asked something it cannot answer.
 */

const fullReading: HostMetrics = {
  host: { name: 'old-2', platform: 'linux', cores: 4 },
  at: 1,
  cpuPercent: 12,
  load: null,
  memory: { totalBytes: 64, usedBytes: 40 },
  disk: null,
  network: null,
  history: [],
  notrecode: [],
  threads: [],
  unavailable: [{ probe: 'load', reason: '/proc/loadavg could not be read', hint: 'Mount /proc.' }],
}

/**
 * Joins with a hand-written `Hello` of an older worker and holds the session for the scope: without machine readings, or
 * (`asked`) with the full reading only, recording what it is asked and answering it.
 */
const joinAsOlder = (input: { readonly url: string; readonly token: string; readonly workerId: string; readonly asked?: Array<string> }) =>
  Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(input.url)
    const writer = yield* socket.writer
    const pull = yield* Socket.readerString(socket)
    const welcomed = yield* Deferred.make<void>()
    const reads: Array<Extract<typeof CoordinatorMessageJson.Type, { readonly _tag: 'ReadHost' }>> = []
    yield* Effect.forkScoped(
      pull.pipe(
        Effect.flatMap(texts =>
          Effect.sync(() => {
            for (const text of texts) {
              const frame = Schema.decodeUnknownOption(CoordinatorMessageJson)(text)
              if (Option.isSome(frame) && frame.value._tag === 'Welcome') Deferred.doneUnsafe(welcomed, Effect.void)
              if (Option.isSome(frame) && frame.value._tag === 'ReadHost') reads.push(frame.value)
            }
            return reads.splice(0)
          }),
        ),
        Effect.flatMap(asks =>
          Effect.forEach(asks, ({ requestId, ask }) => {
            input.asked?.push(ask._tag)
            return writer.write(Schema.encodeSync(WorkerMessageJson)({ _tag: 'HostRead', requestId, answer: { _tag: 'Metrics', metrics: fullReading } }))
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
      capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'test', streams: true, ...(input.asked === undefined ? {} : { readsHost: true }) },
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
        yield* joinAsOlder({ url: cluster.coordinator.url, token, workerId: 'old-1' })
        const older = yield* cluster.kernel.invoke(fleetReadHost, { worker: 'old-1', ask: { _tag: 'Metrics' } }).pipe(Effect.flip)
        assert.include(older.message, 'old-1 did not answer: worker old-1 runs a notrecode without machine readings')
        assert.include(older.hint, 'notre upgrade')

        const unknown = yield* cluster.kernel.invoke(fleetReadHost, { worker: 'nobody', ask: { _tag: 'Metrics' } }).pipe(Effect.flip)
        assert.include(unknown.message, 'nobody did not answer')
      }),
    ),
  )

  it.live('a worker answers the light reading, and one that knows only the full reading is asked that and stays connected', () =>
    live(
      Effect.gen(function* () {
        const cluster = yield* startCluster({ workers: 1 })
        const light = yield* cluster.kernel.invoke(fleetReadHost, { worker: 'worker-1', ask: { _tag: 'Status' } })
        if (light._tag !== 'Status') return assert.fail(`the worker answered ${light._tag}`)
        assert.isAbove(light.status.host.cores, 0)
        const { unavailable: _reasons, ...numbers } = light.status
        assert.deepStrictEqual(Object.keys(numbers).sort(), ['cpuPercent', 'disk', 'host', 'load', 'memory'])

        const asked: Array<string> = []
        const token = yield* cluster.coordinator.issueEnrollmentToken(60_000, { workerId: 'old-2' })
        yield* joinAsOlder({ url: cluster.coordinator.url, token, workerId: 'old-2', asked })
        const read = cluster.kernel.invoke(fleetReadHost, { worker: 'old-2', ask: { _tag: 'Status' } })
        const { host, cpuPercent, load, memory, disk, unavailable } = fullReading
        const expected = { _tag: 'Status' as const, status: { host, cpuPercent, load, memory, disk, unavailable } }
        assert.deepStrictEqual(yield* read, expected)
        assert.deepStrictEqual(yield* read, expected, 'still connected for the next read')
        assert.deepStrictEqual(asked, ['Metrics', 'Metrics'])

        const tools = yield* cluster.kernel.invoke(fleetHostTools, { host: 'old-2', check: 'now' })
        assert.strictEqual(tools.hosts[0]?.waiting?.cause, 'outdated')
        assert.strictEqual(tools.hosts[0]?.waiting?.command, 'notre upgrade')
        assert.deepStrictEqual(asked, ['Metrics', 'Metrics'], 'a worker that cannot answer is not asked')
      }),
    ),
  )
})
