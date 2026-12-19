import type { HostMetrics, HostStatusReading } from './contracts.ts'
import { HostFormat } from './ui/format.ts'

/** The status bar's part of a reading: what its items draw, never the history, processes and threads. */
const statusOf = (metrics: HostMetrics): HostStatusReading => ({
  host: metrics.host,
  cpuPercent: metrics.cpuPercent,
  load: metrics.load,
  memory: metrics.memory,
  disk: metrics.disk,
})

/** The words the items show for a reading; load and totals only fill a tooltip, so they never make news on their own. */
const shownOf = (reading: HostStatusReading) => [
  reading.cpuPercent === null ? null : HostFormat.percent(reading.cpuPercent),
  reading.memory === null ? null : HostFormat.bytes(reading.memory.usedBytes),
  reading.disk === null ? null : HostFormat.bytes(reading.disk.availableBytes),
]

/** Whether two readings draw the same items: the feed sends a reading only when this is false. */
const sameShown = (previous: HostStatusReading, next: HostStatusReading): boolean => {
  const before = shownOf(previous)
  return shownOf(next).every((words, index) => words === before[index])
}

export class HostStatusFeed {
  static readonly statusOf = statusOf
  static readonly sameShown = sameShown
}
