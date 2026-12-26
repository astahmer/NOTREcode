import { secretReferenceFormat } from '@notrecode/runtime-contracts/secret-reference'
import {
  SettingKind,
  settingFallbackKey,
  settingKindKey,
  SettingRequirement,
  settingRequiresKey,
  SettingSource,
  settingSourceKey,
} from '@notrecode/runtime-contracts/settings'
import { Option, Record, Schema } from 'effect'

/**
 * What a setting's JSON Schema (as `config.schema` sends it, from `Schema.toJsonSchemaDocument`) asks the form to draw:
 * a switch, a select, a bounded number, a text or `secret:` reference, a list, a record, a group of fields, a value that
 * may be off (`null`), or JSON when the shape is none of those. Pure, so the form and its tests share it.
 */
/** What any shape may declare beyond its control: keywords a `SettingControl` may be contributed for. */
interface ShapeAnnotations {
  /** The field's JSON Schema `format` (`secret-ref`): a control a plugin contributes for that format draws the field. */
  readonly format?: string
  /**
   * The control kind a field draws when the kind it declares (`x-kind`) cannot (`x-fallback: 'cron-text'`): it overrides
   * the fallback that kind's `SettingControl` declares; with neither, the field draws the control for its shape.
   */
  readonly fallback?: string
}

/** What a field's shape is, with the keywords any shape may carry. */
export type Shape = (
  | { readonly kind: 'boolean' }
  | {
      readonly kind: 'enum'
      readonly options: ReadonlyArray<Schema.Json>
      /** A literal's annotation title, by its displayed value. */
      readonly titles?: { readonly [value: string]: string }
    }
  | {
      readonly kind: 'number'
      readonly integer: boolean
      readonly minimum?: number
      readonly maximum?: number
      /** What the number counts (`%`, `ms`), from the Schema's `x-unit` annotation: drawn inside the field's end. */
      readonly unit?: string
    }
  | {
      readonly kind: 'string'
      readonly secret: boolean
      /**
       * What the text names beyond itself: a model or account id, or a `secret:ALIAS` reference (`x-kind`). The form draws
       * that thing's picker, else its searchable list, instead of a text box.
       */
      readonly names?: SettingKind
      /**
       * The capabilities the named id must have (`x-requires`, e.g. `['vision']`): the picker offers ids that have them
       * first, marks the others and reads the default the installation would really run when the value is unset.
       */
      readonly requires?: ReadonlyArray<SettingRequirement>
    }
  | {
      readonly kind: 'list'
      readonly item: Shape
      /** The query listing the ids the list may hold (`x-source`): a person picks them and drags them into order. */
      readonly source?: SettingSource
    }
  | {
      readonly kind: 'record'
      readonly value: Shape
      /** Each region's own name and slot, from the record's `x-regions` (`web.regions`); its items come from the registry. */
      readonly regions?: ReadonlyMap<string, PageRegion>
    }
  | {
      readonly kind: 'object'
      readonly fields: ReadonlyArray<ObjectField>
      /** The query listing the ids its `order` and `flags` lists name (`x-source`): one row per id, toggles per flag. */
      readonly source?: SettingSource
    }
  | { readonly kind: 'nullable'; readonly inner: Shape }
  | { readonly kind: 'union'; readonly tag: string | undefined; readonly variants: ReadonlyArray<Variant> }
  | { readonly kind: 'json' }
) &
  ShapeAnnotations

interface ObjectField {
  readonly name: string
  readonly shape: Shape
  readonly required: boolean
  readonly description: string
  /** The field's annotation title; empty when it has none, and the form names it from its key. */
  readonly title: string
  /** The value the plugin uses while the field is unset, from the Schema's `default` annotation. */
  readonly default?: Schema.Json
}

/** One kind a union may take, named by its tag literal (`brave`) or, without a tag, by its kind (`Text`). */
interface Variant {
  readonly label: string
  readonly shape: Shape
}

/** A union shape's variants and the tag that names them, if the variants carry one. */
interface ShapeVariants {
  readonly tag: string | undefined
  readonly variants: ReadonlyArray<Variant>
}

