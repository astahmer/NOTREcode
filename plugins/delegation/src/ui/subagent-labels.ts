import { TextKit } from '@notrecode/runtime-contracts/text'
import type { TurnChild } from '../contracts.ts'

/**
 * A model as a row names it: the name without its runtime prefix (`claude-code/claude-opus-5-5` reads `claude-opus-5-5`),
 * since the provider's mark beside it already says whose it is.
 */
const shortModel = (model: string): string => model.slice(model.lastIndexOf('/') + 1)

type Times = Pick<TurnChild, 'startedAt' | 'finishedAt' | 'stateSince'> & Partial<Pick<TurnChild, 'source'>>
type Steps = Pick<TurnChild, 'startedAt' | 'stateSince' | 'lastStepAt' | 'source' | 'steps'>

/**
 * Since when a live subagent works, or waits; null when nothing says it (orchestrator, 2026-12-25), never its first start
 * instead. A CLI subagent works from its start.
 */
const since = (row: Times): number | null => row.stateSince ?? (row.source === 'notrecode' ? null : row.startedAt)

/**
 * The time at a row's right edge (owner 2026-12-24: "36h 57m" beside a turn minutes old read as stuck): how long a live
 * subagent has worked, or waited (`''` when that is not known), and how long a settled one took in all.
 */
const elapsed = (row: Times, now: number): string => {
  const from = row.finishedAt === null ? since(row) : row.startedAt
  if (from === null) return ''
  const took = (row.finishedAt ?? now) - from
  return took < 1_000 ? '<1s' : TextKit.elapsed({ since: 0, now: took })
}

/** A length of time in its one largest unit: `45s`, `14m`, `3h`, `2d`. */
const coarse = (millis: number): string => {
  const seconds = Math.floor(Math.max(0, millis) / 1_000)
  if (seconds < 60) return `${String(seconds)}s`
  if (seconds < 3_600) return `${String(Math.floor(seconds / 60))}m`
  if (seconds < 86_400) return `${String(Math.floor(seconds / 3_600))}h`
  return `${String(Math.floor(seconds / 86_400))}d`
}

/**
 * When a live subagent last did something: its newest step, or the start of its present turn or wait when that is newer.
 * Null when nothing says it, never its first start instead.
 */
const lastStep = (row: Steps): number | null => {
  const known = [row.lastStepAt, row.stateSince, ...(row.source === 'cli' ? [row.startedAt, ...row.steps.map(step => step.at)] : [])]
  return known.reduce<number | null>((newest, at) => (at === undefined ? newest : Math.max(newest ?? at, at)), null)
}

/**
 * A live subagent's two times (owner 2026-12-25): how long it has existed, then how long ago its last step was, which is
 * what tells a stuck one from a slow one. `lead` is what a narrow row leaves out; the opened row says `whole` there.
 */
const liveTimes = (row: Steps, now: number) => {
  const total = `${coarse(now - row.startedAt)} in all`
  const at = lastStep(row)
  if (at === null) return { lead: '', last: total, whole: total }
  const last = TextKit.age({ now, at, style: 'detail' })
  return { lead: `${total} · last step `, last, whole: `${total} · last step ${last}` }
}

/**
 * The tab a row opens (owner 2026-12-14): its thread, a delegation's or the one a CLI subagent is mirrored into, as any
 * other thread opens, so a second press focuses the tab already open. Null for a row with no thread of its own.
 */
const panelOf = (row: Pick<TurnChild, 'threadId'>) => (row.threadId === null ? null : { kind: 'thread', params: { threadId: row.threadId } })

export class SubagentLabels {
  static readonly shortModel = shortModel
  static readonly since = since
  static readonly elapsed = elapsed
  static readonly lastStep = lastStep
  static readonly liveTimes = liveTimes
  static readonly panelOf = panelOf
}
