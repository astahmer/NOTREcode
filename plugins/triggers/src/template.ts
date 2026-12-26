import { Clauses } from '@notrecode/kernel/clause'
import { readClauses } from '@notrecode/kernel/clause-reader'
import { Effect, Record, type Schema } from 'effect'
import type { WhereClause } from './contracts.ts'

export type Json = typeof Schema.Json.Type
type JsonObject = { readonly [key: string]: Json }

/** `Array.isArray` does not narrow readonly arrays out of `Json`; this does. */
const isJsonObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The value as an object, or `{}` (a cursor or a payload read loosely). */
const objectOf = (value: Json | undefined | null): JsonObject => (value !== undefined && isJsonObject(value) ? value : {})

/** One field of an object value, or null. */
const fieldOf = (value: Json | undefined | null, key: string): Json => objectOf(value)[key] ?? null

const readPath = Clauses.readPath

const asText = (value: Json | undefined): string => (value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value))

const whole = /^\{\{\s*([\w.-]+)\s*\}\}$/
const inline = /\{\{\s*([\w.-]+)\s*\}\}/g

/** `{{path}}` in every string of a JSON value; a string that is exactly one placeholder keeps the value's JSON type. */
const render = (template: Json, context: Json): Json => {
  if (typeof template === 'string') {
    const exact = whole.exec(template)
    if (exact !== null) return readPath(context, exact[1] ?? '') ?? null
    return template.replace(inline, (_, path: string) => asText(readPath(context, path)))
  }
  if (Array.isArray(template)) return template.map(item => render(item, context))
  if (isJsonObject(template)) return Record.map(template, value => render(value, context))
  return template
}

const renderText = (template: string, context: Json): string => {
  const rendered = render(template, context)
  return typeof rendered === 'string' ? rendered : asText(rendered)
}

/** Whether every clause held, and the first one that did not. */
interface ClauseCheck {
  readonly ok: boolean
  readonly failed: string | null
}

/**
 * Every entry must hold; the first failure says why. A trigger reads two-valued: a missing path fails its test, and a
 * pattern that cannot run holds for no event, also under `not`. `now` is what an `olderThan` measures from.
 */
const matchesAll = (clauses: ReadonlyArray<WhereClause>, event: Json, now?: number): Effect.Effect<ClauseCheck> =>
  Effect.map(readClauses(clauses), reader => {
    const outcome = reader.check({ value: event, missing: 'fails', ...(now === undefined ? {} : { now }) })
    return { ok: outcome.status === 'holds', failed: outcome.reason }
  })

/**
 * The object with only the fields that hold a value. An operation input declares its optional keys `optionalKey`, which
 * admits an absent key and refuses one holding `undefined`, so a payload built from optional flags drops them here.
 */
const present = (fields: Record.ReadonlyRecord<string, Json | undefined>): Json => Record.filter(fields, (value): value is Json => value !== undefined)

/** Keeps history rows bounded: a JSON value larger than `maxChars` is replaced by a clipped text preview. */
const bounded = (value: Json, maxChars = 4_000): Json => {
  const text = JSON.stringify(value)
  if (text === undefined || text.length <= maxChars) return value
  return { truncated: true, preview: text.slice(0, maxChars) }
}

/** Every `{{path}}` a JSON template reads, whole placeholders and inline ones alike. */
const templatePaths = (template: Json): ReadonlyArray<string> => {
  if (typeof template === 'string') return [...template.matchAll(new RegExp(inline.source, 'g'))].map(match => match[1] ?? '')
  if (Array.isArray(template)) return template.flatMap(templatePaths)
  if (isJsonObject(template)) return Object.values(template).flatMap(templatePaths)
  return []
}

/** The `event.…` paths templates read, deduplicated and sorted: what a fire renders out of its event. */
const eventPaths = (templates: ReadonlyArray<Json>): ReadonlyArray<string> =>
  [...new Set(templates.flatMap(template => templatePaths(template).filter(path => path === 'event' || path.startsWith('event.'))))].toSorted()

/** The `event.…` paths a fire cannot render because the event carries no such field. */
const missingEventPaths = (templates: ReadonlyArray<Json>, event: Json): ReadonlyArray<string> =>
  eventPaths(templates).filter(path => path !== 'event' && readPath({ event }, path) === undefined)

const annotationKeys = new Set(['$schema', 'dialect', 'definitions', 'title', 'description', 'examples', 'default', 'deprecated', 'readOnly', 'writeOnly'])

/** The root node of a JSON Schema document: Effect's `toJsonSchemaDocument` wraps it under `schema`. */
const schemaRoot = (document: Json): Json => (isJsonObject(document) && document['schema'] !== undefined ? document['schema'] : document)

const schemaDefinitions = (document: Json): JsonObject => (isJsonObject(document) && isJsonObject(document['definitions']) ? document['definitions'] : {})

