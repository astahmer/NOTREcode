import { type ClauseOutcome, Clauses } from '@notrecode/kernel/clause'
import { ContentHash } from '@notrecode/kernel/hash'
import type { Schema } from 'effect'
import { type Guard, type GuardStatus, maxResidual } from './contracts.ts'

type Json = typeof Schema.Json.Type

/** One read as the evaluation saw it: its result, or why there is none. `more` names an unread further page. */
export type ReadResult =
  | { readonly as: string; readonly _tag: 'Read'; readonly output: Json; readonly more: boolean; readonly op: string }
  | { readonly as: string; readonly _tag: 'Failed'; readonly reason: string; readonly op: string }

interface Decided {
  readonly status: GuardStatus
  readonly residual: ReadonlyArray<string>
  readonly unresolved: ReadonlyArray<string>
}

const preview = (value: Json | undefined): string => {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
  return text.length > 120 ? `${text.slice(0, 119)}…` : text
}

const bounded = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.length > maxResidual ? [...lines.slice(0, maxResidual - 1), `… and ${lines.length - maxResidual + 1} more`] : lines

const statusOf = (outcome: ClauseOutcome): GuardStatus => {
  if (outcome.status === 'holds') return 'met'
  return outcome.status === 'fails' ? 'unmet' : 'unknown'
}

const reasonsOf = (outcomes: ReadonlyArray<{ readonly label: string; readonly outcome: ClauseOutcome }>, status: ClauseOutcome['status']) =>
  outcomes.filter(entry => entry.outcome.status === status).map(entry => `${entry.label}: ${entry.outcome.reason ?? 'holds'}`)

/** The scope's verdict from every element's outcome, before the reads' completeness is weighed. */
const overItems = (guard: Guard, outcomes: ReadonlyArray<{ readonly label: string; readonly outcome: ClauseOutcome }>): Decided => {
  const failing = reasonsOf(outcomes, 'fails')
  const unknown = reasonsOf(outcomes, 'unknown')
  const holding = outcomes.filter(entry => entry.outcome.status === 'holds').map(entry => `${entry.label}: meets the clauses`)
  const satisfies = guard.satisfies ?? 'all'
  if (satisfies === 'all') {
    if (failing.length > 0) return { status: 'unmet', residual: failing, unresolved: unknown }
    return { status: unknown.length > 0 ? 'unknown' : 'met', residual: [], unresolved: unknown }
  }
  if (satisfies === 'none') {
    if (holding.length > 0) return { status: 'unmet', residual: holding, unresolved: unknown }
    return { status: unknown.length > 0 ? 'unknown' : 'met', residual: [], unresolved: unknown }
  }
  if (holding.length > 0) return { status: 'met', residual: [], unresolved: [] }
  if (unknown.length > 0) return { status: 'unknown', residual: [], unresolved: unknown }

  return { status: 'unmet', residual: failing.length > 0 ? failing : ['no item to meet the clauses'], unresolved: [] }
}

/**
 * The verdict over what the reads returned, at `now` (what `olderThan` measures from). An unfinished read can still
 * show a violation, so it turns only `met` into `unknown` — except under `any`, where one witness is enough.
 */
export const decide = (input: { readonly guard: Guard; readonly reads: ReadonlyArray<ReadResult>; readonly now: number }) => {
  const { guard, reads, now } = input
  const context: Record<string, Json> = Object.fromEntries(reads.flatMap(read => (read._tag === 'Read' ? [[read.as, read.output]] : [])))
  const incomplete = reads.flatMap(read => {
    if (read._tag === 'Failed') return [`${read.as}: ${read.op} failed: ${read.reason}`]
    return read.more ? [`${read.as}: ${read.op} returned a further page`] : []
  })
  const check = (value: Json) => Clauses.check({ clauses: guard.clauses, value, now, missing: 'unknown' })
  const decided = ((): Decided => {
    if (guard.scope === undefined) {
      const outcome = check(context)
      const reason = outcome.reason === null ? [] : [outcome.reason]

      return { status: statusOf(outcome), residual: outcome.status === 'fails' ? reason : [], unresolved: outcome.status === 'unknown' ? reason : [] }
    }
    const items = Clauses.readPath(context, guard.scope)
    if (!Array.isArray(items)) return { status: 'unknown', residual: [], unresolved: [`${guard.scope} is ${items === undefined ? 'missing' : 'not a list'}`] }
    const outcomes = items.map((item: Json, index) => {
      const named = guard.label === undefined ? undefined : Clauses.readPath(item, guard.label)

      return { label: named === undefined ? `#${index} ${preview(item)}` : preview(named), outcome: check({ ...context, item }) }
    })

    return overItems(guard, outcomes)
  })()
  const witnessed = (guard.satisfies ?? 'all') === 'any' && decided.status === 'met'
  const status = decided.status === 'met' && incomplete.length > 0 && !witnessed ? 'unknown' : decided.status

  return {
    guardId: guard.id,
    revision: guard.revision,
    status,
    residual: bounded(decided.residual),
    unresolved: bounded([...incomplete, ...decided.unresolved]),
    evidenceHash: ContentHash.long(JSON.stringify(reads.map(read => (read._tag === 'Read' ? read.output : null)))),
    evaluatedAt: now,
  }
}