/** What is wrong with a value, and the leaf path it is wrong at. */
interface Issue {
  readonly path: ReadonlyArray<string>
  readonly message: string
}

const JsonObject = Schema.Record(Schema.String, Schema.Json)
type JsonObject = typeof JsonObject.Type

const asObject = (value: unknown): JsonObject | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(JsonObject)(value))
const decodeJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json))
const asArray = (value: unknown): ReadonlyArray<Schema.Json> => Option.getOrElse(decodeJsonArray(value), () => [])
const asNumber = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

/** Effect encodes `Schema.Number` as a number or one of these strings; the form only offers finite numbers. */
const nonFinite = (branch: JsonObject) => {
  const values = asArray(branch['enum'])
  return branch['type'] === 'string' && values.length > 0 && values.every(value => value === 'Infinity' || value === '-Infinity' || value === 'NaN')
}

/** `Schema.Int` carries the safe-integer range as bounds: that is no bound a person picked. */
const picked = (bound: number | undefined) => (bound === undefined || Math.abs(bound) >= Number.MAX_SAFE_INTEGER ? undefined : bound)

const numberShape = (schema: JsonObject, integer: boolean): Shape => {
  const exclusiveMinimum = asNumber(schema['exclusiveMinimum'])
  const exclusiveMaximum = asNumber(schema['exclusiveMaximum'])
  const step = integer ? 1 : 0
  const minimum = picked(asNumber(schema['minimum']) ?? (exclusiveMinimum === undefined ? undefined : exclusiveMinimum + step))
  const maximum = picked(asNumber(schema['maximum']) ?? (exclusiveMaximum === undefined ? undefined : exclusiveMaximum - step))
  const unit = schema['x-unit']
  const shape = { kind: 'number', integer, ...(minimum === undefined ? {} : { minimum }), ...(maximum === undefined ? {} : { maximum }) } satisfies Shape
  return typeof unit === 'string' && unit !== '' ? { ...shape, unit } : shape
}

const kindWord = (shape: Shape): string => {
  switch (shape.kind) {
    case 'boolean':
      return 'Switch'
    case 'enum':
      return 'Choice'
    case 'number':
      return 'Number'
    case 'string':
      return 'Text'
    case 'list':
      return 'List'
    case 'record':
      return 'Entries'
    case 'object':
      return 'Fields'
    case 'union':
      return 'Choice'
    case 'nullable':
      return 'Optional'
    case 'json':
      return 'JSON'
  }
}

/** The value of field `name` when it is one literal: the tag that picks a union's branch. */
const singleLiteral = (shape: Shape, name: string): Schema.Json | undefined => {
  if (shape.kind !== 'object') return undefined
  const field = shape.fields.find(entry => entry.name === name)
  if (field === undefined || field.shape.kind !== 'enum' || field.shape.options.length !== 1) return undefined
  return field.shape.options[0]
}

/** The first field every branch has as one literal, with distinct values: that literal names the branch. */
const tagOf = (shapes: ReadonlyArray<Shape>): string | undefined => {
  const first = shapes[0]
  if (first === undefined || first.kind !== 'object') return undefined
  for (const name of first.fields.map(field => field.name)) {
    const literals = shapes.map(shape => singleLiteral(shape, name))
    if (literals.some(literal => literal === undefined)) continue
    const labels = literals.map(literal => (literal === undefined ? '' : display(literal)))
    if (new Set(labels).size === labels.length) return name
  }
  return undefined
}

const variantsOf = (shapes: ReadonlyArray<Shape>): ShapeVariants => {
  const tag = tagOf(shapes)
  return {
    tag,
    variants: shapes.map(shape => {
      const literal = tag === undefined ? undefined : singleLiteral(shape, tag)
      return { label: literal === undefined ? kindWord(shape) : display(literal), shape }
    }),
  }
}

