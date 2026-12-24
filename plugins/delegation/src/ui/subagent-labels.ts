import { TextKit } from '@notrecode/runtime-contracts/text'
import type { TurnChild } from '../contracts.ts'

/**
 * A model as a row names it: the name without its runtime prefix (`claude-code/claude-opus-5-5` reads `claude-opus-5-5`),
 * since the provider's mark beside it already says whose it is.
 */
const shortModel = (model: string): string => model.slice(model.lastIndexOf('/') + 1)

type Times = Pick<TurnChild, 'startedAt' | 'finishedAt' | 'stateSince'>

/** Since when a live subagent works, or waits. */
const since = (row: Times): number => row.stateSince ?? row.startedAt

/**
 * The time at a row's right edge (owner 2026-12-24: "36h 57m" beside a turn minutes old read as stuck): how long a live
 * subagent has worked, or waited, and how long a settled one took in all.
 */
const elapsed = (row: Times, now: number): string => {
  const took = row.finishedAt === null ? now - since(row) : row.finishedAt - row.startedAt
  return took < 1_000 ? '<1s' : TextKit.elapsed({ since: 0, now: took })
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
  static readonly panelOf = panelOf
}
