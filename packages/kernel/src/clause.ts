import { Schema } from 'effect'

/**
 * The one predicate language over JSON (plan 32 §6.4 G2): a trigger's `where`, a plan step's event filter and a guard's
 * clauses all read it. A clause list holds when every clause holds. Read two-valued (`missing: 'fails'`) a missing path
 * fails its test, as a trigger always read it; read three-valued (`missing: 'unknown'`) it is `unknown`, never `false`,
 * so a guard over an incomplete read cannot pass or fail on what it did not see. This module holds the shapes, which a page
 * loads too; `clause-reader.ts` tests them.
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
  matches: Schema.optionalKey(Schema.String).annotate({
    description:
      'A regular expression any part of the value (as text) must match. A leading (?i) ignores case; looking ahead or behind and repeating an earlier group are refused.',
  }),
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
export type Condition = typeof Condition.Type

/** A group of conditions where one holding is enough (`{ any: [{ path: 'data.state', equals: 'failed' }, …] }`). */
const AnyOf = Schema.Struct({ any: Schema.NonEmptyArray(Condition) }).annotate({ description: 'Holds when one of its conditions holds.' })
export type AnyOf = typeof AnyOf.Type

const Simple = Schema.Union([Condition, AnyOf])
export type Simple = typeof Simple.Type

/** Every element of the list at `each` meets every clause of `where`, read from the element. An empty list holds. */
const Each = Schema.Struct({ each: Schema.NonEmptyString, where: Schema.NonEmptyArray(Simple) }).annotate({
  description: 'Holds when every element of the list at `each` meets every clause of `where` (paths read from the element).',
})
export type Each = typeof Each.Type

/** How many elements of the list at `count` meet `where` (all of them without it), compared with `equals`, `lt`, `gt`. */
const Count = Schema.Struct({
  count: Schema.NonEmptyString,
  where: Schema.optionalKey(Schema.Array(Simple)),
  equals: Schema.optionalKey(Schema.Int),
  lt: Schema.optionalKey(Schema.Int),
  gt: Schema.optionalKey(Schema.Int),
}).annotate({ description: 'Counts the elements of the list at `count` that meet `where`, and compares the count.' })
export type Count = typeof Count.Type

/** One entry of a clause list: a condition, an `any` group, or a quantifier over a list. Every entry must hold. */
const Clause = Schema.Union([Condition, AnyOf, Each, Count])
export type Clause = typeof Clause.Type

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

/** A pattern as people and agents write it: a leading `(?i)`, which JavaScript refuses, ignores case as in other engines. */
const safeRegExp = (source: string): RegExp | null => {
  try {
    return source.startsWith('(?i)') ? new RegExp(source.slice('(?i)'.length), 'iu') : new RegExp(source, 'u')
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

export const Clauses = {
  Condition,
  AnyOf,
  Clause,
  asText,
  isJsonObject,
  readDuration,
  readPath,
  safeRegExp,
}