const unionShape = (branches: ReadonlyArray<JsonObject>, secret: boolean): Shape => {
  const kept = branches.filter(branch => !nonFinite(branch))
  const withoutNull = kept.filter(branch => branch['type'] !== 'null')
  if (withoutNull.length === 0) return { kind: 'json' }
  const shapes = withoutNull.map(branch => shapeOf(branch, { secret }))
  const inner = innerUnionShape(withoutNull, shapes)
  return withoutNull.length < kept.length && inner.kind !== 'json' ? { kind: 'nullable', inner } : inner
}

/** What a union's non-null branches collapse to: the single branch, an enum of literals, JSON when any branch is, else the variants. */
const innerUnionShape = (withoutNull: ReadonlyArray<JsonObject>, shapes: ReadonlyArray<Shape>): Shape => {
  const only = shapes[0]
  if (withoutNull.length === 1 && only !== undefined) return only
  if (withoutNull.every(branch => Array.isArray(branch['enum']) || 'const' in branch)) {
    const titles = Object.fromEntries(
      withoutNull.flatMap(branch => {
        const title = branch['title']
        const only = 'const' in branch ? [branch['const'] ?? null] : asArray(branch['enum'])
        return typeof title === 'string' && only.length === 1 ? only.map(option => [display(option), title] as const) : []
      }),
    )
    const options = withoutNull.flatMap(branch => ('const' in branch ? [branch['const'] ?? null] : asArray(branch['enum'])))
    if (Object.keys(titles).length === 0) return { kind: 'enum', options }
    return { kind: 'enum', options, titles }
  }
  if (shapes.some(shape => shape.kind === 'json')) return { kind: 'json' }
  return { kind: 'union', ...variantsOf(shapes) }
}

/** Effect writes an annotation made after a check (`SecretReference`) into `allOf`, beside the type. */
const isReference = (schema: JsonObject): boolean =>
  schema['format'] === secretReferenceFormat || asArray(schema['allOf']).some(part => asObject(part)?.['format'] === secretReferenceFormat)

/**
 * Effect moves a checked value's constraints into `allOf` once its annotations carry a key JSON Schema does not know
 * (`x-unit`): one object with the members' keywords, so bounds, a default and a unit read the same either way.
 */
const withAllOf = (object: JsonObject): JsonObject => {
  const members = asArray(object['allOf']).flatMap(member => {
    const decoded = asObject(member)
    return decoded === undefined ? [] : [decoded]
  })
  if (members.length === 0) return object
  const { allOf: _members, ...rest } = object
  return Object.assign({}, rest, ...members)
}

/** The `x-kind` a text setting declares: the ids of a list the installation keeps (models, accounts), or a secret. */
const namesOf = (object: JsonObject | undefined): SettingKind | undefined =>
  object === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(SettingKind)(object[settingKindKey]))

/**
 * The `format` a field declares (`secret-ref`), its own or in the `allOf` Effect writes a checked value's annotations into:
 * a control a plugin contributes for that format draws the field, whatever its type.
 */
const formatOf = (object: JsonObject): string | undefined => {
  const own = object['format']
  if (typeof own === 'string' && own !== '') return own
  return asArray(object['allOf']).flatMap(part => {
    const format = asObject(part)?.['format']
    return typeof format === 'string' && format !== '' ? [format] : []
  })[0]
}

/** `shape` with the `format` and fallback its Schema declares, when it declares them. */
const withFormat = (shape: Shape, object: JsonObject): Shape => {
  const format = formatOf(object)
  return format === undefined ? shape : { ...shape, format }
}

/** `shape` with the fallback control its Schema declares (`x-fallback`), when it declares one. */
const withFallback = (shape: Shape, object: JsonObject): Shape => {
  const fallback = fallbackOf(object)
  return fallback === undefined ? shape : { ...shape, fallback }
}

/** A node's `x-requires` as the form reads it: the capabilities a named id must have. */
const DeclaredRequirements = Schema.Array(SettingRequirement)

/** The capabilities a named id must have (`x-requires`), read from the node or its `allOf`; none declared: `undefined`. */
const requiresOf = (object: JsonObject | undefined): ReadonlyArray<SettingRequirement> | undefined => {
  if (object === undefined) return undefined
  const found = Option.getOrUndefined(Schema.decodeUnknownOption(DeclaredRequirements)(object[settingRequiresKey]))
  return found === undefined || found.length === 0 ? undefined : found
}

