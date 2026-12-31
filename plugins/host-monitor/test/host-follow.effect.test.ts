// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Clock, Effect, Fiber, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { HostMetrics, HostSample } from '../src/contracts.ts'
import { followReadings, type HostMessage } from '../src/ui/host.ts'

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

const Asked = Schema.Struct({ everyMs: Schema.Int, since: Schema.optionalKey(Schema.Int) })
type Asked = typeof Asked.Type

const pointAt = (at: number): HostSample => ({
  at,
  cpuPercent: 30,
  memoryUsedBytes: 21,
  load1: 3,
  receivedPerSecond: 2,
  sentPerSecond: 3,
  notrecodeCpuPercent: 9,
  notrecodeMemoryBytes: 1,
})

/**
 * A page connection whose `machine.watch` pushes one new point per interval, the first one interval after it opens, and
 * records what each feed asked for. A unary read dies: the panel only follows.
 */
const pushingClient = (asked: Array<Asked>) =>
  KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: operation => Effect.die(`the open panel asks nothing on its own, it asked ${operation.id}`),
    invokeById: () => Effect.die('the panel reads by contract'),
    stream: (operation, input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const ask = yield* Schema.decodeUnknownEffect(Asked)(input).pipe(Effect.orDie)
          asked.push(ask)

          return Stream.tick(ask.everyMs).pipe(
            Stream.drop(1),
            Stream.mapEffect(() =>
              Effect.gen(function* () {
                const at = yield* Clock.currentTimeMillis
                const reading = {
                  metrics: { ...metrics, at, history: [pointAt(at)] },
                  kept: 120,
                  scope: 'notrecode',
                  matched: 0,
                  pids: [],
                  changed: [],
                  limits: [],
                }
                return yield* Schema.decodeUnknownEffect(operation.output)(reading).pipe(Effect.orDie)
              }),
            ),
          )
        }),
      ),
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
  urlScope: '' as const,
  scope: 'notrecode' as const,
  sort: 'cpu' as const,
  query: '',
  paused: false,
  drawn: true,
  confirming: 0,
  busy: false,
}

/** Everything already started runs until it waits: the test clock itself waits only for what it wakes. */
const settled = Effect.repeat(Effect.yieldNow, { times: 50 })

/** One second at a time: each reading passes through its own fibers before the next one is due. */
const seconds = (count: number) => Effect.forEach(Array.from({ length: count }), () => Effect.andThen(settled, TestClock.adjust('1 second')), { discard: true })

/**
 * The Host panel's readings are pushed for someone watching them: one every 2 s, and one every 10 s once nobody touched
 * the page for 30 s. The slower feed starts where the panel's history ends.
 */
