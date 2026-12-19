import { Schema } from 'effect'

/**
 * The one predicate language over JSON (plan 32 §6.4 G2): a trigger's `where`, a plan step's event filter and a guard's
 * clauses all read it. A clause list holds when every clause holds. Read two-valued (`missing: 'fails'`) a missing path
 * fails its test, as a trigger always read it; read three-valued (`missing: 'unknown'`) it is `unknown`, never `false`,
 * so a guard over an incomplete read cannot pass or fail on what it did not see.
 */

type Json = typeof Schema.Json.Type
type JsonObject = { readonly [key: string]: Json }

const isJsonObject = (value: Json | undefined): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

const DurationText = Schema.String.check(
  Schema.makeFilter((text: string) => (readDuration(text) === null ? 'a duration such as "2 hours" or "30 minutes"' : undefined)),
)

/** One test on the value at `path` (a dotted path, `data.state`, `items.0.title`). */
const Condition = Schema.Struct({
  path: Schema.NonEmptyString,
  equals: Schema.optionalKey(Schema.Json),
  in: Schema.optionalKey(Schema.Array(Schema.Json)),
  matches: Schema.optionalKey(Schema.String).annotate({ description: 'A regular expression the value (as text) must match.' }),
  exists: Schema.optionalKey(Schema.Boolean),
  lt: Schema.optionalKey(Schema.Finite).annotate({ description: 'The value is a number below this one.' }),
  gt: Schema.optionalKey(Schema.Finite).annotate({ description: 'The value is a number above this one.' }),
  before: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])).annotate({
    description: 'The value is a time (ISO text or epoch milliseconds) before this one.',
  }),
  olderThan: Schema.optionalKey(DurationText).annotate({
    description: 'The value is a time at least this long before the evaluation time ("2 hours").',
  }),
  not: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Inverts the condition.' }),
})
type Condition = typeof Condition.Type

/** A group of conditions where one holding is enough (`{ any: [{ path: 'data.state', equals: 'failed' }, …] }`). */
const AnyOf = Schema.Struct({ any: Schema.NonEmptyArray(Condition) }).annotate({ description: 'Holds when one of its conditions holds.' })
type AnyOf = typeof AnyOf.Type

const Simple = Schema.Union([Condition, AnyOf])
type Simple = typeof Simple.Type

/** Every element of the list at `each` meets every clause of `where`, read from the element. An empty list holds. */
const Each = Schema.Struct({ each: Schema.NonEmptyString, where: Schema.NonEmptyArray(Simple) }).annotate({
  description: 'Holds when every element of the list at `each` meets every clause of `where` (paths read from the element).',
})
type Each = typeof Each.Type

/** How many elements of the list at `count` meet `where` (all of them without it), compared with `equals`, `lt`, `gt`. */
const Count = Schema.Struct({
  count: Schema.NonEmptyString,
  where: Schema.optionalKey(Schema.Array(Simple)),
  equals: Schema.optionalKey(Schema.Int),
  lt: Schema.optionalKey(Schema.Int),
  gt: Schema.optionalKey(Schema.Int),
}).annotate({ description: 'Counts the elements of the list at `count` that meet `where`, and compares the count.' })
type Count = typeof Count.Type

/** One entry of a clause list: a condition, an `any` group, or a quantifier over a list. Every entry must hold. */
const Clause = Schema.Union([Condition, AnyOf, Each, Count])
export type Clause = typeof Clause.Type

type Status = 'holds' | 'fails' | 'unknown'
export interface ClauseOutcome {
  readonly status: Status
  /** Why it does not hold (the first failure, or what could not be read); null when it holds. */
  readonly reason: string | null
}

interface Reading {
  readonly now: number | undefined
  readonly missing: 'fails' | 'unknown'
}

const holds: ClauseOutcome = { status: 'holds', reason: null }
const fails = (reason: string): ClauseOutcome => ({ status: 'fails', reason })

/** Reads `a.b.0.c` from a JSON value; `undefined` when a segment is missing. */
const readPath = (value: Json, path: string): Json | undefined =>
  path.split('.').reduce<Json | undefined>((current, segment) => {
    if (current === undefined || current === null || typeof current !== 'object') return undefined
    if (isJsonObject(current)) return Object.hasOwn(current, segment) ? current[segment] : undefined
    const index = Number(segment)
    return Array.isArray(current) && Number.isInteger(index) ? current[index] : undefined
  }, value)

const asText = (value: Json | undefined): string => {
  if (value === undefined || value === null) return ''
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/**
 * Structural equality, so key insertion order never decides: `undefined` equals only `undefined` (a missing path is not
 * `null`), arrays match index by index, objects need the same own keys with equal values, primitives use `===`.
 */
const sameJson = (left: Json | undefined, right: Json | undefined): boolean => {
  if (left === undefined || right === undefined) return left === right
  if (Array.isArray(left) || Array.isArray(right))
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => sameJson(item, right[index]))
  if (isJsonObject(left) && isJsonObject(right)) {
    const keys = Object.keys(left)
    return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  }
  return left === right
}