/** The control kind a field falls back to when its own kind cannot (`x-fallback`), read from the node or its `allOf`. */
const fallbackOf = (object: JsonObject | undefined): string | undefined =>
  object === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(SettingKind)(object[settingFallbackKey]))

/** The `x-source` a list or an object declares, when it is one the form can read. */
const sourceOf = (object: JsonObject): SettingSource | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(SettingSource)(object[settingSourceKey]))

/** A source's identity: two settings naming the same query share one read. */
const sourceKey = (source: SettingSource): string => JSON.stringify([source.operation, source.input ?? null])

/** One known id, and the name a person reads for it. */
export interface SourceItem {
  readonly id: string
  readonly label: string
}

/** The value at dotted `path` inside `value`; an empty path is the value itself. */
const valueAtPath = (value: Schema.Json, path: string | undefined): Schema.Json | undefined =>
  (path ?? '')
    .split('.')
    .filter(part => part !== '')
    .reduce<Schema.Json | undefined>((current, part) => asObject(current)?.[part], value)

/** The known ids a source's answer lists: text items as they are, objects by its `id` and `label` paths. */
const sourceItems = (source: SettingSource, answer: Schema.Json): ReadonlyArray<SourceItem> =>
  asArray(valueAtPath(answer, source.path)).flatMap(item => {
    const id = typeof item === 'string' ? item : valueAtPath(item, source.id ?? 'id')
    if (typeof id !== 'string' || id === '') return []
    const label = source.label === undefined ? undefined : valueAtPath(item, source.label)
    return [{ id, label: typeof label === 'string' && label !== '' ? label : id }]
  })

const shapeBody = (schema: Schema.Json, options: { readonly secret: boolean } = { secret: false }): Shape => {
  const read = asObject(schema)
  if (read === undefined) return { kind: 'json' }
  const object = withAllOf(read)
  const union = object['anyOf'] ?? object['oneOf']
  if (Array.isArray(union))
    return unionShape(
      union.flatMap(branch => {
        const decoded = asObject(branch)
        return decoded === undefined ? [] : [decoded]
      }),
      options.secret,
    )
  if ('const' in object) return { kind: 'enum', options: [object['const'] ?? null] }
  if (Array.isArray(object['enum'])) return { kind: 'enum', options: object['enum'] }
  const type = object['type']
  if (Array.isArray(type) && type.length === 2 && type.includes('null')) {
    const other = type.find(entry => entry !== 'null')
    return other === undefined ? { kind: 'json' } : { kind: 'nullable', inner: shapeOf({ ...object, type: other }, options) }
  }
  if (type === 'boolean') return { kind: 'boolean' }
  if (type === 'integer') return numberShape(object, true)
  if (type === 'number') return numberShape(object, false)
  // A reference says so in its own schema; a secret setting's flag reaches its root text only, never the plain text
  // beside a reference (a token's participant id and scope, r18-img4).
  if (type === 'string') {
    // Effect widens the key into `allOf` beside a check, so the annotation sits on either side of it; the registry keeps
    // the four `x-` keys (`settingUnitKey`, `settingSourceKey`, `settingKindKey`, `settingRequiresKey`) of the JSON
    // Schema it sends.
    const text = { kind: 'string', secret: options.secret || isReference(object) } as const
    const names = namesOf(object) ?? namesOf(read)
    // What the text names beyond itself (`x-kind`): a form draws that thing's picker. A requirement alone names no id a
    // picker could offer, so the text stays text.
    if (names === undefined) return text
    const requires = requiresOf(object) ?? requiresOf(read)
    return requires === undefined ? { ...text, names } : { ...text, names, requires }
  }
  const source = sourceOf(object)
  if (type === 'array') {
    const item = shapeOf(object['items'] ?? {}, options)
    if (item.kind === 'json') return { kind: 'json' }
    return source === undefined || item.kind !== 'string' ? { kind: 'list', item } : { kind: 'list', item, source }
  }
  const properties = asObject(object['properties'])
  if (properties !== undefined && Object.keys(properties).length > 0) {
    const required = new Set(asArray(object['required']).filter(name => typeof name === 'string'))
    const shape = {
      kind: 'object',
      fields: Object.entries(properties).map(([name, field]) => {
        const read = asObject(field)
        const annotations = read === undefined ? undefined : withAllOf(read)
        const text = (annotation: string) => {
          const value = annotations?.[annotation]
          return typeof value === 'string' ? value : ''
        }
        const fallback = annotations?.['default']
        const entry = {
          name,
          shape: shapeOf(field),
          required: required.has(name),
          description: text('description'),
          title: text('title'),
        } satisfies ObjectField
        const declared = fallback === undefined ? entry : { ...entry, default: fallback }
        // A field may name the known words its own list picks from (`core`, `flatClients`): the form reads it.
        const fieldSource = sourceOf(annotations ?? {})
        if (fieldSource === undefined) return declared
        // Only the list and record kinds read a source (`Shape`): a field of any other kind keeps what it declared.
        return declared.shape.kind === 'list' || declared.shape.kind === 'record'
          ? { ...declared, shape: { ...declared.shape, source: fieldSource } }
          : declared
      }),
    } satisfies Shape
    return source === undefined ? shape : { ...shape, source }
  }
  // A record whose keys carry a pattern names its value under that pattern (`secrets`: ALIAS → variable).
  const patterned = Object.values(asObject(object['patternProperties']) ?? {})
  const additional = patterned.length === 1 ? asObject(patterned[0]) : asObject(object['additionalProperties'])
  if (type === 'object' && additional !== undefined) {
    const value = shapeOf(additional)
    if (value.kind === 'json') return { kind: 'json' }
    // A record may name its entries' regions (`web.regions`: `x-regions`; their items come from the registry).
    const regions = shapePageRegions(object)
    return regions.size === 0 ? { kind: 'record', value } : { kind: 'record', value, regions }
  }
  return { kind: 'json' }
}

