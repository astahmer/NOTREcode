import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Fiber, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { HostMetrics } from '../src/contracts.ts'
import { pollReadings } from '../src/ui/host.ts'

const metrics: HostMetrics = {
  host: { name: 'mac-1', platform: 'darwin', cores: 10 },
  at: 1_700_000_004_000,
  cpuPercent: 34.5,
  load: { one: 3.2, five: 2.8, fifteen: 2.1 },
  memory: { totalBytes: 32, usedBytes: 21 },
  disk: { path: '/Users/me/.notrecode', totalBytes: 994, availableBytes: 296 },
  network: { receivedPerSecond: 2, sentPerSecond: 3 },
  history: [],
  notrecode: [],
  threads: [],
  unavailable: [],
}

const processesAnswer = { at: 1_700_000_004_000, processes: [], matched: 0, scope: 'notrecode' }
const limitsAnswer = { limits: [] }
const answerOf = (id: string) => (id === 'host.metrics' ? metrics : id === 'host.processes' ? processesAnswer : limitsAnswer)

/** A page connection that answers the panel's three reads and counts them by operation. */
const countingClient = (calls: Map<string, number>) =>
  KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: (operation, _input) =>
      Effect.suspend(() => {
        calls.set(operation.id, (calls.get(operation.id) ?? 0) + 1)
        return Schema.decodeUnknownEffect(operation.output)(answerOf(operation.id)).pipe(Effect.orDie)
      }),
    invokeById: () => Effect.die('the panel reads by contract'),
    stream: () => Stream.die('the panel follows nothing'),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

const model = {
  target: '',
  targets: null,
  metrics,
  processes: [],
  limits: [],
  matched: 0,
  error: '',
  notice: '',
  scope: 'notrecode' as const,
  sort: 'cpu' as const,
  query: '',
  paused: false,
  drawn: true,
  confirming: 0,
  busy: false,
}

/**
 * The Host panel's 2 s poll is for someone watching it. Left open with no one touching the page it slows to one reading
 * every 10 s, and with no spawn limit configured it stops asking `host.limits` (it answered none at open).
 */
describe('Host panel poll', () => {
  it.effect('ten untouched minutes: the 2 s poll slows to 10 s, and no limits are re-read when none are configured', () =>
    Effect.gen(function* () {
      const calls = new Map<string, number>()
      const polling = yield* pollReadings(model).pipe(Stream.runDrain, Effect.provideService(KernelClient, countingClient(calls)), Effect.forkChild)
      // One second at a time: each reading runs its three calls on their own fibers before the next sleep starts.
      for (let second = 0; second < 600; second++) yield* TestClock.adjust('1 second')
      yield* Fiber.interrupt(polling)

      const metricsReads = calls.get('host.metrics') ?? 0
      assert.isAtMost(metricsReads, 75, `15 readings in the first 30 s, then one per 10 s; got ${metricsReads}`)
      assert.isAtLeast(metricsReads, 70, `still reading while open; got ${metricsReads}`)
      assert.strictEqual(calls.get('host.processes'), metricsReads, 'the table is read with the tiles')
      assert.strictEqual(calls.get('host.limits') ?? 0, 0, 'no limits configured: nothing to re-read')
    }),
  )
})