describe('Host panel feed', () => {
  // Planted fault: open the slower feed without `since` and the machine sends its whole history again at each change of pace.
  it.effect('three untouched minutes: one feed at 2 s, then one at 10 s that picks up the history, and no read of its own', () =>
    Effect.gen(function* () {
      const asked: Array<Asked> = []
      const seen: Array<typeof HostMessage.Type> = []
      const following = yield* followReadings(model).pipe(
        Stream.runForEach(message => Effect.sync(() => seen.push(message))),
        Effect.provideService(KernelClient, pushingClient(asked)),
        Effect.forkChild,
      )
      yield* seconds(180)
      yield* Fiber.interrupt(following)

      assert.deepStrictEqual(
        asked.map(ask => ask.everyMs),
        [2000, 10_000],
      )
      assert.isUndefined(asked[0]?.since, 'the panel held no point yet')
      assert.isAtLeast(asked[1]?.since ?? 0, 28_000, 'the slower feed asks only for what came after the last point drawn')
      assert.isAtMost(seen.length, 33, `15 readings in the first 30 s, then one per 10 s; got ${seen.length}`)
      assert.isAtLeast(seen.length, 28, `still pushed while open; got ${seen.length}`)
      const last = seen.at(-1)
      const points = last?._tag === 'Loaded' ? last.metrics.history.map(point => point.at) : []
      assert.strictEqual(points.length, seen.length, 'each reading adds its one point to the history drawn')
      assert.deepStrictEqual(
        points,
        [...new Set(points)].toSorted((left, right) => left - right),
        'in order, none twice',
      )
    }),
  )

  // Planted fault: treat the refusal as a failed feed and the panel asks for it again every ten seconds, and draws nothing.
  for (const by of ['transport', 'host-monitor/served-its-reads'])
    it.effect(`a page refused the feed by ${by} asks for its readings at the feed’s pace, and for the feed once`, () =>
      Effect.gen(function* () {
        const feeds: Array<string> = []
        const reads: Array<string> = []
        const seen: Array<typeof HostMessage.Type> = []
        const answers = new Map<string, unknown>([
          ['machine.metrics', metrics],
          ['machine.processes', { at: metrics.at, scope: 'notrecode', matched: 0, processes: [] }],
          ['machine.limits', { limits: [] }],
        ])
        const refusing = KernelClient.of({
          ...pushingClient([]),
          invoke: operation =>
            Effect.suspend(() => {
              reads.push(operation.id)
              return Schema.decodeUnknownEffect(operation.output)(answers.get(operation.id)).pipe(Effect.orDie)
            }),
          stream: operation =>
            Stream.unwrap(
              Effect.sync(() => {
                feeds.push(operation.id)
                return Stream.fail(new OperationDenied({ operationId: operation.id, by, reason: `${operation.id} is refused` }))
              }),
            ),
        })
        const following = yield* followReadings(model).pipe(
          Stream.runForEach(message => Effect.sync(() => seen.push(message))),
          Effect.provideService(KernelClient, refusing),
          Effect.forkChild,
        )
        yield* seconds(21)
        yield* Fiber.interrupt(following)

        assert.deepStrictEqual(feeds, ['machine.watch'])
        assert.deepStrictEqual([...new Set(seen.map(message => message._tag))], ['Loaded'])
        assert.isAtLeast(seen.length, 9, 'one reading per 2 s')
        assert.isAtMost(seen.length, 11)
        assert.strictEqual(reads.filter(id => id === 'machine.metrics').length, seen.length)
      }),
    )

  // Planted fault: follow the pace without the page's visibility and the machine is read every 2 s for a tab nobody sees.
  it.effect('a hidden tab ends the feed, and the tab shown again follows from the last point drawn', () =>
    Effect.gen(function* () {
      const asked: Array<Asked> = []
      let open = 0
      const pushing = pushingClient(asked)
      const counting = KernelClient.of({
        ...pushing,
        stream: (operation, input) =>
          Stream.suspend(() => {
            open += 1
            return pushing.stream(operation, input)
          }).pipe(Stream.ensuring(Effect.sync(() => (open -= 1)))),
      })
      const show = (state: 'hidden' | 'visible') =>
        Effect.sync(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
          document.dispatchEvent(new Event('visibilitychange'))
        }).pipe(Effect.andThen(settled))
      const seen: Array<typeof HostMessage.Type> = []
      const following = yield* followReadings(model).pipe(
        Stream.runForEach(message => Effect.sync(() => seen.push(message))),
        Effect.provideService(KernelClient, counting),
        Effect.forkChild,
      )
      yield* Effect.gen(function* () {
        yield* seconds(5)
        assert.strictEqual(open, 1, 'a shown tab follows the machine')
        const drawn = seen.length
        assert.isAbove(drawn, 0)

        yield* show('hidden')
        assert.strictEqual(open, 0, 'a hidden tab ends its feed')
        yield* seconds(60)
        assert.lengthOf(seen, drawn, 'nothing is read for a hidden tab')
        assert.lengthOf(asked, 1, 'and no feed is opened')

        yield* show('visible')
        assert.strictEqual(open, 1, 'shown again, it follows once more')
        assert.lengthOf(asked, 2)
        assert.strictEqual(asked[1]?.since, 4000, 'from the last point drawn')
      }).pipe(Effect.ensuring(show('visible')))
      yield* Fiber.interrupt(following)
    }),
  )

  // Planted fault: drop the wait after a failure and the panel opens feeds in a tight loop; drop the repeat and it never recovers.
  it.effect('a feed of this machine that ends is followed again ten seconds later', () =>
    Effect.gen(function* () {
      const asked: Array<Asked> = []
      const ending = { ...pushingClient(asked), stream: () => Stream.fromEffectDrain(Effect.sync(() => asked.push({ everyMs: 2000 }))) }
      const following = yield* followReadings(model).pipe(Stream.runDrain, Effect.provideService(KernelClient, KernelClient.of(ending)), Effect.forkChild)
      yield* seconds(1)
      assert.lengthOf(asked, 1)
      yield* seconds(10)
      assert.lengthOf(asked, 2)
      yield* Fiber.interrupt(following)
    }),
  )
})