const safeRegExp = (source: string): RegExp | null => {
  try {
    return new RegExp(source, 'u')
  } catch {
    return null
  }
}

const unitMillis = new Map([
  ['millisecond', 1],
  ['second', 1000],
  ['minute', 60_000],
  ['hour', 3_600_000],
  ['day', 86_400_000],
  ['week', 604_800_000],
])

/** `2 hours`, `30 minutes`, `1 day`: a count and a unit, as milliseconds; null for anything else. */
const readDuration = (text: string): number | null => {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(millisecond|second|minute|hour|day|week)s?\s*$/u.exec(text)
  if (match === null) return null
  const unit = unitMillis.get(match[2] ?? '')
  return unit === undefined ? null : Number(match[1]) * unit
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
    ...(condition.equals === undefined ? [] : [`equals: ${asText(condition.equals)}`]),
    ...(condition.in === undefined ? [] : [`in: ${condition.in.map(asText).join(', ')}`]),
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
    if (typeof value !== 'number') return fails(`${path} is ${asText(value) || 'empty'}, not a number`)
    if (condition.lt !== undefined && !(value < condition.lt)) return fails(`${path} is ${value}, not below ${condition.lt}`)
    if (condition.gt !== undefined && !(value > condition.gt)) return fails(`${path} is ${value}, not above ${condition.gt}`)
  }
  if (condition.before === undefined && condition.olderThan === undefined) return holds
  const time = timeOf(value)
  if (time === null) return fails(`${path} is ${asText(value) || 'empty'}, not a time`)
  if (condition.before !== undefined) {
    const limit = timeOf(condition.before)
    if (limit === null || !(time < limit)) return fails(`${path} is ${asText(value)}, not before ${condition.before}`)
  }
  if (condition.olderThan === undefined) return holds
  if (reading.now === undefined) return { status: 'unknown', reason: `${path}: no evaluation time to measure ${condition.olderThan} against` }
  const age = readDuration(condition.olderThan) ?? Number.POSITIVE_INFINITY
  return reading.now - time >= age ? holds : fails(`${path} is ${asText(value)}, not older than ${condition.olderThan}`)
}

const testCondition = (condition: Condition, root: Json, reading: Reading): ClauseOutcome => {
  const value = readPath(root, condition.path)
  const present = value !== undefined && value !== null
  if (condition.exists !== undefined && present !== condition.exists) return fails(`${condition.path} ${condition.exists ? 'is missing' : 'exists'}`)
  if (value === undefined && reading.missing === 'unknown' && hasValueTest(condition)) return { status: 'unknown', reason: `${condition.path} is missing` }
  if (condition.equals !== undefined && !sameJson(value, condition.equals))
    return fails(`${condition.path} is ${asText(value) || 'empty'}, not ${asText(condition.equals)}`)
  if (condition.in !== undefined && !condition.in.some(candidate => sameJson(candidate, value)))
    return fails(`${condition.path} is ${asText(value) || 'empty'}, not one of ${condition.in.map(asText).join(', ')}`)
  if (condition.matches !== undefined) {
    const pattern = safeRegExp(condition.matches)
    if (pattern === null || !pattern.test(asText(value))) return fails(`${condition.path} does not match /${condition.matches}/`)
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
  const list = readPath(root, path)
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

/** Every clause against `value`. `now` is the evaluation time an `olderThan` reads; without it the age is unknown. */
const check = (input: {
  readonly clauses: ReadonlyArray<Clause>
  readonly value: Json
  readonly now?: number
  readonly missing: 'fails' | 'unknown'
}): ClauseOutcome => {
  const reading: Reading = { now: input.now, missing: input.missing }
  return allOutcome(input.clauses.map(clause => clauseOutcome(clause, input.value, reading)))
}

/** Every condition whose regular expression does not compile, so a writer refuses it before it is stored. */
const brokenPatterns = (clauses: ReadonlyArray<Clause>): ReadonlyArray<Condition> => {
  const conditions = (clause: Clause): ReadonlyArray<Condition> => {
    if ('each' in clause || 'count' in clause) return (clause.where ?? []).flatMap(conditions)
    return 'any' in clause ? clause.any : [clause]
  }
  return clauses.flatMap(conditions).filter(condition => condition.matches !== undefined && safeRegExp(condition.matches) === null)
}

export const Clauses = {
  Condition,
  AnyOf,
  Clause,
  check,
  readPath,
  safeRegExp,
  brokenPatterns,
}