const branchesOf = (schema: JsonObject, key: string): ReadonlyArray<Json> => {
  const found = schema[key]
  return Array.isArray(found) ? found : []
}

/** Follows a `$ref` into the document's definitions; an unresolved one becomes `{}`, which names nothing to refuse. */
const resolveSchema = (node: Json, definitions: JsonObject): Json => {
  let current = node
  for (let hop = 0; hop < 8; hop += 1) {
    if (!isJsonObject(current)) return current
    const reference = current['$ref']
    if (typeof reference !== 'string') return current
    current = definitions[reference.slice(reference.lastIndexOf('/') + 1)] ?? {}
  }
  return current
}

/**
 * Whether a schema node names `segments` under it. A node with no field and no item (`{}`, what `Schema.Json` becomes)
 * admits any value; a declared object names its properties, because Effect writes `additionalProperties: true` on every
 * struct as an annotation rather than as a promise about unknown keys.
 */
const admitsSchema = (node: Json, segments: ReadonlyArray<string>, definitions: JsonObject): boolean => {
  const head = segments[0]
  if (head === undefined) return true
  const schema = resolveSchema(node, definitions)
  if (!isJsonObject(schema)) return false
  const rest = segments.slice(1)
  const union = [...branchesOf(schema, 'anyOf'), ...branchesOf(schema, 'oneOf')]
  if (union.length > 0) return union.some(branch => admitsSchema(branch, segments, definitions))
  const conjunction = branchesOf(schema, 'allOf')
  if (conjunction.length > 0) return conjunction.every(branch => admitsSchema(branch, segments, definitions))
  const properties = isJsonObject(schema['properties']) ? schema['properties'] : undefined
  if (properties !== undefined) return Object.hasOwn(properties, head) && admitsSchema(properties[head] ?? null, rest, definitions)
  const prefixItems = Array.isArray(schema['prefixItems']) ? schema['prefixItems'] : []
  const items = schema['items']
  const index = Number(head)
  if (Number.isInteger(index) && index >= 0)
    return prefixItems[index] !== undefined
      ? admitsSchema(prefixItems[index] ?? null, rest, definitions)
      : items === undefined || admitsSchema(items, rest, definitions)
  // A Record (`{ type: 'object' }` with no properties) names no key: any of them may exist.
  if (schema['type'] === 'object') return true
  return Object.keys(schema).every(key => annotationKeys.has(key))
}

/** Whether a source's declared `event.data` payload admits a template path (`event.data.threadId`). */
const admitsEventPath = (document: Json, path: string): boolean => {
  const segments = path.split('.')
  if (segments[0] !== 'event') return true
  const head = segments[1]
  if (head === undefined) return true
  if (head === 'data') return admitsSchema(schemaRoot(document), segments.slice(2), schemaDefinitions(document))
  return head === 'key' || head === 'subject' || head === 'summary'
}

/** The `event.…` paths templates read that a source's declared payload does not name; none when it declares no payload. */
const unknownEventPaths = (templates: ReadonlyArray<Json>, document: Json | null): ReadonlyArray<string> =>
  document === null ? [] : eventPaths(templates).filter(path => !admitsEventPath(document, path))

const childrenOfSchema = (node: Json, prefix: string, definitions: JsonObject, depth: number): ReadonlyArray<string> => {
  if (depth > 2) return []
  const schema = resolveSchema(node, definitions)
  if (!isJsonObject(schema)) return []
  const union = [...branchesOf(schema, 'anyOf'), ...branchesOf(schema, 'oneOf')]
  if (union.length > 0) return union.flatMap(branch => childrenOfSchema(branch, prefix, definitions, depth))
  const properties = isJsonObject(schema['properties']) ? schema['properties'] : undefined
  if (properties === undefined) return []
  return Object.entries(properties).flatMap(([key, value]) => {
    const path = `${prefix}.${key}`
    return [path, ...childrenOfSchema(value, path, definitions, depth + 1)]
  })
}

/** The paths a refusal offers for one source: the fixed event roots, then every field its payload names. */
const eventPathHint = (document: Json | null): string =>
  [
    ...new Set([
      'event.key',
      'event.subject',
      'event.summary',
      'event.data',
      ...(document === null ? [] : childrenOfSchema(schemaRoot(document), 'event.data', schemaDefinitions(document), 0)),
    ]),
  ].join(', ')

/** JSON helpers for trigger events: path reads, `{{path}}` templates, `where` conditions, bounded history payloads. */
export const Template = {
  isJsonObject,
  objectOf,
  fieldOf,
  readPath,
  render,
  renderText,
  present,
  matchesAll,
  safeRegExp: Clauses.safeRegExp,
  bounded,
  templatePaths,
  eventPaths,
  missingEventPaths,
  unknownEventPaths,
  eventPathHint,
}
