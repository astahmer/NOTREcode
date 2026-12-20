import { type Clause, Clauses } from '@notrecode/kernel/clause'
import { Schema } from 'effect'
import type { EnumCoverage, GuardSpec } from './contracts.ts'

/**
 * Enum coverage (plan 32 §6.10 R1): a clause over a field the operation's output contract closes to a set of values must
 * sort every value as fine or violating. The set is read from the operation's JSON Schema at create and again at every
 * evaluation, so a value the author never sorted is a refusal at create and `unknown` later, never a silent `met`.
 */

type Json = typeof Schema.Json.Type
type JsonObject = { readonly [key: string]: Json }

const isObject = (value: Json | undefined): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

/** `[]` is every element of a list; a number is one element. */
const every = '[]'

/** One form for every path a guard writes: `item.state` under scope `prs.items` and `state` under `each: prs.items` are both `prs.items[].state`. */
const segmentsOf = (input: { readonly path: string; readonly scope: string | undefined; readonly base?: ReadonlyArray<string> }) => {
  const [head = '', ...rest] = input.path.split('.')
  if (input.base !== undefined) return [...input.base, every, ...input.path.split('.')]
  if (head === 'item' && input.scope !== undefined) return [...input.scope.split('.'), every, ...rest]

  return [head, ...rest]
}

const shown = (segments: ReadonlyArray<string>) => segments.join('.').replaceAll(`.${every}`, every)

const valueText = (value: Json) => (typeof value === 'string' ? value : JSON.stringify(value))

/** Every condition path a clause list reads, with the values its `equals` and `in` name. */
interface Use {
  /** The path as the clause wrote it. */
  readonly path: string
  readonly segments: ReadonlyArray<string>
  readonly values: ReadonlyArray<Json>
}

const usesOf = (clauses: ReadonlyArray<Clause>, scope: string | undefined): ReadonlyArray<Use> => {
  const condition = (entry: typeof Clauses.Condition.Type, base?: ReadonlyArray<string>): Use => ({
    path: entry.path,
    segments: segmentsOf({ path: entry.path, scope, ...(base === undefined ? {} : { base }) }),
    values: [...(entry.equals === undefined ? [] : [entry.equals]), ...(entry.in ?? [])],
  })
  // Only a test of the value (`equals`, `in`, `matches`) depends on which values the enum has; `exists` does not.
  const readsValue = (entry: typeof Clauses.Condition.Type) => entry.equals !== undefined || entry.in !== undefined || entry.matches !== undefined
  const simple = (entry: typeof Clauses.Condition.Type | typeof Clauses.AnyOf.Type, base?: ReadonlyArray<string>) =>
    ('any' in entry ? entry.any : [entry]).filter(readsValue).map(each => condition(each, base))

  return clauses.flatMap(clause => {
    if ('each' in clause) return clause.where.flatMap(entry => simple(entry, segmentsOf({ path: clause.each, scope })))
    if ('count' in clause) return (clause.where ?? []).flatMap(entry => simple(entry, segmentsOf({ path: clause.count, scope })))

    return simple(clause)
  })
}

/**
 * What a JSON Schema says the value at a path can be: a closed set, an open value (`type` when the schema names one), or
 * nothing declared there.
 */
type Shape =
  | { readonly _tag: 'Enum'; readonly values: ReadonlyArray<Json> }
  | { readonly _tag: 'Open'; readonly type: string | undefined }
  | { readonly _tag: 'Absent' }

const open: Shape = { _tag: 'Open', type: undefined }
const absent: Shape = { _tag: 'Absent' }

const union = (shapes: ReadonlyArray<Shape>): Shape => {
  const types = new Set(shapes.flatMap(shape => (shape._tag === 'Open' ? [shape.type] : [])))
  if (types.size > 0) return { _tag: 'Open', type: types.size === 1 ? [...types][0] : undefined }
  const values = shapes.flatMap(shape => (shape._tag === 'Enum' ? shape.values : []))

  return shapes.some(shape => shape._tag === 'Enum')
    ? { _tag: 'Enum', values: [...new Map(values.map(value => [JSON.stringify(value), value])).values()] }
    : absent
}

