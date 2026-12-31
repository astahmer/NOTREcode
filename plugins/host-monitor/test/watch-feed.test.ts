import { assert, describe, it } from '@effect/vitest'
import type { HostMetrics, HostProcess, HostSample } from '../src/contracts.ts'
import { HostWatchFeed, type WholeReading } from '../src/watch-feed.ts'

/** The two ends of `machine.watch`: what the machine leaves out of a reading is exactly what the panel puts back. */

const point = (at: number): HostSample => ({
  at,
  cpuPercent: at,
  memoryUsedBytes: 21,
  load1: 3,
  receivedPerSecond: 2,
  sentPerSecond: 3,
  notrecodeCpuPercent: 9,
  notrecodeMemoryBytes: 1,
})

const metrics = (points: ReadonlyArray<number>): HostMetrics => ({
  host: { name: 'mac-1', platform: 'darwin', cores: 10 },
  at: points.at(-1) ?? 0,
  cpuPercent: 34.5,
  load: { one: 3.2, five: 2.8, fifteen: 2.1 },
  memory: { totalBytes: 32, usedBytes: 21 },
  disk: { path: '/Users/me/.notrecode', totalBytes: 994, availableBytes: 296 },
  network: { receivedPerSecond: 2, sentPerSecond: 3 },
  history: points.map(point),
  notrecode: [],
  threads: [],
  unavailable: [],
})

const row = (pid: number, cpuPercent: number): HostProcess => ({
  pid,
  ppid: 1,
  name: `p${pid}`,
  command: `/usr/bin/p${pid}`,
  cpuPercent,
  memoryBytes: 64,
  cpuTimeMs: 100,
  owner: { kind: 'child', label: `p${pid}`, thread: null },
  killable: true,
})

const reading = (points: ReadonlyArray<number>, processes: ReadonlyArray<HostProcess>): WholeReading => ({
  metrics: metrics(points),
  listed: { scope: 'notrecode', matched: processes.length, processes },
  limits: [],
})

const first = reading([1, 2, 3], [row(10, 50), row(11, 0), row(12, 0)])
/** The oldest point dropped, 10 busier, 11 gone, 13 new, 12 the same but one place up. */
const second = reading([2, 3, 4], [row(10, 60), row(12, 0), row(13, 5)])

describe('the host watch feed', () => {
  // Planted fault: compare rows by identity and every row is sent each time, since each reading builds new ones.
  it('sends a whole reading, then only the new points and the rows that read differently', () => {
    const [sent, opening] = HostWatchFeed.next(HostWatchFeed.start(undefined), first)
    assert.strictEqual(opening.metrics.history.length, 3)
    assert.deepStrictEqual(
      opening.changed.map(each => each.pid),
      [10, 11, 12],
    )
    const [, later] = HostWatchFeed.next(sent, second)
    assert.deepStrictEqual(
      later.metrics.history.map(each => each.at),
      [4],
    )
    assert.deepStrictEqual([...later.pids], [10, 12, 13])
    assert.deepStrictEqual(
      later.changed.map(each => each.pid),
      [10, 13],
    )
  })

  it('the panel gets back each whole reading, the dropped point and the ended process gone', () => {
    const [sent, opening] = HostWatchFeed.next(HostWatchFeed.start(undefined), first)
    const [, later] = HostWatchFeed.next(sent, second)
    const [held, drawnFirst] = HostWatchFeed.whole(HostWatchFeed.hold([]), opening)
    const [, drawnSecond] = HostWatchFeed.whole(held, later)
    assert.deepStrictEqual(drawnFirst, first)
    assert.deepStrictEqual(drawnSecond, second)
  })

  // Planted fault: append without looking at `at` and a feed the connection opened again draws points 2 and 3 twice.
  it('a feed opened again draws no point twice and sends every row anew', () => {
    const [, opening] = HostWatchFeed.next(HostWatchFeed.start(undefined), first)
    const [held] = HostWatchFeed.whole(HostWatchFeed.hold([]), opening)
    const [, again] = HostWatchFeed.next(HostWatchFeed.start(1), second)
    assert.strictEqual(again.changed.length, 3)
    assert.deepStrictEqual(HostWatchFeed.whole(held, again)[1], second)
  })

  it('a panel that already draws the history asks for what came after it', () => {
    const [, element] = HostWatchFeed.next(HostWatchFeed.start(3), second)
    assert.deepStrictEqual(
      element.metrics.history.map(each => each.at),
      [4],
    )
    assert.deepStrictEqual(HostWatchFeed.whole(HostWatchFeed.hold(first.metrics.history), element)[1], second)
  })
})
