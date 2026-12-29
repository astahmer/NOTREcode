import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import { Option, Predicate, Schema } from 'effect'

/**
 * Turns `tools.list` descriptors into a TypeScript module typing every exposed operation by id: input and output as
 * their encoded (JSON) forms, so `client.call('<id>', input)` is typed for first- and third-party operations alike.
 * Pure and deterministic: operations sorted by id, object types used more than once hoisted under a name derived from
 * the first property that holds them. Descriptions and constraints (patterns, bounds) are left to the server's check.
 */

/** The subset of JSON Schema 2020-12 that `Schema.toJsonSchemaDocument` emits. */
interface JsonSchemaNode {
  readonly type?: string | ReadonlyArray<string>
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>
  readonly required?: ReadonlyArray<string>
  readonly additionalProperties?: boolean | JsonSchemaNode
  readonly items?: JsonSchemaNode | false
  readonly prefixItems?: ReadonlyArray<JsonSchemaNode>
  readonly anyOf?: ReadonlyArray<JsonSchemaNode>
  readonly oneOf?: ReadonlyArray<JsonSchemaNode>
  readonly allOf?: ReadonlyArray<JsonSchemaNode>
  readonly enum?: ReadonlyArray<Schema.Json>
  readonly const?: Schema.Json
  readonly $ref?: string
  readonly $defs?: Readonly<Record<string, JsonSchemaNode>>
}

const JsonSchemaNode: Schema.Codec<JsonSchemaNode> = Schema.Struct({
  type: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  properties: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.suspend(() => JsonSchemaNode),
    ),
  ),
  required: Schema.optionalKey(Schema.Array(Schema.String)),
  additionalProperties: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.suspend(() => JsonSchemaNode)])),
  items: Schema.optionalKey(Schema.Union([Schema.Literal(false), Schema.suspend(() => JsonSchemaNode)])),
  prefixItems: Schema.optionalKey(Schema.Array(Schema.suspend(() => JsonSchemaNode))),
  anyOf: Schema.optionalKey(Schema.Array(Schema.suspend(() => JsonSchemaNode))),
  oneOf: Schema.optionalKey(Schema.Array(Schema.suspend(() => JsonSchemaNode))),
  allOf: Schema.optionalKey(Schema.Array(Schema.suspend(() => JsonSchemaNode))),
  enum: Schema.optionalKey(Schema.Array(Schema.Json)),
  const: Schema.optionalKey(Schema.Json),
  $ref: Schema.optionalKey(Schema.String),
  $defs: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.suspend(() => JsonSchemaNode),
    ),
  ),
})

const decodeNode = Schema.decodeUnknownSync(JsonSchemaNode)

export interface GenerateOptions {
  readonly tools: ReadonlyArray<Pick<ToolDescriptor, 'operation' | 'kind' | 'inputSchema' | 'outputSchema'>>
  /**
   * `module` (the SDK's own registry file) exports `ExposedOperations`; `augment` (a plugin author's project) adds the
   * operations to `@notrecode/sdk`'s `OperationRegistry` by declaration merging.
   */
  readonly mode?: 'module' | 'augment'
  /**
   * Ids left out because the SDK's own generated registry already declares them. Augment mode only: re-declaring one
   * would raise `TS2430` on the consumer's declaration merging, so they are skipped and listed in the file's header.
   */
  readonly skipped?: ReadonlyArray<string>
}

const identifier = /^[A-Za-z_$][\w$]*$/u

const propertyKey = (key: string) => (identifier.test(key) ? key : JSON.stringify(key))

const pascal = (text: string) =>
  text
    .split(/[^A-Za-z0-9]+/u)
    .filter(part => part.length > 0)
    .map(part => part[0]!.toUpperCase() + part.slice(1))
    .join('') || 'Type'

const literal = (value: Schema.Json): string =>
  value === null || Predicate.isString(value) || Predicate.isNumber(value) || Predicate.isBoolean(value) ? JSON.stringify(value) : 'unknown'

const union = (members: ReadonlyArray<string>) => {
  const unique = [...new Set(members)]
  if (unique.includes('unknown')) return 'unknown'
  return unique.length === 1 ? unique[0]! : unique.map(member => (member.includes('=>') ? `(${member})` : member)).join(' | ')
}

/** Rendered form of one node: `inline` names nothing (the hoisting key), `text` uses hoisted names. */
interface Rendered {
  readonly inline: string
  readonly text: string
}

const hoistMinimumLength = 48

/** The JSON value type an open object's entries are, declared in the generated module only when one uses it. */
const jsonAlias = 'type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json }'

/**
 * The top-level `$defs` entry a local `$ref` names: the single JSON Pointer token after `#/$defs/`, percent-decoded and
 * unescaped (`~1` is `/`, `~0` is `~`). Anything else names nothing: an external document, a malformed or extra escape,
 * or text that decodes to more than one token.
 */