const leaf = (node: JsonObject): Shape => {
  if (Array.isArray(node.enum)) return { _tag: 'Enum', values: node.enum }
  if ('const' in node) return { _tag: 'Enum', values: [node.const ?? null] }

  if (node.type === 'null') return { _tag: 'Enum', values: [null] }

  return { _tag: 'Open', type: typeof node.type === 'string' ? node.type : undefined }
}

/** Walks a JSON Schema document (`$ref` to `#/$defs/…`, `anyOf`, `oneOf`, `properties`, `items`) down `segments`. */
const shapeAt = (input: {
  readonly node: Json | undefined
  readonly definitions: JsonObject
  readonly segments: ReadonlyArray<string>
  readonly depth: number
}): Shape => {
  const { node, definitions, segments } = input
  if (!isObject(node) || input.depth > 64) return open
  const next = (child: Json | undefined, rest: ReadonlyArray<string>) => shapeAt({ node: child, definitions, segments: rest, depth: input.depth + 1 })
  const reference = node.$ref
  if (typeof reference === 'string') return next(definitions[reference.replace('#/$defs/', '')], segments)
  const branches = Array.isArray(node.anyOf) ? node.anyOf : node.oneOf
  if (Array.isArray(branches)) return union(branches.map(branch => next(branch, segments)))
  const [head, ...rest] = segments
  if (head === undefined) return leaf(node)
  if (head === every || /^\d+$/u.test(head)) return node.type === 'array' ? next(node.items, rest) : absent
  const properties = node.properties
  if (isObject(properties) && head in properties) return next(properties[head], rest)
  if (isObject(node.additionalProperties)) return next(node.additionalProperties, rest)

  return node.type === undefined && properties === undefined ? open : absent
}

/** A read's output contract as JSON Schema, keyed by the name the clauses read it under. */
export type OutputSchemas = ReadonlyMap<string, { readonly op: string; readonly document: Json }>

const JsonDocument = Schema.Struct({ schema: Schema.Json, definitions: Schema.Record(Schema.String, Schema.Json) })

/**
 * The output contract an operation declares, as JSON Schema; none when it cannot be rendered as one. A dependent read
 * returns one output per row, so `perRow` makes it a list of them.
 */
const outputDocument = (input: { readonly output: Schema.Top; readonly perRow: boolean }): Json | undefined => {
  try {
    const document = Schema.decodeUnknownOption(JsonDocument)(Schema.toJsonSchemaDocument(input.output))
    if (document._tag === 'None') return undefined

    return input.perRow ? { ...document.value, schema: { type: 'array', items: document.value.schema } } : document.value
  } catch {
    return undefined
  }
}

const enumAt = (schemas: OutputSchemas, segments: ReadonlyArray<string>) => {
  const [name = '', ...rest] = segments
  const read = schemas.get(name)
  if (read === undefined || !isObject(read.document)) return { op: undefined, shape: open }
  const definitions = isObject(read.document.definitions) ? read.document.definitions : {}

  return { op: read.op, shape: shapeAt({ node: read.document.schema, definitions, segments: rest, depth: 0 }) }
}

const coverageKey = (coverage: EnumCoverage, scope: string | undefined) => shown(segmentsOf({ path: coverage.path, scope }))

/**
 * Why the spec's enum coverage does not match the operations' contracts today, or nothing: an enum clause with no
 * coverage, a value it names that the enum lacks, a value sorted twice or not at all, a coverage over a field that is no
 * longer an enum. At create these refuse; at evaluation they are schema drift, and the verdict is `unknown`.
 */
