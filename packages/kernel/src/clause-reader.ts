import { Effect, Result, type Schema } from 'effect'
import { type AnyOf, type Clause, Clauses, type Condition, type Count, type Each, type Simple } from './clause.ts'
import { compilePattern, type PatternTest } from './pattern.ts'

/**
 * Tests a clause list against JSON values. The patterns are compiled first, once, so no value can meet a clause whose
 * pattern was never read: with one refused pattern the whole list is `unknown`, whatever `not` or `any` stand around it,
 * and `refused` says why.
 */

type Json = typeof Schema.Json.Type

type Status = 'holds' | 'fails' | 'unknown'
export interface ClauseOutcome {
  readonly status: Status
  /** Why it does not hold (the first failure, or what could not be read); null when it holds. */
  readonly reason: string | null
}

interface Reading {
  readonly now: number | undefined
  readonly missing: 'fails' | 'unknown'
  readonly patterns: ReadonlyMap<string, PatternTest>
}

const holds: ClauseOutcome = { status: 'holds', reason: null }
const fails = (reason: string): ClauseOutcome => ({ status: 'fails', reason })

/**
 * Structural equality, so key insertion order never decides: `undefined` equals only `undefined` (a missing path is not
 * `null`), arrays match index by index, objects need the same own keys with equal values, primitives use `===`.
 */
const sameJson = (left: Json | undefined, right: Json | undefined): boolean => {
  if (left === undefined || right === undefined) return left === right
  if (Array.isArray(left) || Array.isArray(right))
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => sameJson(item, right[index]))
  if (Clauses.isJsonObject(left) && Clauses.isJsonObject(right)) {
    const keys = Object.keys(left)
    return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  }
  return left === right
}

/** A time as epoch milliseconds: a number as is, a text as ISO; null when it is neither. */
const timeOf = (value: Json | undefined): number | null => {
  if (typeof value === 'number') return value
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : parsed
}

/** The tests of one condition, as text for a `not (…) failed` reason. */
const conditionText = (condition: Condition): string => {
  const tests = [
    ...(condition.exists === undefined ? [] : [`exists: ${condition.exists}`]),
    ...(condition.equals === undefined ? [] : [`equals: ${Clauses.asText(condition.equals)}`]),
    ...(condition.in === undefined ? [] : [`in: ${condition.in.map(Clauses.asText).join(', ')}`]),
    ...(condition.matches === undefined ? [] : [`matches: /${condition.matches}/`]),
    ...(condition.lt === undefined ? [] : [`lt: ${condition.lt}`]),
    ...(condition.gt === undefined ? [] : [`gt: ${condition.gt}`]),
    ...(condition.before === undefined ? [] : [`before: ${condition.before}`]),
    ...(condition.olderThan === undefined ? [] : [`olderThan: ${condition.olderThan}`]),
  ]
  return tests.join(', ') || 'holds'
}

const hasValueTest = (condition: Condition): boolean =>
  [condition.equals, condition.in, condition.matches, condition.lt, condition.gt, condition.before, condition.olderThan].some(test => test !== undefined)

/** The comparison tests, after the value is known to be there. */
const compare = (condition: Condition, value: Json | undefined, reading: Reading): ClauseOutcome => {
  const { path } = condition
  if (condition.lt !== undefined || condition.gt !== undefined) {
    if (typeof value !== 'number') return fails(`${path} is ${Clauses.asText(value) || 'empty'}, not a number`)
    if (condition.lt !== undefined && !(value < condition.lt)) return fails(`${path} is ${value}, not below ${condition.lt}`)
    if (condition.gt !== undefined && !(value > condition.gt)) return fails(`${path} is ${value}, not above ${condition.gt}`)
  }
  if (condition.before === undefined && condition.olderThan === undefined) return holds
  const time = timeOf(value)
  if (time === null) return fails(`${path} is ${Clauses.asText(value) || 'empty'}, not a time`)
  if (condition.before !== undefined) {
    const limit = timeOf(condition.before)
    if (limit === null || !(time < limit)) return fails(`${path} is ${Clauses.asText(value)}, not before ${condition.before}`)
  }
  if (condition.olderThan === undefined) return holds
  if (reading.now === undefined) return { status: 'unknown', reason: `${path}: no evaluation time to measure ${condition.olderThan} against` }
  const age = Clauses.readDuration(condition.olderThan) ?? Number.POSITIVE_INFINITY
  return reading.now - time >= age ? holds : fails(`${path} is ${Clauses.asText(value)}, not older than ${condition.olderThan}`)
}

