import { Clauses } from '@notrecode/kernel/clause'
import type { ClauseOutcome, ClauseReader } from '@notrecode/kernel/clause-reader'
import { ContentHash } from '@notrecode/kernel/hash'
import type { Schema } from 'effect'
import { type Guard, type GuardStatus, maxResidual } from './contracts.ts'
import { Coverage } from './coverage.ts'

type Json = typeof Schema.Json.Type

/** One read as the evaluation saw it: its result, or why there is none. `partial` says why its declaration calls it not whole. */
export type ReadResult =
  | {
      readonly as: string
      readonly _tag: 'Read'
      readonly output: Json
      readonly partial: string | null
      readonly violation: string | null
      readonly op: string
    }
  | { readonly as: string; readonly _tag: 'Failed'; readonly reason: string; readonly op: string }

interface Decided {
  readonly status: GuardStatus
  readonly residual: ReadonlyArray<string>
  readonly unresolved: ReadonlyArray<string>
  /** The status stands whatever items an unfinished read left out: a witness, or a violation more items cannot undo. */
  readonly sure: boolean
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

/** Under `none` an element is fine when the clauses fail on it; otherwise when they hold. */
const accepts = (guard: Guard, outcome: ClauseOutcome) => (guard.satisfies === 'none' ? outcome.status === 'fails' : outcome.status === 'holds')

const contradiction = (label: string, hit: { readonly path: string; readonly value: Json }) =>
  `${label}: the clauses accept it, but ${hit.path} is ${JSON.stringify(hit.value)}, which enumCoverage sorts as violating`

/** The scope's verdict from every element's outcome, before the reads' completeness is weighed. */
const overItems = (guard: Guard, outcomes: ReadonlyArray<{ readonly label: string; readonly outcome: ClauseOutcome }>): Decided => {
  const failing = reasonsOf(outcomes, 'fails')
  const unknown = reasonsOf(outcomes, 'unknown')
  const holding = outcomes.filter(entry => entry.outcome.status === 'holds').map(entry => `${entry.label}: meets the clauses`)
  const satisfies = guard.satisfies ?? 'all'
  if (satisfies === 'all') {
    if (failing.length > 0) return { status: 'unmet', residual: failing, unresolved: unknown, sure: true }
    return { status: unknown.length > 0 ? 'unknown' : 'met', residual: [], unresolved: unknown, sure: false }
  }
  if (satisfies === 'none') {
    if (holding.length > 0) return { status: 'unmet', residual: holding, unresolved: unknown, sure: true }
    return { status: unknown.length > 0 ? 'unknown' : 'met', residual: [], unresolved: unknown, sure: false }
  }
  if (satisfies === 'any') return overCount({ atLeast: 1, holding, failing, unknown })

  return overCount({ atLeast: satisfies.atLeast, atMost: satisfies.atMost, holding, failing, unknown })
}

/** `any` and a count: met once enough hold, unmet once too many do or too few could; an open bound is not yet sure. */
const overCount = (input: {
  readonly atLeast?: number | undefined
  readonly atMost?: number | undefined
  readonly holding: ReadonlyArray<string>
  readonly failing: ReadonlyArray<string>
  readonly unknown: ReadonlyArray<string>
}): Decided => {
  const least = input.atLeast ?? 0
  const most = input.atMost ?? Number.POSITIVE_INFINITY
  const held = input.holding.length
  const possible = held + input.unknown.length
  if (held > most) return { status: 'unmet', residual: [...input.holding, `${held} items meet the clauses, more than ${most}`], unresolved: [], sure: true }
  if (possible < least)
    return {
      status: 'unmet',
      residual: [...input.failing.slice(0, 5), `${held} item(s) meet the clauses, fewer than ${least}`],
      unresolved: input.unknown,
      sure: false,
    }
  if (held >= least && possible <= most) return { status: 'met', residual: [], unresolved: [], sure: input.atMost === undefined }

  return { status: 'unknown', residual: [], unresolved: input.unknown, sure: false }
}

const contextOf = (reads: ReadonlyArray<ReadResult>): Record<string, Json> =>
  Object.fromEntries(reads.flatMap(read => (read._tag === 'Read' ? [[read.as, read.output]] : [])))

const labelOf = (input: { readonly guard: Guard; readonly item: Json; readonly index: number }) => {
  const named = input.guard.label === undefined ? undefined : Clauses.readPath(input.item, input.guard.label)

  return named === undefined ? `#${input.index} ${preview(input.item)}` : preview(named)
}

const flipped = (outcome: ClauseOutcome): ClauseOutcome => {
  if (outcome.status === 'unknown') return outcome

  return outcome.status === 'holds' ? { status: 'fails', reason: 'flipped' } : { status: 'holds', reason: null }
}

/** The first item whose outcome, turned over, changes the verdict over the items: the one a reviewer should look at. */
const boundaryOf = (guard: Guard, outcomes: ReadonlyArray<{ readonly label: string; readonly outcome: ClauseOutcome }>) => {
  const status = overItems(guard, outcomes).status
  const found = outcomes
    .map((entry, index) => ({ entry, turned: overItems(guard, outcomes.with(index, { ...entry, outcome: flipped(entry.outcome) })).status }))
    .find(candidate => candidate.turned !== status)
  if (found === undefined) return null
  if (accepts(guard, found.entry.outcome)) return `${found.entry.label}: passing, it keeps the guard ${status}; failing, the guard is ${found.turned}`

  return `${found.entry.label}: alone it makes the guard ${status}; passing, the guard is ${found.turned}`
}

/**
 * How the clauses met the evidence (plan 32 C3 review): per top-level clause, how many items it held, failed or could
 * not decide on; two items the guard accepts; and the one item that alone decides the verdict. Without a scope the one
 * read result is the only item.
 */
/** Bumped when the same reads could judge differently: a memo kept under an older evaluator is never recalled. */
export const evaluatorVersion = 2

export const itemReview = (input: {
  readonly guard: Guard
  /** The guard's clauses, their patterns compiled. */
  readonly clauses: ClauseReader
  readonly reads: ReadonlyArray<ReadResult>
  readonly now: number
  readonly clauseWords: ReadonlyArray<string>
}) => {
  const { guard, clauses, now } = input
  const context = contextOf(input.reads)
  const listed = guard.scope === undefined ? undefined : Clauses.readPath(context, guard.scope)
  const items: ReadonlyArray<Json> = Array.isArray(listed) ? listed : []
  const values = guard.scope === undefined ? [context] : items.map(item => ({ ...context, item }))
  const perValue = values.map(value => clauses.each({ value, now, missing: 'unknown' }))
  const hits = guard.clauses.map((_clause, index) => {
    const statuses = perValue.map(outcomes => outcomes[index]?.status)

    return {
      clause: input.clauseWords[index] ?? '',
      holds: statuses.filter(status => status === 'holds').length,
      fails: statuses.filter(status => status === 'fails').length,
      unknown: statuses.filter(status => status === 'unknown').length,
    }
  })
  if (guard.scope === undefined || !Array.isArray(listed)) return { hits, passing: [], boundary: null }
  const outcomes = listed.map((item: Json, index) => ({
    label: labelOf({ guard, item, index }),
    outcome: clauses.check({ value: { ...context, item }, now, missing: 'unknown' }),
  }))

  return {
    hits,
    passing: outcomes
      .filter(entry => accepts(guard, entry.outcome))
      .slice(0, 2)
      .map(entry => entry.label),
    boundary: boundaryOf(guard, outcomes),
  }
}

/**
 * The verdict over what the reads returned, at `now` (what `olderThan` measures from). An unfinished read can still
 * show a violation, so it turns only `met` into `unknown` — except under `any`, where one witness is enough.
 */
export const decide = (input: {
  readonly guard: Guard
  /** The guard's clauses, their patterns compiled. */
  readonly clauses: ClauseReader
  readonly reads: ReadonlyArray<ReadResult>
  /** Where the operations' contracts no longer match the guard's enum coverage: the verdict cannot be `met`. */
  readonly drift: ReadonlyArray<string>
  readonly now: number
}) => {
  const { guard, clauses, reads, now } = input
  const context = contextOf(reads)
  const incomplete = reads.flatMap(read => {
    if (read._tag === 'Failed') return [`${read.as}: ${read.op} failed: ${read.reason}`]
    return read.partial === null ? [] : [`${read.as}: ${read.op} ${read.partial}`]
  })
  const check = (value: Json) => clauses.check({ value, now, missing: 'unknown' })
  const decided = ((): Decided & { readonly contradictions: ReadonlyArray<string> } => {
    // A pattern that cannot run decides nothing, not even over an empty list: the guard is never met on it.
    if (clauses.refused !== null) {
      const { path, message, hint } = clauses.refused

      return { status: 'unknown', residual: [], unresolved: [`${path}: ${message}. ${hint}`], sure: false, contradictions: [] }
    }
    if (guard.scope === undefined) {
      const outcome = check(context)
      const reason = outcome.reason === null ? [] : [outcome.reason]

      return {
        status: statusOf(outcome),
        residual: outcome.status === 'fails' ? reason : [],
        unresolved: outcome.status === 'unknown' ? reason : [],
        sure: outcome.status === 'fails',
        contradictions: [],
      }
    }
    const scope = Coverage.scopeSegments(guard.scope)
    const items = Clauses.readPath(context, guard.scope)
    if (!Array.isArray(items))
      return {
        status: 'unknown',
        residual: [],
        unresolved: [`${guard.scope} is ${items === undefined ? 'missing' : 'not a list'}`],
        sure: false,
        contradictions: [],
      }
    const outcomes = items.map((item: Json, index) => ({ item, label: labelOf({ guard, item, index }), outcome: check({ ...context, item }) }))
    const contradictions = outcomes
      .filter(entry => accepts(guard, entry.outcome))
      .flatMap(entry => Coverage.violatingValues({ spec: guard, root: entry.item, relativeTo: scope }).map(hit => contradiction(entry.label, hit)))

    return { ...overItems(guard, outcomes), contradictions }
  })()
  const contradictions = [
    ...decided.contradictions,
    ...(decided.status === 'met' ? Coverage.violatingValues({ spec: guard, root: context }).map(hit => contradiction('the guard', hit)) : []),
  ]
  const violations = reads.flatMap(read => (read._tag === 'Read' && read.violation !== null ? [read.violation] : []))
  const blocked = decided.status === 'met' && [...input.drift, ...contradictions].length > 0
  const unsettled = decided.status !== 'unknown' && incomplete.length > 0 && !decided.sure
  const held = blocked || unsettled ? 'unknown' : decided.status
  const status = violations.length > 0 ? 'unmet' : held
  const shortfall = held === 'unknown' && decided.status === 'unmet' ? decided.residual : []

  return {
    guardId: guard.id,
    revision: guard.revision,
    status,
    residual: bounded([...violations, ...(shortfall.length > 0 ? [] : decided.residual)]),
    unresolved: bounded([...input.drift, ...contradictions, ...incomplete, ...shortfall, ...decided.unresolved]),
    evidenceHash: ContentHash.long(JSON.stringify(reads.map(read => (read._tag === 'Read' ? read.output : null)))),
    evaluatedAt: now,
  }
}
