import type { HostProcess, HostProcesses, HostProcessesInput, ProcessScope } from './contracts.ts'
import { processRows, type ProcessReading } from './sampler.ts'

const sorters = {
  cpu: (left, right) => right.cpuPercent - left.cpuPercent || right.memoryBytes - left.memoryBytes,
  memory: (left, right) => right.memoryBytes - left.memoryBytes,
  time: (left, right) => right.cpuTimeMs - left.cpuTimeMs,
  name: (left, right) => left.name.localeCompare(right.name),
  pid: (left, right) => left.pid - right.pid,
} satisfies Record<NonNullable<HostProcessesInput['sort']>, (left: HostProcess, right: HostProcess) => number>

const matches = (row: HostProcess, query: string): boolean => {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  const owner = row.owner === null ? '' : `${row.owner.kind} ${row.owner.label} ${row.owner.thread ?? ''}`
  return `${row.name} ${row.command} ${owner} ${row.pid}`.toLowerCase().includes(needle)
}

/** The `machine.processes` answer a reading gives: filtered, sorted, cut to `limit`; no scope asked takes the setting's. */
export const listProcesses = (reading: ProcessReading, input: HostProcessesInput, defaultScope: ProcessScope): HostProcesses => {
  const scope = input.scope ?? defaultScope
  const rows = processRows(reading).filter(row => (scope !== 'notrecode' || row.owner !== null) && matches(row, input.query ?? ''))
  const sorted = rows.toSorted(sorters[input.sort ?? 'cpu'])
  const listed = { at: reading.at, scope, matched: rows.length, processes: sorted.slice(0, input.limit ?? 200) }
  return reading.unread === undefined ? listed : { ...listed, unavailable: { reason: reading.unread.reason, hint: reading.unread.hint } }
}
