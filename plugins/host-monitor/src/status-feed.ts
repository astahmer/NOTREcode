import type { HostStatusReading } from './contracts.ts'
import { HostFormat } from './ui/format.ts'

/** The words the items show for a reading; load and totals only fill a tooltip, so they never make news on their own. Why a value is missing does. */
const shownOf = (reading: HostStatusReading) => [
  reading.cpuPercent === null ? null : HostFormat.percent(reading.cpuPercent),
  reading.memory === null ? null : HostFormat.bytes(reading.memory.usedBytes),
  reading.disk === null ? null : HostFormat.bytes(reading.disk.availableBytes),
  (reading.unavailable ?? [])
    .map(failure => `${failure.probe}: ${failure.reason}`)
    .sort()
    .join('\n'),
]

/** Whether two readings draw the same items: the feed sends a reading only when this is false. */
const sameShown = (previous: HostStatusReading, next: HostStatusReading): boolean => {
  const before = shownOf(previous)
  return shownOf(next).every((words, index) => words === before[index])
}

export class HostStatusFeed {
  static readonly sameShown = sameShown
}