const testCondition = (condition: Condition, root: Json, reading: Reading): ClauseOutcome => {
  const value = Clauses.readPath(root, condition.path)
  const present = value !== undefined && value !== null
  if (condition.exists !== undefined && present !== condition.exists) return fails(`${condition.path} ${condition.exists ? 'is missing' : 'exists'}`)
  if (value === undefined && reading.missing === 'unknown' && hasValueTest(condition)) return { status: 'unknown', reason: `${condition.path} is missing` }
  if (condition.equals !== undefined && !sameJson(value, condition.equals))
    return fails(`${condition.path} is ${Clauses.asText(value) || 'empty'}, not ${Clauses.asText(condition.equals)}`)
  if (condition.in !== undefined && !condition.in.some(candidate => sameJson(candidate, value)))
    return fails(`${condition.path} is ${Clauses.asText(value) || 'empty'}, not one of ${condition.in.map(Clauses.asText).join(', ')}`)
  if (condition.matches !== undefined) {
    if (reading.patterns.get(condition.matches)?.test(Clauses.asText(value)) !== true) return fails(`${condition.path} does not match /${condition.matches}/`)
  }
  return compare(condition, value, reading)
}

/** A two-valued reading turns every `unknown` into a failure at the leaf, so `not` over a missing path still holds. */
const settle = (outcome: ClauseOutcome, reading: Reading): ClauseOutcome =>
  outcome.status === 'unknown' && reading.missing === 'fails' ? fails(outcome.reason ?? 'unknown') : outcome

const conditionOutcome = (condition: Condition, root: Json, reading: Reading): ClauseOutcome => {
  const outcome = settle(testCondition(condition, root, reading), reading)
  if (condition.not !== true || outcome.status === 'unknown') return outcome
  return outcome.status === 'holds' ? fails(`${condition.path}: not (${conditionText(condition)}) failed`) : holds
}

const anyOutcome = (group: AnyOf, root: Json, reading: Reading): ClauseOutcome => {
  const outcomes = group.any.map(condition => conditionOutcome(condition, root, reading))
  if (outcomes.some(outcome => outcome.status === 'holds')) return holds
  const unknown = outcomes.find(outcome => outcome.status === 'unknown')
  if (unknown !== undefined) return unknown
  return fails(`none of: ${outcomes.map(outcome => outcome.reason).join('; ')}`)
}

const simpleOutcome = (clause: Simple, root: Json, reading: Reading): ClauseOutcome =>
  'any' in clause ? anyOutcome(clause, root, reading) : conditionOutcome(clause, root, reading)

/** Every clause must hold: a confirmed failure wins over an unknown, so an unread value never hides a violation. */
const allOutcome = (outcomes: ReadonlyArray<ClauseOutcome>): ClauseOutcome => {
  const failed = outcomes.find(outcome => outcome.status === 'fails')
  if (failed !== undefined) return failed
  return outcomes.find(outcome => outcome.status === 'unknown') ?? holds
}

/** The list at `path`, or the outcome that stands in for it when it is missing or not a list. */
const listAt = (root: Json, path: string, reading: Reading): { readonly list: ReadonlyArray<Json> } | { readonly outcome: ClauseOutcome } => {
  const list = Clauses.readPath(root, path)
  if (list === undefined || list === null) return { outcome: settle({ status: 'unknown', reason: `${path} is missing` }, reading) }
  return Array.isArray(list) ? { list } : { outcome: fails(`${path} is not a list`) }
}

const eachOutcome = (clause: Each, root: Json, reading: Reading): ClauseOutcome => {
  const read = listAt(root, clause.each, reading)
  if ('outcome' in read) return read.outcome
  const outcomes = read.list.map((element, index) => {
    const outcome = allOutcome(clause.where.map(entry => simpleOutcome(entry, element, reading)))
    return outcome.status === 'holds' ? outcome : { status: outcome.status, reason: `${clause.each}.${index}: ${outcome.reason}` }
  })
  return allOutcome(outcomes)
}

