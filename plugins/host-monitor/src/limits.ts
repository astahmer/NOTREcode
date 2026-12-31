import { SpawnLimits, type ResolvedCommandLimit } from '@notrecode/processes/limits'
import type { HostLimitStatus, HostProcess } from './contracts.ts'

/**
 * The configured per-command limits against one reading's attributed processes: a process no notrecode owner started
 * is left out (unknown, not counted), matching processes are ordered by pid so the oldest stay and the newer ones are
 * the surplus `machine.endSurplus` can end. An agent past the limit is counted and left alone: it may be working.
 */
export const surplusOf = (input: {
  readonly rows: ReadonlyArray<HostProcess>
  /** The pids an agent runs in, or under. */
  readonly agents: ReadonlySet<number>
  readonly limits: ReadonlyArray<ResolvedCommandLimit>
}): ReadonlyArray<HostLimitStatus> =>
  input.limits.map(limit => {
    const matching = input.rows
      .filter(row => row.owner !== null && SpawnLimits.match(row.command, [limit]) !== undefined)
      .toSorted((left, right) => left.pid - right.pid)
    const past = matching.slice(limit.max)

    return {
      command: limit.command,
      max: limit.max,
      running: matching.length,
      surplus: past.filter(row => !input.agents.has(row.pid)),
      leftAlone: past.filter(row => input.agents.has(row.pid)),
    }
  })
