import type { ProcessUse } from '@notrecode/host'
import type { ServerStop, StopCause, StopUse } from './stops-contracts.ts'

/** A collection of memory: when it began, on the clock stops are timed with, and how long it held the thread. */
export interface Collection {
  readonly startMs: number
  readonly ms: number
}

/** Of a stop's time without computing, one wait per this many milliseconds reads as a disk that is slow to answer. */
const millisPerWait = 20

/** What the process did between two readings; collections of memory are heard of later. */
export const useBetween = (before: ProcessUse, after: ProcessUse): StopUse => ({
  cpuMs: Math.round(after.cpuMs - before.cpuMs),
  systemMs: Math.round(after.systemMs - before.systemMs),
  collectMs: 0,
  waits: after.waits - before.waits,
  takenOff: after.takenOff - before.takenOff,
  diskReads: before.diskReads === null || after.diskReads === null ? null : after.diskReads - before.diskReads,
  pageFaults: after.pageFaults - before.pageFaults,
})

/** The time collections took inside a stretch; one that reaches over its edge counts with the part inside. */
export const collectedWithin = (collections: ReadonlyArray<Collection>, from: number, to: number) =>
  collections.reduce((sum, { startMs, ms }) => sum + Math.max(0, Math.min(to, startMs + ms) - Math.max(from, startMs)), 0)

/**
 * Why a stop happened, from what was read around it. macOS counts no disk reads, and an ordinary file read is no page fault,
 * so waits stand for the disk there: 2,000 in a quarter of a second of reading, none in a sleep. They are the whole process's.
 */
export const causeOf = ({ ms, used }: Pick<ServerStop, 'ms' | 'used'>): StopCause | null => {
  if (used === null) return null
  if (used.collectMs * 2 >= ms) return 'memory'
  if (used.cpuMs * 2 >= ms) return 'computing'
  const signs = Math.max(used.waits, used.diskReads ?? 0, used.pageFaults)

  return signs * millisPerWait >= ms - used.cpuMs ? 'disk' : 'waiting'
}