const problems = (input: { readonly spec: GuardSpec; readonly schemas: OutputSchemas }): ReadonlyArray<string> => {
  const { spec, schemas } = input
  const covered = new Map((spec.enumCoverage ?? []).map(coverage => [coverageKey(coverage, spec.scope), coverage]))
  const clauseProblems = usesOf(spec.clauses, spec.scope).flatMap(use => {
    const found = enumAt(schemas, use.segments)
    if (found.shape._tag !== 'Enum') return []
    const members = new Set(found.shape.values.map(value => JSON.stringify(value)))
    const strangers = use.values
      .filter(value => !members.has(JSON.stringify(value)))
      .map(value => `${shown(use.segments)}: ${valueText(value)} is not a value of ${found.op}`)
    const missing = covered.has(shown(use.segments))
      ? []
      : [
          `${shown(use.segments)} is an enum of ${found.op} (${found.shape.values.map(valueText).join(', ')}): sort every value in enumCoverage as fine or violating`,
        ]

    return [...missing, ...strangers]
  })
  const sortingProblems = [...covered].flatMap(([key, coverage]) => {
    const found = enumAt(schemas, segmentsOf({ path: coverage.path, scope: spec.scope }))
    if (found.shape._tag !== 'Enum') return [`enumCoverage ${key} is not an enum field of its read`]
    const fine = new Set(coverage.fine.map(value => JSON.stringify(value)))
    const violating = new Set(coverage.violating.map(value => JSON.stringify(value)))
    const members = found.shape.values.map(value => JSON.stringify(value))

    return [
      ...coverage.fine.filter(value => violating.has(JSON.stringify(value))).map(value => `${key}: ${valueText(value)} is both fine and violating`),
      ...found.shape.values
        .filter(value => !fine.has(JSON.stringify(value)) && !violating.has(JSON.stringify(value)))
        .map(value => `${key}: enumCoverage does not sort ${valueText(value)}`),
      ...[...coverage.fine, ...coverage.violating]
        .filter(value => !members.includes(JSON.stringify(value)))
        .map(value => `${key}: ${valueText(value)} is not a value of ${found.op}`),
    ]
  })

  return [...clauseProblems, ...sortingProblems]
}

/** The words for an open value: a boolean or a number is closed enough that its clause says all there is to say. */
const openWords = (type: string | undefined) => {
  if (type === undefined) return 'any JSON value'
  return type === 'string' ? 'free text' : null
}

/**
 * Plan 32 W4: every field a clause tests by value that the operation's contract leaves open (any JSON, free text) or does
 * not declare at all. No enum coverage can guard it, so the review names it and the person reading decides.
 */
const openFields = (input: { readonly spec: GuardSpec; readonly schemas: OutputSchemas }): ReadonlyArray<string> => {
  const lines = usesOf(input.spec.clauses, input.spec.scope).flatMap(use => {
    const found = enumAt(input.schemas, use.segments)
    if (found.op === undefined) return []
    if (found.shape._tag === 'Absent') return [`${use.path}: ${found.op} does not declare ${shown(use.segments)}, so it may be missing`]
    const words = found.shape._tag === 'Open' ? openWords(found.shape.type) : null

    return words === null ? [] : [`${use.path}: ${found.op} leaves ${shown(use.segments)} open (${words}), so only this clause decides it`]
  })

  return [...new Set(lines)]
}

/** Every value at `segments`, `[]` expanding a list. */
const valuesAt = (value: Json | undefined, segments: ReadonlyArray<string>): ReadonlyArray<Json> => {
  if (value === undefined) return []
  const [head, ...rest] = segments
  if (head === undefined) return [value]
  if (head === every) return Array.isArray(value) ? value.flatMap(element => valuesAt(element, rest)) : []

  return valuesAt(Clauses.readPath(value, head), rest)
}

/** A violating value under a coverage path, read from `root` (`relativeTo` strips the scope prefix for an element). */
const violatingValues = (input: {
  readonly spec: GuardSpec
  readonly root: Json
  readonly relativeTo?: ReadonlyArray<string>
}): ReadonlyArray<{ readonly path: string; readonly value: Json }> => {
  const prefix = input.relativeTo ?? []

  return (input.spec.enumCoverage ?? []).flatMap(coverage => {
    const segments = segmentsOf({ path: coverage.path, scope: input.spec.scope })
    const under = prefix.every((segment, index) => segments[index] === segment)
    if (!under || (prefix.length === 0 && input.spec.scope !== undefined && shown(segments).startsWith(`${input.spec.scope}${every}`))) return []
    const violating = new Set(coverage.violating.map(value => JSON.stringify(value)))

    return valuesAt(input.root, segments.slice(prefix.length))
      .filter(value => violating.has(JSON.stringify(value)))
      .map(value => ({ path: shown(segments), value }))
  })
}

const scopeSegments = (scope: string) => [...scope.split('.'), every]

export class Coverage {
  static readonly isObject = isObject
  static readonly outputDocument = outputDocument
  static readonly problems = problems
  static readonly openFields = openFields
  static readonly violatingValues = violatingValues
  static readonly scopeSegments = scopeSegments
}
