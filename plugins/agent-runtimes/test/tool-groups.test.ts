import { assert, describe, it } from '@effect/vitest'
import { ToolProcesses } from '../src/keeper/tool-groups.ts'

/** What `ps -A -o pid=,ppid=,pgid=,lstart=` prints: a CLI (100) with a helper in its group, a tool, and a stranger. */
const listing = `
  100    50   100 Tue Dec 22 10:00:00 2026
  101   100   100 Tue Dec 22 10:00:01 2026
  200   100   200 Tue Dec 22 10:00:05 2026
  201   200   200 Tue Dec 22 10:00:06 2026
  202     1   200 Tue Dec 22 10:00:07 2026
  300     1   300 Tue Dec 22 09:00:00 2026
`

describe('the process groups of a CLI’s tools', () => {
  it('are the groups below the CLI, whole, without its own and without a stranger', () => {
    const tools = ToolProcesses.of(ToolProcesses.parse(listing), 100)
    assert.deepStrictEqual(
      tools.map(row => row.pid),
      [200, 201, 202],
    )
  })

  it('are still there while one noted process runs, also with its start read a second later', () => {
    const noted = ToolProcesses.of(ToolProcesses.parse(listing), 100)
    assert.deepStrictEqual(ToolProcesses.groupsLeft(noted, ToolProcesses.parse('201 1 200 Tue Dec 22 10:00:07 2026')), [200])
  })

  it('are gone once their pids belong to other processes', () => {
    const noted = ToolProcesses.of(ToolProcesses.parse(listing), 100)
    assert.deepStrictEqual(ToolProcesses.groupsLeft(noted, ToolProcesses.parse('200 1 200 Tue Dec 22 12:00:00 2026')), [])
  })
})
