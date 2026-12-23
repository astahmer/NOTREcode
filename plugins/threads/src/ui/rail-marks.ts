import { TurnScope } from './turn-scope.ts'
import { turnRowId } from '@notrecode/web-plugin/turn-list'
import { Schema } from 'effect'
import { scopedId } from '@notrecode/web-plugin/id-scope'
import type { TurnSummary } from '../contracts.ts'
import { RailTurns } from './rail-buckets.ts'

/**
 * What the rail draws, as data. It lives apart from `turn-rail-component.ts` because the thread panel computes the marks
 * while the component that draws them loads with its own chunk: a static import of the component would pull it into the page.
 */

export const RailMark = Schema.Struct({
  /** The oldest turn of the mark, as a row id (`turnRowId`, scoped to its panel): what a press lands on. */
  elementId: Schema.String,
  /** The same turn's place in the thread: what the panel reads around when the page does not hold it. */
  seq: Schema.Number,
  /** The mark's own identity and the day it starts on (`2026-12-22`). */
  key: Schema.String,
  day: Schema.String,
  /** The oldest turn's time (ms since the epoch), and the newest one's. */
  at: Schema.Number,
  to: Schema.Number,
  /** How many turns the mark holds: `1` while the thread fits the rail. */
  turns: Schema.Number,
  title: Schema.String,
  preview: Schema.String,
  /** What the turn did, in DSH's words: `Edited files`, `Ran commands`, `Used tools`, `Answered`, `Error`. */
  kind: Schema.String,
  changed: Schema.Boolean,
  failed: Schema.Boolean,
  question: Schema.Boolean,
})
export type RailMark = typeof RailMark.Type

/** The turns a scope keeps: a question, a failure, an edit, every turn, or a person's messages only. */
const matches = (turn: TurnSummary, scope: TurnScope) => {
  switch (scope) {
    case 'all':
    case 'users':
      return true
    case 'questions':
      return turn.question
    case 'errors':
      return turn.failed
    case 'edits':
      return turn.state === 'edited'
  }
}

/**
 * What the rail draws: the turns a scope keeps, grouped by time, and the turn's own row and message so a press can land on
 * it. `failedLatest` marks the newest turn when the run that answered it failed (`model.runControl`), which the turns read
 * cannot know.
 */
export const railMarksOf = (input: {
  readonly turns: ReadonlyArray<TurnSummary>
  readonly scope: TurnScope
  readonly failedLatest: boolean
}): ReadonlyArray<RailMark> => {
  const kept = input.turns.filter(turn => matches(turn, input.scope))
  const last = kept.at(-1)
  const turns = input.failedLatest && last !== undefined ? [...kept.slice(0, -1), { ...last, failed: true }] : kept
  return RailTurns.groupsOf(turns).map(group => ({
    elementId: scopedId(turnRowId(group.first.seq)),
    seq: group.first.seq,
    key: group.key,
    day: group.day,
    at: group.first.at,
    to: group.to,
    turns: group.turns,
    title: group.first.label,
    preview: group.first.preview,
    kind: RailTurns.kindOf(group.first),
    changed: group.changed,
    failed: group.failed,
    question: group.first.question,
  }))
}

/** The turns each scope keeps, for the filter's counts: the whole thread's, not the loaded page's. */
export const railCountsOf = (turns: ReadonlyArray<TurnSummary>): ReadonlyArray<{ readonly scope: TurnScope; readonly count: number }> =>
  TurnScope.literals.map(scope => ({ scope, count: turns.filter(turn => matches(turn, scope)).length }))