const definitionName = (ref: string): string | undefined => {
  if (!ref.startsWith('#/$defs/')) return undefined
  const decoded = Option.getOrUndefined(Option.liftThrowable(decodeURIComponent)(ref.slice('#/$defs/'.length)))
  if (decoded === undefined || decoded.includes('/') || /~[^01]|~$/u.test(decoded)) return undefined
  return decoded.replaceAll('~1', '/').replaceAll('~0', '~')
}

const makeRenderer = () => {
  const counts = new Map<string, number>()
  const hoisted = new Map<string, { readonly name: string; readonly text: string }>()
  const usedNames = new Set<string>(['ExposedOperations', 'OperationRegistry', 'Json'])
  let hoisting = false
  let defs: Readonly<Record<string, JsonSchemaNode>> = {}
  const resolving = new Set<string>()
  let openObject = false

  const nameFor = (hint: string) => {
    const base = pascal(hint)
    let name = base
    for (let index = 2; usedNames.has(name); index++) name = `${base}${index}`
    usedNames.add(name)
    return name
  }

  const objectOf = (node: JsonSchemaNode, hint: string): Rendered => {
    const properties = Object.entries(node.properties ?? {})
    const required = new Set(node.required ?? [])
    const rest = Predicate.isObject(node.additionalProperties) && properties.length === 0 ? render(node.additionalProperties, `${hint}Value`) : undefined
    // An object with no declared property, or one whose entries have no type of their own (`Schema.Json`), is a JSON object:
    // what the SDK carries, so its entries are JSON too.
    if (properties.length === 0 && (rest === undefined || rest.inline === 'unknown')) {
      openObject = true
      return { inline: '{ readonly [key: string]: Json }', text: '{ readonly [key: string]: Json }' }
    }
    if (rest !== undefined) return { inline: `{ readonly [key: string]: ${rest.inline} }`, text: `{ readonly [key: string]: ${rest.text} }` }
    const fields = properties.map(([key, value]) => ({ key: `readonly ${propertyKey(key)}${required.has(key) ? '' : '?'}: `, value: render(value, key) }))
    const inline = `{ ${fields.map(field => field.key + field.value.inline).join('; ')} }`
    const text = `{ ${fields.map(field => field.key + field.value.text).join('; ')} }`
    if (inline.length < hoistMinimumLength) return { inline, text }
    if (!hoisting) {
      counts.set(inline, (counts.get(inline) ?? 0) + 1)
      return { inline, text }
    }
    if ((counts.get(inline) ?? 0) < 2) return { inline, text }
    const existing = hoisted.get(inline)
    if (existing !== undefined) return { inline, text: existing.name }
    const tagSchema = node.properties?.['_tag']
    const tag = tagSchema?.const ?? (tagSchema?.enum?.length === 1 ? tagSchema.enum[0] : undefined)
    const name = nameFor(Predicate.isString(tag) ? tag : hint)
    hoisted.set(inline, { name, text })
    return { inline, text: name }
  }

  const render = (node: JsonSchemaNode, hint: string): Rendered => {
    if (node.$ref !== undefined) {
      const name = definitionName(node.$ref)
      const target = name === undefined || !Object.hasOwn(defs, name) ? undefined : defs[name]
      // A recursive definition (`Schema.Json`, a tree) renders its back-reference as `unknown` instead of recursing forever.
      if (name === undefined || target === undefined || resolving.has(name)) return { inline: 'unknown', text: 'unknown' }
      resolving.add(name)
      const rendered = render(target, name)
      resolving.delete(name)
      return rendered
    }
    if (node.const !== undefined) return { inline: literal(node.const), text: literal(node.const) }
    if (node.enum !== undefined) {
      const text = union(node.enum.map(literal))
      return { inline: text, text }
    }
    const alternatives = node.anyOf ?? node.oneOf
    if (alternatives !== undefined) {
      const rendered = alternatives.map(alternative => render(alternative, hint))
      return { inline: union(rendered.map(member => member.inline)), text: union(rendered.map(member => member.text)) }
    }
    if (node.allOf !== undefined) {
      const { allOf, ...base } = node
      // An allOf that only adds checks (a pattern) renders `unknown`; the node's own type carries the shape.
      const parts = [...(base.type === undefined && base.properties === undefined ? [] : [base]), ...allOf]
      const rendered = parts.map(part => render(part, hint)).filter(part => part.inline !== 'unknown')
      if (rendered.length === 0) return { inline: 'unknown', text: 'unknown' }
      return { inline: rendered.map(part => part.inline).join(' & '), text: rendered.map(part => part.text).join(' & ') }
    }
    const types = node.type === undefined ? [] : Predicate.isString(node.type) ? [node.type] : node.type
    if (types.length === 0) return node.properties === undefined ? { inline: 'unknown', text: 'unknown' } : objectOf(node, hint)
    const rendered = types.map((type): Rendered => {
      switch (type) {
        case 'string':
          return { inline: 'string', text: 'string' }
        case 'number':
        case 'integer':
          return { inline: 'number', text: 'number' }
        case 'boolean':
          return { inline: 'boolean', text: 'boolean' }
        case 'null':
          return { inline: 'null', text: 'null' }
        case 'array': {
          if (node.prefixItems !== undefined) {
            const items = node.prefixItems.map(item => render(item, `${hint}Item`))
            const rest = node.items === undefined || node.items === false ? undefined : render(node.items, `${hint}Item`)
            const tuple = (pick: (item: Rendered) => string) =>
              `readonly [${[...items.map(pick), ...(rest === undefined ? [] : [`...ReadonlyArray<${pick(rest)}>`])].join(', ')}]`
            return { inline: tuple(item => item.inline), text: tuple(item => item.text) }
          }
          const item = node.items === undefined || node.items === false ? { inline: 'unknown', text: 'unknown' } : render(node.items, `${hint}Item`)
          return { inline: `ReadonlyArray<${item.inline}>`, text: `ReadonlyArray<${item.text}>` }
        }
        case 'object':
          return objectOf(node, hint)
        default:
          return { inline: 'unknown', text: 'unknown' }
      }
    })
    return { inline: union(rendered.map(member => member.inline)), text: union(rendered.map(member => member.text)) }
  }

  return {
    /** Renders with `defs` in scope; the first pass only counts object shapes, the second hoists the repeated ones. */
    render: (node: JsonSchemaNode, hint: string, scope: { readonly hoisting: boolean }) => {
      hoisting = scope.hoisting
      defs = node.$defs ?? {}
      return render(node, hint).text
    },
    hoisted: () => [...hoisted.values()],
    /** The `Json` declaration an open object needs, or nothing when no rendered type holds one. */
    json: () => (openObject ? [jsonAlias] : []),
  }
}