/** A field's shape: what it draws, and the `format` and fallback control any Schema may declare for it. */
const shapeOf = (schema: Schema.Json, options: { readonly secret: boolean } = { secret: false }): Shape => {
  const read = asObject(schema)
  const shape = shapeBody(schema, options)
  if (read === undefined) return shape
  const object = withAllOf(read)
  return withFallback(withFormat(shape, object), object)
}

/** One item of a page region as Page regions lists it: its name, who declared it, where it sits and whether it starts hidden. */
export const RegionSlotItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** The plugin that declared it; absent for one of the shell's own. */
  plugin: Schema.optionalKey(Schema.String),
  rank: Schema.optionalKey(Schema.Number),
  hiddenByDefault: Schema.optionalKey(Schema.Boolean),
})
export type RegionSlotItem = typeof RegionSlotItem.Type

/** One of a record's `x-regions`: its own name, the slot its items live in, and the shell's own items there. */
interface PageRegion {
  readonly title: string
  readonly slot: string
  readonly items?: ReadonlyArray<RegionSlotItem>
}

const regionItems = Schema.decodeUnknownOption(Schema.Array(RegionSlotItem))

/** The JSON Schema key a record names its entries' names and slots with (`web.regions`: `{ id: { title, slot, items? } }`). */
const recordRegionsKey = 'x-regions'

/** A record's `x-regions` read from its schema: each entry a region's own name and the slot its items live in. */
const shapePageRegions = (object: JsonObject): ReadonlyMap<string, PageRegion> => {
  const regions = asObject(object[recordRegionsKey])
  if (regions === undefined) return new Map()
  return new Map(
    Object.entries(regions).flatMap(([key, value]) => {
      const entry = asObject(value)
      const slot = entry?.['slot']
      const title = entry?.['title']
      if (typeof slot !== 'string' || slot === '') return []
      const items = Option.getOrUndefined(regionItems(entry?.['items']))
      return [[key, { title: typeof title === 'string' && title !== '' ? title : key, slot, ...(items === undefined ? {} : { items }) }] as const]
    }),
  )
}

