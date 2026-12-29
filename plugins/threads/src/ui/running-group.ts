import { Schema } from 'effect'

/**
 * Whether Running has a row for each working subagent of a folded parent (`subagents`) or leaves them to that parent's
 * own line (`parents`). Its number is the status bar's either way: how many threads work, not how many rows it draws.
 */
export const RunningShows = Schema.Literals(['subagents', 'parents'])
export type RunningShows = typeof RunningShows.Type

/** A thread the list holds: `host` is `''` for one of this server. */
interface Held {
  readonly host: string
  readonly state: string
  readonly inLine: boolean
  readonly pinned: boolean
}

interface HeadingInput {
  /** The rows under the heading. */
  readonly rows: number
  /** The loaded and the unloaded threads of its sections. */
  readonly listed: number
  readonly held: ReadonlyArray<Held>
  /** The status bar's numbers, null while the list shows only a part of the threads. */
  readonly counted: {
    readonly working: number
    readonly inLine: number
    readonly elsewhere: ReadonlyArray<{ readonly name: string; readonly working: number }>
  } | null
}

/** Which subagents the Running group draws, by the reader's choice (Display › Running shows), and what its heading says. */
export class RunningGroup {
  /** Whether a subagent no row draws under its parents gets a row of its own; one that asks for the person always does. */
  static draws(shows: RunningShows, subagent: { readonly working: boolean; readonly underFolded: boolean }): boolean {
    return shows === 'subagents' || !subagent.working || !subagent.underFolded
  }

  /** `count` is the phone card's one number, `words` the heading's; `waits` when nothing under it runs. */
  static heading(input: HeadingInput) {
    const { counted, held } = input
    const atWork = held.filter(thread => thread.state === 'working')
    // Never below the rows held: a count read a moment before a turn started must not say less than the list draws.
    const working = Math.max(atWork.filter(thread => thread.host === '').length, counted?.working ?? 0)
    const inLine = Math.max(held.filter(thread => thread.inLine && thread.state === 'waiting' && thread.host === '').length, counted?.inLine ?? 0)
    // A paired server's work is named beside this server's number, never in it, as in the status bar.
    const elsewhere = new Map((counted?.elsewhere ?? []).map(server => [server.name, server.working]))
    for (const [host, rows] of Map.groupBy(atWork, thread => thread.host)) if (host !== '') elsewhere.set(host, Math.max(rows.length, elsewhere.get(host) ?? 0))
    const workingElsewhere = [...elsewhere.values()].reduce((sum, count) => sum + count, 0)
    // Time alone moves a waiting row out of Running, and no new count comes for that: its rows say how many are left.
    const listed = working + inLine + workingElsewhere === 0 ? input.rows : input.listed
    if (listed === 0) return { count: 0, words: '', waits: true }
    const pinned = atWork.filter(thread => thread.host === '' && thread.pinned).length
    const words = [
      ...(working === 0 ? [] : [String(working - pinned)]),
      ...(pinned === 0 ? [] : [`${pinned} pinned`]),
      ...(inLine === 0 ? [] : [`${inLine} in line`]),
      ...[...elsewhere].flatMap(([name, count]) => (count === 0 ? [] : [`${count} on ${name}`])),
    ].join(' · ')
    return { count: working - pinned || workingElsewhere || listed, words: words === '' ? `${listed} waiting` : words, waits: working + workingElsewhere === 0 }
  }
}