const header = '// Generated by `pnpm run sdk:gen` from tools.list. Do not edit: change the operation Schema, then regenerate.'

/** The ids the checked-in module exposes, so `--augment` can skip them instead of colliding with its own declarations. */
const exposedIds = (tools: ReadonlyArray<Pick<ToolDescriptor, 'operation'>>) =>
  [
    'export const exposedOperationIds: ReadonlyArray<string> = [',
    // One id per line: two stacks that each add an operation no longer rewrite the same line of this file.
    ...tools.map(tool => `  ${JSON.stringify(tool.operation)},`),
    ']',
  ].join('\n')

const skippedNote = (skipped: ReadonlyArray<string>) =>
  skipped.length === 0
    ? []
    : [
        `// Skipped ${skipped.length} operation id${skipped.length === 1 ? '' : 's'} that @notrecode/sdk already exposes: ${skipped.map(id => JSON.stringify(id)).join(', ')}.`,
      ]

/** The registry module for `tools`, byte-identical for the same descriptors in any order. */
export const generateOperations = (options: GenerateOptions): string => {
  const tools = [...options.tools].sort((left, right) => (left.operation < right.operation ? -1 : left.operation > right.operation ? 1 : 0))
  const schemas = tools.map(tool => ({ tool, input: decodeNode(tool.inputSchema), output: decodeNode(tool.outputSchema) }))
  const renderer = makeRenderer()
  for (const entry of schemas) {
    renderer.render(entry.input, `${entry.tool.operation} input`, { hoisting: false })
    renderer.render(entry.output, `${entry.tool.operation} output`, { hoisting: false })
  }
  const entries = schemas.map(entry => {
    const input = renderer.render(entry.input, `${entry.tool.operation} input`, { hoisting: true })
    const output = renderer.render(entry.output, `${entry.tool.operation} output`, { hoisting: true })
    return `  readonly ${JSON.stringify(entry.tool.operation)}: { readonly kind: ${JSON.stringify(entry.tool.kind)}; readonly input: ${input}; readonly output: ${output} }`
  })
  const aliases = [...renderer.json(), ...renderer.hoisted().map(alias => `export type ${alias.name} = ${alias.text}`)]
  const body = entries.join('\n')
  if (options.mode === 'augment')
    return [
      header,
      '',
      ...skippedNote(options.skipped ?? []),
      ...((options.skipped ?? []).length === 0 ? [] : ['']),
      "import '@notrecode/sdk/registry'",
      '',
      ...aliases,
      '',
      "declare module '@notrecode/sdk/registry' {",
      '  interface OperationRegistry {',
      body.replaceAll(/^/gmu, '  '),
      '  }',
      '}',
      '',
    ].join('\n')
  return [header, '', exposedIds(tools), '', ...aliases, ...(aliases.length === 0 ? [] : ['']), 'export interface ExposedOperations {', body, '}', ''].join(
    '\n',
  )
}