/** Whether the field needs the row's full width (a group, a list, a record, a union or JSON) instead of the control column. */
const isWide = (shape: Shape): boolean =>
  shape.kind === 'object' ||
  shape.kind === 'list' ||
  shape.kind === 'record' ||
  shape.kind === 'json' ||
  shape.kind === 'union' ||
  (shape.kind === 'nullable' && isWide(shape.inner))

/** Whether a value is the kind of value a shape takes, without looking inside its fields. */
const fits = (shape: Shape, value: Schema.Json): boolean => {
  switch (shape.kind) {
    case 'boolean':
      return typeof value === 'boolean'
    case 'number':
      return typeof value === 'number'
    case 'string':
      return typeof value === 'string'
    case 'enum':
      return shape.options.some(option => display(option) === display(value))
    case 'list':
      return Array.isArray(value)
    case 'record':
    case 'object':
      return !Array.isArray(value) && asObject(value) !== undefined
    case 'nullable':
      return value === null || fits(shape.inner, value)
    case 'union':
      return shape.variants.some(variant => fits(variant.shape, value))
    case 'json':
      return true
  }
}

/** Which of a union's kinds a value is: its tag literal, else the first kind that fits; `-1` when none does. */
const variantIndex = (shape: Shape, value: Schema.Json): number => {
  if (shape.kind !== 'union') return -1
  const tag = shape.tag
  const chosen = tag === undefined ? undefined : display(getIn(value, [tag]))
  return shape.variants.findIndex(variant => {
    const literal = tag === undefined ? undefined : singleLiteral(variant.shape, tag)
    if (literal !== undefined) return display(literal) === chosen
    if (tag !== undefined) return false
    return fits(variant.shape, value)
  })
}

/** The value a field starts from when it is switched on or added. */
const defaultFor = (shape: Shape): Schema.Json => {
  switch (shape.kind) {
    case 'boolean':
      return false
    case 'enum':
      return shape.options[0] ?? null
    case 'number':
      return shape.minimum ?? 0
    case 'string':
      return ''
    case 'list':
      return []
    case 'record':
      return {}
    case 'object':
      return Object.fromEntries(shape.fields.filter(field => field.required).map(field => [field.name, defaultFor(field.shape)]))
    case 'union': {
      const first = shape.variants[0]
      return first === undefined ? null : defaultFor(first.shape)
    }
    case 'nullable':
    case 'json':
      return null
  }
}

/** The shape at a path inside a field (object fields by name, list and record entries by key); a union consumes no segment. */
const shapeAt = (shape: Shape, path: ReadonlyArray<string>, value: Schema.Json = null): Shape | undefined => {
  const [head, ...rest] = path
  if (head === undefined) return shape
  switch (shape.kind) {
    case 'nullable':
      return shapeAt(shape.inner, path, value)
    case 'union': {
      const variant = shape.variants[Math.max(variantIndex(shape, value), 0)]
      return variant === undefined ? undefined : shapeAt(variant.shape, path, value)
    }
    case 'object': {
      const field = shape.fields.find(entry => entry.name === head)
      return field === undefined ? undefined : shapeAt(field.shape, rest, getIn(value, [head]))
    }
    case 'list':
      return shapeAt(shape.item, rest, getIn(value, [head]))
    case 'record':
      return shapeAt(shape.value, rest, getIn(value, [head]))
    default:
      return undefined
  }
}

/** `value` with the entry at `path` replaced (an array index or an object key); missing containers are created. */
const setIn = (value: Schema.Json, path: ReadonlyArray<string>, next: Schema.Json): Schema.Json => {
  const [head, ...rest] = path
  if (head === undefined) return next
  if (Array.isArray(value)) {
    const index = Number(head)
    return value.map((entry, position) => (position === index ? setIn(entry, rest, next) : entry))
  }
  const object = asObject(value) ?? {}
  return { ...object, [head]: setIn(object[head] ?? null, rest, next) }
}