/** The comparison of `count` decided over the range the count can take: decided only when both ends agree. */
const countOutcome = (clause: Count, root: Json, reading: Reading): ClauseOutcome => {
  const read = listAt(root, clause.count, reading)
  if ('outcome' in read) return read.outcome
  const where = clause.where ?? []
  const outcomes = read.list.map(element => allOutcome(where.map(entry => simpleOutcome(entry, element, reading))))
  const least = outcomes.filter(outcome => outcome.status === 'holds').length
  const most = least + outcomes.filter(outcome => outcome.status === 'unknown').length
  const meets = (count: number) =>
    (clause.equals === undefined || count === clause.equals) && (clause.lt === undefined || count < clause.lt) && (clause.gt === undefined || count > clause.gt)
  const tests = [
    ...(clause.equals === undefined ? [] : [`equals ${clause.equals}`]),
    ...(clause.lt === undefined ? [] : [`below ${clause.lt}`]),
    ...(clause.gt === undefined ? [] : [`above ${clause.gt}`]),
  ].join(' and ')
  const counted = least === most ? `${least}` : `between ${least} and ${most}`
  if (clause.equals !== undefined && least !== most && clause.equals >= least && clause.equals <= most)
    return { status: 'unknown', reason: `${clause.count}: ${counted} match, not known to be ${tests}` }
  const atLeast = meets(least)
  const atMost = meets(most)
  if (atLeast && atMost) return holds
  if (!atLeast && !atMost) return fails(`${clause.count}: ${counted} match, not ${tests}`)
  return { status: 'unknown', reason: `${clause.count}: ${counted} match, not known to be ${tests}` }
}

const clauseOutcome = (clause: Clause, root: Json, reading: Reading): ClauseOutcome => {
  if ('each' in clause) return eachOutcome(clause, root, reading)
  if ('count' in clause) return countOutcome(clause, root, reading)
  return simpleOutcome(clause, root, reading)
}

/** The first pattern that cannot run: where it stands, and what to write instead. */
interface RefusedClause {
  readonly path: string
  readonly message: string
  readonly hint: string
}

interface Evidence {
  readonly value: Json
  /** The evaluation time an `olderThan` reads; without it the age is unknown. */
  readonly now?: number
  readonly missing: 'fails' | 'unknown'
}

export interface ClauseReader {
  readonly refused: RefusedClause | null
  /** One outcome per clause, in their order. */
  readonly each: (evidence: Evidence) => ReadonlyArray<ClauseOutcome>
  /** The whole list: every clause must hold. */
  readonly check: (evidence: Evidence) => ClauseOutcome
}

const conditionsOf = (clause: Clause): ReadonlyArray<Condition> => {
  if ('each' in clause || 'count' in clause) return (clause.where ?? []).flatMap(conditionsOf)
  return 'any' in clause ? clause.any : [clause]
}

/** Compiles the patterns of `clauses`. A list without one loads no engine. Untraced: a filter runs on every event. */
export const readClauses = Effect.fnUntraced(function* (clauses: ReadonlyArray<Clause>) {
  const wanted = clauses.flatMap(conditionsOf).flatMap(({ path, matches }) => (matches === undefined ? [] : [{ path, matches }]))
  const compiled = yield* Effect.forEach(wanted, ({ path, matches }) =>
    Effect.map(Effect.result(compilePattern(matches)), result => ({ path, matches, result })),
  )
  const patterns = new Map(compiled.flatMap(entry => (Result.isSuccess(entry.result) ? [[entry.matches, entry.result.success] as const] : [])))
  const [refused = null] = compiled.flatMap(({ path, result }) =>
    Result.isFailure(result) ? [{ path, message: result.failure.message, hint: result.failure.hint }] : [],
  )
  const each: ClauseReader['each'] = ({ value, now, missing }) =>
    clauses.map(clause =>
      refused === null
        ? clauseOutcome(clause, value, { now, missing, patterns })
        : { status: 'unknown', reason: `${refused.path}: ${refused.message}. ${refused.hint}` },
    )

  return { refused, each, check: evidence => allOutcome(each(evidence)) } satisfies ClauseReader
})
