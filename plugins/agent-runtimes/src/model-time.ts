import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import type { ModelTimeTotal } from '@notrecode/agent-runtime-contracts/turn'

type UsageTime = Extract<ExternalEvent, { readonly _tag: 'Usage' }>['time']

/**
 * How long the model worked for the output tokens of one usage row, the time tools ran left out: what a speed divides by.
 * A turn's wall time holds its tools, so a turn that wrote for 2 s and ran tests for 20 s read ten times too slow.
 *
 * Claude Code reports its model requests' time as a running total of its process, its subagents' requests included, as
 * their tokens are. The difference to the previous total is the row's, but only when that total is the same process's:
 * the output tokens it had then must be the ones this result started from. Codex reports no time and says when each tool
 * started and ended instead: the row's time is the wall time while no tool ran. What cannot be told apart is `undefined`.
 */
export class ModelTime {
  /** The process's latest running total, which the next turn on it goes on from. */
  total: ModelTimeTotal | undefined
  private startedAt: number
  private readonly running = new Set<string>()
  /** When the tools running now began to run, side by side or not. */
  private busySince = 0
  private busyMs = 0
  private unclear = false

  constructor(options: { readonly startedAt: number; readonly total?: ModelTimeTotal | undefined }) {
    this.startedAt = options.startedAt
    this.total = options.total
  }

  /** Follows the events that move the clock; every other one says nothing about it. */
  see(event: ExternalEvent, at: number): void {
    // The process answers from here: its launch, and a wait for an account before it, are not the model's time.
    if (event._tag === 'Session') this.restart(at)
    if (event._tag === 'Subagent') this.unclear = true
    if (event._tag !== 'ToolClock') return
    if (event.running) {
      if (this.running.size === 0) this.busySince = at
      this.running.add(event.callId)
      return
    }
    // It ran for a time nobody announced.
    if (!this.running.delete(event.callId)) this.unclear = true
    else if (this.running.size === 0) this.busyMs += at - this.busySince
  }

  /** Lines read back after a restart carry no time of their own. */
  lose(): void {
    this.unclear = true
  }

  /** The time of the row a usage event closes, `outputTokens` being what the row adds; the next row starts at `at`. */
  take(row: { readonly time: UsageTime; readonly outputTokens: number; readonly at: number }): number | undefined {
    const wall = this.wall(row.at)
    this.startedAt = row.at
    this.busySince = row.at
    this.busyMs = 0
    this.unclear = false
    if (row.time === undefined) return undefined
    if (row.time._tag === 'ToolsMarked') return wall
    const before = row.time.outputTokens - row.outputTokens
    // Nothing before this row: the process just started.
    const base = before === 0 ? 0 : this.total?.outputTokens === before ? this.total.ms : undefined
    this.total = { ms: row.time.ms, outputTokens: row.time.outputTokens }
    return base === undefined || row.time.ms <= base ? undefined : row.time.ms - base
  }

  private restart(at: number): void {
    this.startedAt = at
    this.running.clear()
    this.busyMs = 0
    this.unclear = false
  }

  private wall(at: number): number | undefined {
    const busy = this.busyMs + (this.running.size === 0 ? 0 : at - this.busySince)
    const worked = at - this.startedAt - busy
    return this.unclear || worked <= 0 ? undefined : worked
  }
}
