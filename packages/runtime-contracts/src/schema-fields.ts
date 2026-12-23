import { Option, Schema } from 'effect'
import { fieldForms, type Forms } from '@notrecode/runtime-contracts/field-forms'
import { kebab } from '@notrecode/runtime-contracts/kebab'
import { confirmFormat, confirmNames, optInFormat } from '@notrecode/kernel/operation'

/**
 * How one input property becomes command-line syntax. Derived from the operation's input JSON Schema (the document
 * `tools.list` and `notre ops describe` print), so a plugin's exposed operation gets flags without a CLI edit.
 */
export interface FieldSpec {
  /** Where the value goes in the input object (`['scope', 'operations']`). */
  readonly key: ReadonlyArray<string>
  /** The flag name without dashes: kebab-case segments joined by dots (`scope.max-calls`). */
  readonly flag: string
  /** `json`: anything the flags cannot spell (unions of objects, open values); the flag takes JSON text. */
  readonly type: 'string' | 'integer' | 'number' | 'boolean' | 'choice' | 'json'
  /** Arrays of scalars: the flag repeats (`--tag a --tag b`). */
  readonly repeated: boolean
  readonly choices: ReadonlyArray<string>
  readonly required: boolean
  readonly description: string
  /**
   * The confirm opt-in a person gives with `--yes`, never a flag of its own: a `true`-only field named `confirm` or `yes`,
   * or declared `ConfirmOptIn`. When it is optional, the call without it answers a preview of what the confirmed call
   * would do. Any other `true`-only field is a boolean flag of its own (see `optInsOf`).
   */
  readonly confirm: boolean
  /**
   * The bare words a `json` list flag takes as its one entry (`--started-by @me` for `["@me"]`): the string constants its
   * items accept beside their objects. Absent when the items accept none.
   */
  readonly words?: ReadonlyArray<string>
  /**
   * What a `string` flag that is fixed words beside patterns takes (`project`, or text starting `role:`), so a reader can
   * refuse a mistyped word by naming the allowed ones. Absent when a pattern names no fixed start: its Schema decides alone.
   */
  readonly forms?: Forms
}

const JsonObject = Schema.Record(Schema.String, Schema.Json)
type JsonObject = typeof JsonObject.Type
/** A record a caller decoded itself (`jsonSchemaOf`): its values are read one by one through `asObject`/`asList`. */
const AnyJsonObject = Schema.Record(Schema.String, Schema.Unknown)
type AnyJsonObject = typeof AnyJsonObject.Type
/** A member of a JSON Schema node: a JSON value, or `undefined` where the key is not there. */
type JsonMember = Schema.Json | undefined
const asObject = (value: unknown): JsonObject | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(JsonObject)(value))
const StringList = Schema.Array(Schema.String)
const JsonList = Schema.Array(Schema.Json)
const asStrings = (value: unknown): ReadonlyArray<string> => Option.getOrElse(Schema.decodeUnknownOption(StringList)(value), () => [])
const asList = (value: unknown): ReadonlyArray<Schema.Json> => Option.getOrElse(Schema.decodeUnknownOption(JsonList)(value), () => [])
const text = (value: JsonMember): string | undefined => (typeof value === 'string' ? value : undefined)

/** `#/$defs/Name` against the document root; other references stay opaque (their flag takes JSON). */
const resolve = (root: JsonObject, node: JsonObject): JsonObject => {
  const ref = text(node['$ref'])
  if (ref === undefined || !ref.startsWith('#/$defs/')) return node
  const target = asObject(asObject(root['$defs'])?.[ref.slice('#/$defs/'.length)])
  return target === undefined ? node : resolve(root, target)
}

/** `anyOf: [X, {type: null}]` is an optional X on the command line: the flag is simply left out. */
const withoutNull = (root: JsonObject, node: JsonObject): JsonObject => {
  const branches = asList(node['anyOf'] ?? node['oneOf'])
    .flatMap(branch => {
      const object = asObject(branch)
      return object === undefined ? [] : [resolve(root, object)]
    })
    .filter(branch => branch['type'] !== 'null')
  if (branches.length === 1 && branches[0] !== undefined) {
    const description = node['description'] ?? branches[0]['description']
    return description === undefined ? branches[0] : { ...branches[0], description }
  }
  return node
}

type Scalar = Pick<FieldSpec, 'type' | 'choices' | 'forms'>

