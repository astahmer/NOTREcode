import { Equal } from 'effect'
import type { HostLimitStatus, HostMetrics, HostProcess, HostProcesses, HostSample, HostWatchReading } from './contracts.ts'

/** One whole reading of a machine, as the server takes it and as the panel draws it. */
export interface WholeReading {
  readonly metrics: HostMetrics
  readonly listed: Pick<HostProcesses, 'scope' | 'matched' | 'processes'>
  readonly limits: ReadonlyArray<HostLimitStatus>
}

/** What one feed has sent: the newest history point, and each row of the last table. */
interface Sent {
  readonly at: number | undefined
  readonly rows: ReadonlyMap<number, HostProcess>
}

/** What a follower holds between two readings. */
interface Held {
  readonly history: ReadonlyArray<HostSample>
  readonly rows: ReadonlyMap<number, HostProcess>
}

const byPid = (rows: ReadonlyArray<HostProcess>): ReadonlyMap<number, HostProcess> => new Map(rows.map(row => [row.pid, row]))

const after = (at: number | undefined, points: ReadonlyArray<HostSample>) => (at === undefined ? points : points.filter(point => point.at > at))

/** Nothing sent yet, to a follower whose history ends at `since`. */
const start = (since: number | undefined): Sent => ({ at: since, rows: new Map() })

/** The next element of a feed: the reading without the points and rows it already sent. */
const next = (sent: Sent, { metrics, listed, limits }: WholeReading): readonly [Sent, HostWatchReading] => [
  { at: metrics.history.at(-1)?.at ?? sent.at, rows: byPid(listed.processes) },
  {
    metrics: { ...metrics, history: after(sent.at, metrics.history) },
    kept: metrics.history.length,
    scope: listed.scope,
    matched: listed.matched,
    pids: listed.processes.map(row => row.pid),
    changed: listed.processes.filter(row => !Equal.equals(sent.rows.get(row.pid), row)),
    limits,
  },
]

/** A follower that already draws `history`. */
const hold = (history: ReadonlyArray<HostSample>): Held => ({ history, rows: new Map() })

/**
 * The whole reading an element stands for. A feed opened again (a new pace, a reconnection) sends every row once more
 * and may repeat points: a point already held is left out, so nothing is drawn twice.
 */
const whole = (held: Held, reading: HostWatchReading): readonly [Held, WholeReading] => {
  const history = [...held.history, ...after(held.history.at(-1)?.at, reading.metrics.history)].slice(-Math.max(1, reading.kept))
  const changed = byPid(reading.changed)
  const processes = reading.pids.flatMap(pid => changed.get(pid) ?? held.rows.get(pid) ?? [])

  return [
    { history, rows: byPid(processes) },
    { metrics: { ...reading.metrics, history }, listed: { scope: reading.scope, matched: reading.matched, processes }, limits: reading.limits },
  ]
}

/** The two ends of `machine.watch`: what the server leaves out of a reading, and how the panel puts it back. */
export class HostWatchFeed {
  static readonly start = start
  static readonly next = next
  static readonly hold = hold
  static readonly whole = whole
}