const getIn = (value: Schema.Json, path: ReadonlyArray<string>): Schema.Json => {
  const [head, ...rest] = path
  if (head === undefined) return value
  if (Array.isArray(value)) return getIn(value[Number(head)] ?? null, rest)
  return getIn(asObject(value)?.[head] ?? null, rest)
}

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/**
 * A text field's text as the value its shape takes; `none` when it cannot be one (a word in a number field). A union
 * reads it as the kind `current`, the value the field holds, is: the field on show is that kind's.
 */
const parseText = (shape: Shape, text: string, current?: Schema.Json): Option.Option<Schema.Json> => {
  switch (shape.kind) {
    case 'number': {
      const parsed = Number(text)
      return text.trim() === '' || !Number.isFinite(parsed) ? Option.none() : Option.some(parsed)
    }
    case 'boolean':
      return Option.some(text === 'true')
    case 'string':
      return Option.some(text)
    case 'enum':
      return Option.fromNullishOr(shape.options.find(option => display(option) === text))
    case 'nullable':
      return text.trim() === '' ? Option.some(null) : parseText(shape.inner, text, current)
    case 'union': {
      const held = current === undefined ? undefined : shape.variants[variantIndex(shape, current)]
      return held === undefined ? parseJson(text) : parseText(held.shape, text, current)
    }
    default:
      return parseJson(text)
  }
}

const display = (value: Schema.Json): string => (typeof value === 'string' ? value : JSON.stringify(value))

const label = (path: ReadonlyArray<string>) => (path.length === 0 ? 'The value' : path.join('.'))

const bounds = (shape: Extract<Shape, { readonly kind: 'number' }>) => {
  if (shape.minimum !== undefined && shape.maximum !== undefined) return `from ${shape.minimum} to ${shape.maximum}`
  if (shape.minimum !== undefined) return `of at least ${shape.minimum}`
  if (shape.maximum !== undefined) return `of at most ${shape.maximum}`
  return ''
}

/**
 * What is wrong with a value before it is sent, and the leaf path it is wrong at; the runtime's own refusal (with its hint)
 * still shows for what only it knows (a missing secret, a project-only key).
 */
const issueOf = (shape: Shape, value: Schema.Json, path: ReadonlyArray<string> = []): Issue | undefined => {
  switch (shape.kind) {
    case 'number': {
      if (typeof value !== 'number')
        return { path, message: `${label(path)} is not a number. Enter a ${shape.integer ? 'whole ' : ''}number ${bounds(shape)}, or Reset.` }
      const outside = (shape.minimum !== undefined && value < shape.minimum) || (shape.maximum !== undefined && value > shape.maximum)
      if (outside || (shape.integer && !Number.isInteger(value)))
        return { path, message: `${label(path)} must be a ${shape.integer ? 'whole ' : ''}number ${bounds(shape)}. Enter one in that range, or Reset.` }
      return undefined
    }
    case 'string':
      return shape.secret && typeof value === 'string' && value !== '' && !value.startsWith('secret:')
        ? { path, message: `${label(path)} holds credentials as a reference: enter secret:ALIAS and set NOTRECODE_SECRET_ALIAS in the environment.` }
        : undefined
    case 'nullable':
      return value === null ? undefined : issueOf(shape.inner, value, path)
    case 'object':
      for (const field of shape.fields) {
        const entry = asObject(value)?.[field.name]
        if (entry === undefined) {
          if (field.required) return { path: [...path, field.name], message: `${label([...path, field.name])} is required. Fill it in, or Reset.` }
          continue
        }
        const issue = issueOf(field.shape, entry, [...path, field.name])
        if (issue !== undefined) return issue
      }
      return undefined
    case 'list':
      return asArray(value).reduce<Issue | undefined>((found, entry, index) => found ?? issueOf(shape.item, entry, [...path, String(index)]), undefined)
    case 'record':
      return Object.entries(asObject(value) ?? {}).reduce<Issue | undefined>(
        (found, [key, entry]) =>
          found ??
          (key.trim() === ''
            ? { path, message: `${label(path)} has an entry without a name. Name it, or remove it.` }
            : issueOf(shape.value, entry, [...path, key])),
        undefined,
      )
    case 'union': {
      const variant = shape.variants[variantIndex(shape, value)]
      return variant === undefined ? { path, message: `${label(path)} matches none of its kinds. Pick one, or Reset.` } : issueOf(variant.shape, value, path)
    }
    default:
      return undefined
  }
}