/** The string constants an array's items accept beside other shapes (`"@me"` beside a creator's object). */
const wordsOf = (root: JsonObject, node: JsonObject): ReadonlyArray<string> => {
  const items = node['type'] === 'array' ? asObject(node['items']) : undefined
  if (items === undefined) return []
  const resolved = resolve(root, items)
  return asList(resolved['anyOf'] ?? resolved['oneOf']).flatMap(branch => {
    const object = asObject(branch)
    if (object === undefined) return []
    const target = resolve(root, object)
    return typeof target['const'] === 'string' ? [target['const']] : asStrings(target['enum'])
  })
}

/**
 * A string enum (or a union of string constants) is a choice, and one beside free text (`project | role:<id>`) is a string
 * its Schema checks; a lone `true` is a boolean (the confirm is read in `fieldsAt`).
 */
const scalarOf = (root: JsonObject, raw: JsonObject): Scalar | undefined => {
  const node = withoutNull(root, resolve(root, raw))
  const branches = asList(node['anyOf'] ?? node['oneOf']).flatMap(branch => {
    const object = asObject(branch)
    const target = object === undefined ? undefined : resolve(root, object)
    return target === undefined || target['type'] === 'null' ? [] : [target]
  })
  if (branches.length > 0) {
    const constants = branches.flatMap(branch => (typeof branch['const'] === 'string' ? [branch['const']] : asStrings(branch['enum'])))
    const fixed = (branch: JsonObject) => typeof branch['const'] === 'string' || (branch['type'] === 'string' && Array.isArray(branch['enum']))
    if (branches.every(fixed)) return constants.length > 0 ? { type: 'choice', choices: constants } : undefined
    if (!branches.every(branch => fixed(branch) || branch['type'] === 'string')) return undefined
    const starts = branches.filter(branch => !fixed(branch)).map(branch => fieldForms.startOf(text(branch['pattern']) ?? ''))
    const known = starts.filter(start => start !== undefined)
    return { type: 'string', choices: [], ...(constants.length > 0 && known.length === starts.length ? { forms: { words: constants, starts: known } } : {}) }
  }
  const choices = asStrings(node['enum'])
  if (node['type'] === 'string') return choices.length > 0 ? { type: 'choice', choices } : { type: 'string', choices: [] }
  if (node['type'] === 'integer') return { type: 'integer', choices: [] }
  if (node['type'] === 'number') return { type: 'number', choices: [] }
  if (node['type'] === 'boolean') return { type: 'boolean', choices: [] }
  return undefined
}

/** `1–500`, `≥ 1`, `at least 1 character`: the bounds a flag's help shows next to the description. */
const bounds = (node: JsonObject): string => {
  const minimum = node['minimum']
  const maximum = node['maximum']
  const small = (value: JsonMember) => typeof value === 'number' && Math.abs(value) < 1e9
  if (small(minimum) && small(maximum)) return ` (${String(minimum)}–${String(maximum)})`
  if (small(minimum)) return ` (≥ ${String(minimum)})`
  return ''
}

const describe = (node: JsonObject, forms?: FieldSpec['forms']) =>
  `${text(node['description']) ?? ''}${bounds(node)}${forms === undefined ? '' : ` (${fieldForms.text(forms)})`}`.trim()

/**
 * An array a reader repeats gives one value per flag. A positional takes the words after the command, so it says what it
 * takes and no more: "repeat the flag" is false where there is no flag.
 */
const repeatedDescription = (kind: 'flag' | 'argument', node: JsonObject, forms: FieldSpec['forms']) =>
  kind === 'argument' ? describe(node, forms) : `${describe(node, forms)} Repeat the flag for each value.`.trim()

const isTrueOnly = (root: JsonObject, node: JsonObject) => {
  const resolved = resolve(root, node)
  const values = asList(resolved['enum'])
  return resolved['type'] === 'boolean' && values.length === 1 && values[0] === true
}

/**
 * What a top-level `true`-only field is (multiplayer M72, D170). Its declared `format` first, then its name; never its
 * position, which once made the first such field the one `--yes` set. `undeclared` is read as a plain opt-in, a flag of
 * its own, since setting a field nobody declared a confirmation is the worse mistake; the CLI's guard test names it.
 */
const roleOf = (root: JsonObject, raw: JsonObject, name: string): OptIn['role'] => {
  const format = text(raw['format']) ?? text(withoutNull(root, resolve(root, raw))['format'])
  if (format === confirmFormat) return 'confirm'
  if (format === optInFormat) return 'opt-in'
  return confirmNames.includes(name) ? 'confirm' : 'undeclared'
}