const problemOf = (shape: Shape, value: Schema.Json): string | undefined => issueOf(shape, value)?.message

/**
 * The value at `path` inside `root` replaced by `value`, with a `$on` last segment read as the switch of a value that may
 * be off (`null`): on is its default, off is `null`.
 */
const applyAt = (options: {
  readonly shape: Shape
  readonly root: Schema.Json
  readonly path: ReadonlyArray<string>
  readonly value: Schema.Json
  readonly rootDefault?: Schema.Json
}): Schema.Json => {
  const { shape, root, path, value } = options
  const rootDefault = options.rootDefault ?? null
  const toggled = path.at(-1) === '$on'
  const target = toggled ? path.slice(0, -1) : path
  if (!toggled) return setIn(root, target, value)
  if (value !== true) return setIn(root, target, null)
  const inner = shapeAt(shape, target, root)
  if (target.length === 0 && rootDefault !== null) return rootDefault
  return setIn(root, target, defaultFor(inner?.kind === 'nullable' ? inner.inner : (inner ?? shape)))
}

/** The value at `path` taken out of `root` (an optional field left to its default). */
const omitIn = (value: Schema.Json, path: ReadonlyArray<string>): Schema.Json => {
  const [head, ...rest] = path
  if (head === undefined) return null
  if (Array.isArray(value)) {
    const index = Number(head)
    return rest.length === 0
      ? value.filter((_entry, position) => position !== index)
      : value.map((entry, position) => (position === index ? omitIn(entry, rest) : entry))
  }
  const object = asObject(value) ?? {}
  if (rest.length === 0) return Record.remove(object, head)
  return { ...object, [head]: omitIn(object[head] ?? null, rest) }
}

/** Why text a field cannot hold is refused, under the field. */
const invalidText = (shape: Shape, path: ReadonlyArray<string>): string =>
  `${label(path)} is not valid ${shape.kind === 'json' ? 'JSON' : `for a ${shape.kind}`}. Fix it, or Reset.`

/** Entries of a record value in insertion order; the form edits them as rows. */
const recordEntries = (value: Schema.Json): ReadonlyArray<readonly [string, Schema.Json]> => Object.entries(asObject(value) ?? {})

const removeAt = (value: Schema.Json, key: string): Schema.Json =>
  Array.isArray(value) ? value.filter((_entry, index) => index !== Number(key)) : Object.fromEntries(recordEntries(value).filter(([name]) => name !== key))

/** Reading a setting's shape from its JSON Schema and editing a value of that shape. */
export class SettingShape {
  static readonly of = shapeOf
  static readonly sourceItems = sourceItems
  static readonly sourceKey = sourceKey
  static readonly isWide = isWide
  /** The known ids a declared source answered with in this form, by the source's key. */
  static readonly sourceItemsForKey = (
    context: { readonly sourceOf?: ((source: SettingSource) => ReadonlyArray<SourceItem> | undefined) | undefined },
    source: SettingSource,
  ): ReadonlyArray<SourceItem> => context.sourceOf?.(source) ?? []
  static readonly defaultFor = defaultFor
  static readonly at = shapeAt
  static readonly setIn = setIn
  static readonly getIn = getIn
  static readonly omitIn = omitIn
  static readonly parseText = parseText
  static readonly display = display
  static readonly variantIndex = variantIndex
  static readonly issueOf = issueOf
  static readonly problemOf = problemOf
  static readonly applyAt = applyAt
  static readonly invalidText = invalidText
  static readonly recordEntries = recordEntries
  static readonly listEntries = asArray
  static readonly removeAt = removeAt
}