const fieldsAt = (options: {
  readonly root: JsonObject
  readonly node: JsonObject
  readonly key: ReadonlyArray<string>
  readonly required: boolean
  /** Nested objects become dotted flags this many levels deep; deeper ones take JSON. */
  readonly kind: 'flag' | 'argument'
  readonly depth: number
}): ReadonlyArray<FieldSpec> => {
  const node = withoutNull(options.root, resolve(options.root, options.node))
  const flag = options.key.map(kebab).join('.')
  const base = { key: options.key, flag, required: options.required, confirm: false }
  if (options.key.length === 1 && isTrueOnly(options.root, node)) {
    const [name = ''] = options.key
    return roleOf(options.root, options.node, name) === 'confirm'
      ? [{ ...base, type: 'boolean', repeated: false, choices: [], description: 'Set by --yes.', confirm: true }]
      : [{ ...base, type: 'boolean', repeated: false, choices: [], description: describe(node) }]
  }
  const scalar = scalarOf(options.root, node)
  if (scalar !== undefined) return [{ ...base, ...scalar, repeated: false, description: describe(node, scalar.forms) }]
  if (node['type'] === 'array') {
    const items = asObject(node['items'])
    const item = items === undefined ? undefined : scalarOf(options.root, items)
    if (item !== undefined && item.type !== 'boolean' && node['prefixItems'] === undefined)
      return [{ ...base, ...item, repeated: true, description: repeatedDescription(options.kind, node, item.forms) }]
  }
  const properties = asObject(node['properties'])
  if (node['type'] === 'object' && properties !== undefined && options.depth > 0 && Object.keys(properties).length > 0) {
    const required = new Set(asStrings(node['required']))
    const nested = Object.entries(properties).flatMap(([child, schema]) => {
      const object = asObject(schema)
      return object === undefined
        ? []
        : fieldsAt({
            root: options.root,
            node: object,
            key: [...options.key, child],
            required: options.required && required.has(child),
            depth: options.depth - 1,
            kind: options.kind,
          })
    })
    if (nested.length > 0) return nested
  }
  const words = wordsOf(options.root, node)
  const json = { ...base, type: 'json' as const, repeated: false, choices: [] }
  if (words.length === 0) return [{ ...json, description: `${describe(node)} JSON value.`.trim() }]
  return [{ ...json, words, description: `${describe(node)} JSON value, or ${words.map(word => `\`${word}\``).join(' or ')} alone.`.trim() }]
}

/** A top-level `true`-only input field and what it is: `--yes` sets a `confirm`; any other is a flag of its own. */
export interface OptIn {
  readonly key: string
  /** `undeclared`: neither named `confirm`/`yes` nor declared `ConfirmOptIn` or `PlainOptIn`, which the guard refuses. */
  readonly role: 'confirm' | 'opt-in' | 'undeclared'
  readonly required: boolean
}

/**
 * Every top-level `true`-only field of an input schema, in property order. The CLI's guard reads it to refuse an
 * undeclared one, and MCP asks the person before any call that sets one, whatever its role, as it did before D170.
 */
export const optInsOf = (inputSchema: Schema.Json | AnyJsonObject): ReadonlyArray<OptIn> => {
  const root = asObject(inputSchema)
  if (root === undefined) return []
  const node = resolve(root, root)
  const properties = asObject(node['properties'])
  if (properties === undefined) return []
  const required = new Set(asStrings(node['required']))
  return Object.entries(properties).flatMap(([name, schema]) => {
    const object = asObject(schema)
    if (object === undefined) return []
    const field = withoutNull(root, resolve(root, object))
    return isTrueOnly(root, field) ? [{ key: name, role: roleOf(root, object, name), required: required.has(name) }] : []
  })
}

/**
 * Every field an operation's input schema yields, in property order. A non-object input yields none (use `--input`).
 * The document arrives either typed as JSON by a contract or as a record a caller decoded itself (`jsonSchemaOf`), and
 * `asObject` below is the one place that turns it into the node tree this module reads.
 */
export const fieldsOf = (inputSchema: Schema.Json | AnyJsonObject, kind: 'flag' | 'argument' = 'flag'): ReadonlyArray<FieldSpec> => {
  const root = asObject(inputSchema)
  if (root === undefined) return []
  const node = resolve(root, root)
  const properties = asObject(node['properties'])
  if (properties === undefined) return []
  const required = new Set(asStrings(node['required']))
  return Object.entries(properties).flatMap(([name, schema]) => {
    const object = asObject(schema)
    return object === undefined ? [] : fieldsAt({ root, node: object, key: [name], required: required.has(name), kind, depth: 1 })
  })
}
