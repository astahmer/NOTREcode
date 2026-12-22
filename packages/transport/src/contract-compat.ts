import { Codecs } from '@notrecode/kernel/codecs'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { Effect, Option, Predicate, Record, Schema } from 'effect'
import { contractOf, ContractManifestSchema, type OperationContract } from './contracts.ts'

/**
 * Whether a caller holding one contract of an operation may call a server holding another: loaded only once two
 * fingerprints differ. It compares the JSON Schemas both sides generate from their Effect Schemas and fails closed: a
 * keyword it does not know, a shape it cannot follow or a comparison that grows too large reads as incompatible.
 *
 * Every rule leans on how those Schemas run: an encoder writes only the fields it declares, and a decoder drops the
 * fields it does not know. So a field only the server's *output* has is dropped by an older client, as it would be by
 * any reader; a field only the client's *input* has would be dropped by the server without a word, and is refused.
 */
type Node = typeof Schema.JsonObject.Type

/** What a reader may lose: nothing, or the fields it does not know except the one that tells a union's members apart. */
type Drops = { readonly _tag: 'None' } | { readonly _tag: 'Unknown'; readonly except: string | undefined }

interface Comparison {
  readonly writer: Node
  readonly reader: Node
  /** The pairs of referenced schemas being compared above this one: meeting one again is a recursive type, and holds. */
  readonly above: ReadonlySet<string>
  readonly drops: Drops
  readonly path: string
}

const annotations = new Set(['$schema', '$defs', '$comment', 'title', 'description', 'examples', 'default', 'readOnly', 'writeOnly', 'contentEncoding'])
const followed = new Set(
  (
    'type enum anyOf allOf $ref pattern format properties required additionalProperties items prefixItems ' +
    'minimum maximum exclusiveMinimum exclusiveMaximum minLength maxLength minItems maxItems'
  ).split(' '),
)
const lowerBounds = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems']
const upperBounds = ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems']
/** Pairs compared before giving up: seven times what the repository's largest contract takes (`plans.get`, 2,845 on 2026-12-22). */
const budget = 20_000

const isNode = (value: unknown): value is Node => Predicate.isObject(value)
const nodes = (value: Schema.Json | undefined): ReadonlyArray<Node> => (Array.isArray(value) ? value.filter(isNode) : [])
const strings = (value: Schema.Json | undefined): ReadonlyArray<string> => (Array.isArray(value) ? value.filter(Predicate.isString) : [])
const constraints = (node: Node) => Object.keys(node).filter(key => !annotations.has(key))
const membersOf = (node: Node) => (node.anyOf === undefined ? undefined : nodes(node.anyOf))

const sorted = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) return value.map(sorted)
  if (!isNode(value)) return value
  const keys = Object.keys(value).toSorted((left, right) => (left < right ? -1 : 1))
  return Record.fromEntries(keys.map(key => [key, sorted(value[key] ?? null)]))
}

/** The same text and no reference in it: a `$ref` names a definition that may itself differ between the two documents. */
const identical = (left: Schema.Json | undefined, right: Schema.Json | undefined) => {
  if (left === undefined || right === undefined) return left === right
  const text = JSON.stringify(sorted(left))
  return text === JSON.stringify(sorted(right)) && !text.includes('"$ref"')
}

/** The property whose values tell a union's object members apart (`_tag`), when one does. */
const tagOf = (members: ReadonlyArray<Node>): string | undefined => {
  const [first, ...rest] = members
  if (first === undefined) return undefined
  const valuesAt = (member: Node, key: string) => {
    const property = isNode(member.properties) ? member.properties[key] : undefined
    return strings(member.required).includes(key) && isNode(property) ? strings(property.enum) : []
  }

  return strings(first.required).find(key => {
    const values = [first, ...rest].map(member => valuesAt(member, key))
    return values.every(own => own.length > 0) && new Set(values.flat()).size === values.flat().length
  })
}

/** Whether no value `writer` writes can be read as `member` with a part of it lost: only an object or a list has parts. */
const apart = (writer: Node, member: Node | undefined) => {
  if (!Predicate.isString(writer.type)) return false
  if (writer.type !== 'object' && writer.type !== 'array') return true
  if (member === undefined || (member.type !== undefined && member.type !== writer.type)) return member !== undefined
  const written = isNode(writer.properties) ? writer.properties : undefined
  if (written === undefined || !isNode(member.properties)) return false
  const asked = member.properties
  return strings(member.required).some(key => {
    const from = written[key]
    const to = asked[key]
    if (from === undefined) return !isNode(writer.additionalProperties)
    if (!isNode(from) || !isNode(to)) return false
    const types = [from.type, to.type].map(type => (type === 'integer' ? 'number' : type))
    if (types.every(Predicate.isString) && types[0] !== types[1]) return true
    if (!Array.isArray(from.enum) || !Array.isArray(to.enum)) return false
    const taken = new Set(to.enum)
    return !from.enum.some(value => taken.has(value))
  })
}

const compare = (roots: { readonly writer: Node; readonly reader: Node }, top: Drops): string | undefined => {
  let left = budget

  const resolve = (root: Node, node: Node): Node | undefined => {
    let at: Schema.Json | undefined = node
    for (let hops = 0; hops < 32 && isNode(at) && Predicate.isString(at.$ref); hops++) {
      if (!at.$ref.startsWith('#/')) return undefined
      at = at.$ref
        .slice(2)
        .split('/')
        .map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))
        .reduce<Schema.Json | undefined>((value, part) => (isNode(value) ? value[part] : undefined), root)
    }
    return isNode(at) && at.$ref === undefined ? at : undefined
  }

  const inUnion = (members: ReadonlyArray<Node>, root: Node, drops: Drops): Drops => {
    const objects = members.map(member => resolve(root, member)).filter(member => member?.type === 'object')
    if (drops._tag === 'None' || objects.length < 2) return drops
    const tag = tagOf(objects.filter(isNode))
    return tag === undefined ? { _tag: 'None' } : { _tag: 'Unknown', except: tag }
  }

  const read = (options: Comparison): string | undefined => {
    const { path } = options
    if (--left < 0) return 'the contracts are too large to compare'
    const writer = resolve(roots.writer, options.writer)
    const reader = resolve(roots.reader, options.reader)
    if (writer === undefined || reader === undefined) return `${path} refers to a schema that is not there`
    let { above } = options
    if (options.writer.$ref !== undefined || options.reader.$ref !== undefined) {
      const pair = JSON.stringify([options.writer, options.reader, options.drops])
      if (above.has(pair)) return undefined
      above = new Set([...above, pair])
    }
    const deeper = (next: Pick<Comparison, 'writer' | 'reader' | 'path'> & { readonly drops?: Drops }) => read({ drops: options.drops, above, ...next })

    // A reader that constrains nothing takes any value; a writer of `not: {}` writes none.
    if (constraints(reader).length === 0) return undefined
    if (isNode(writer.not) && Object.keys(writer.not).length === 0) return undefined
    if ([...constraints(writer), ...constraints(reader)].some(key => !followed.has(key)))
      return identical(writer, reader) ? undefined : `${path} changed in a way this client cannot compare`

    const written = membersOf(writer)
    if (written !== undefined) {
      if (constraints(writer).length > 1) return identical(writer, reader) ? undefined : `${path} changed in a way this client cannot compare`
      const drops = inUnion(written, roots.writer, options.drops)
      return firstReason(written, member => deeper({ writer: member, reader, path, drops }))
    }
    const readable = membersOf(reader)
    if (readable !== undefined) {
      if (constraints(reader).length > 1) return identical(writer, reader) ? undefined : `${path} changed in a way this client cannot compare`
      const drops = inUnion(readable, roots.reader, options.drops)
      // A decoder takes the first member that fits: one that may take the value and lose part of it hides a later one.
      for (const member of readable) {
        if (deeper({ writer, reader: member, path, drops }) === undefined) return undefined
        if (!apart(writer, resolve(roots.reader, member))) return `${path} may be read as another member of a union`
      }
      return `${path} may hold a value the other side does not read`
    }
    return values(writer, reader, path) ?? (reader.type === 'array' ? array(writer, reader) : reader.type === 'object' ? object(writer, reader) : undefined)

    function array(from: Node, to: Node): string | undefined {
      const heads = [nodes(from.prefixItems), nodes(to.prefixItems)] as const
      if (heads[0].length !== heads[1].length) return `${path} has another number of positions`
      const head = firstReason(heads[0], (item, index) => deeper({ writer: item, reader: heads[1][index] ?? {}, path: `${path}[${String(index)}]` }))
      if (head !== undefined) return head
      if (isNode(from.items) && isNode(to.items)) return deeper({ writer: from.items, reader: to.items, path: `${path}[]` })
      return from.items === to.items || (to.items === undefined && heads[1].length === 0) ? undefined : `${path} has other items`
    }

    function object(from: Node, to: Node): string | undefined {
      const missing = strings(to.required).find(key => !strings(from.required).includes(key))
      if (missing !== undefined) return `${path}.${missing} is required on one side only`
      const known = isNode(to.properties) ? to.properties : {}
      const rest = isNode(to.additionalProperties) ? to.additionalProperties : undefined
      // A record or an open object writes keys nobody declared, so only a reader of the same shape takes them.
      if (!isNode(from.properties)) {
        if (Object.keys(known).length > 0 || isNode(from.additionalProperties) !== (rest !== undefined)) return `${path} changed between a record and fields`
        return isNode(from.additionalProperties) && rest !== undefined
          ? deeper({ writer: from.additionalProperties, reader: rest, path: `${path}.*` })
          : undefined
      }
      if (isNode(from.additionalProperties)) return identical(from, to) ? undefined : `${path} changed in a way this client cannot compare`

      return firstReason(Object.entries(from.properties), ([key, property]) => {
        const field = `${path}.${key}`
        const target = known[key] ?? rest
        if (isNode(property) && isNode(target)) return deeper({ writer: property, reader: target, path: field })
        if (target !== undefined || !isNode(property)) return `${field} changed in a way this client cannot compare`
        return options.drops._tag === 'Unknown' && options.drops.except !== key ? undefined : `${field} is not known to the other side`
      })
    }
  }

  return read({ ...roots, above: new Set(), drops: top, path: 'it' })
}

const firstReason = <A>(items: ReadonlyArray<A>, reason: (item: A, index: number) => string | undefined): string | undefined => {
  for (const [index, item] of items.entries()) {
    const found = reason(item, index)
    if (found !== undefined) return found
  }
  return undefined
}

/** The scalar rules: the type, the allowed values and the bounds; a reader may only be as strict as the writer. */
const values = (writer: Node, reader: Node, path: string): string | undefined => {
  if (writer.type !== reader.type && !(writer.type === 'integer' && reader.type === 'number')) return `${path} has another type`
  if (Array.isArray(reader.enum)) {
    const taken = new Set(reader.enum)
    if (!Array.isArray(writer.enum) || !writer.enum.every(value => taken.has(value))) return `${path} may hold a value the other side does not know`
  }
  const tighter = (key: string, holds: (written: number, asked: number) => boolean) => {
    const asked = reader[key]
    const written = writer[key]
    return asked !== undefined && !(Predicate.isNumber(asked) && Predicate.isNumber(written) && holds(written, asked))
  }
  const bound =
    lowerBounds.find(key => tighter(key, (written, asked) => written >= asked)) ?? upperBounds.find(key => tighter(key, (written, asked) => written <= asked))
  if (bound !== undefined) return `${path} is limited further (${bound})`
  const rule = ['pattern', 'format', 'allOf'].find(key => reader[key] !== undefined && !identical(writer[key], reader[key]))
  return rule === undefined ? undefined : `${path} is limited further (${rule})`
}

/** Why a caller on `client` may not call a server on `server`, in words; undefined when every call and answer is read as it was written. */
export const incompatibility = (client: OperationContract, server: OperationContract): string | undefined => {
  if (client.kind !== server.kind) return `it was a ${client.kind} and is now a ${server.kind}`
  // An idempotent write needs no key; a key is no promise about a repeat that carries another one.
  if (client.repeats !== undefined && server.repeats !== client.repeats && server.repeats !== 'idempotent')
    return 'this client sends it again after a lost connection, and the server does not promise that is safe'
  const input = compare({ writer: client.input, reader: server.input }, { _tag: 'None' })
  if (input !== undefined) return `the server reads the input otherwise: ${input}`
  const unknownFields: Drops = { _tag: 'Unknown', except: undefined }
  const output = compare({ writer: server.output, reader: client.output }, unknownFields)
  if (output !== undefined) return `this client reads the output otherwise: ${output}`
  if (server.error === undefined) return undefined
  if (client.error === undefined) return 'the server can fail with an error this client does not know'
  const error = compare({ writer: server.error, reader: client.error }, unknownFields)
  return error === undefined ? undefined : `this client reads the error otherwise: ${error}`
}

/** Compares this client's definition with the contract a server answered `operations.contracts` with. */
export const compareServed = Effect.fn('contract comparison')(function* (options: {
  readonly operation: AnyOperation
  /** The fingerprint the server announced: another one in its answer is another generation's contract. */
  readonly remote: string
  readonly answer: Schema.Json
}) {
  const { operation, remote } = options
  const manifest = Option.getOrUndefined(Schema.decodeUnknownOption(Codecs.json(ContractManifestSchema))(options.answer))
  const served = manifest?.operations.find(contract => contract.id === operation.id && contract.fingerprint === remote)
  if (served === undefined) return 'the server did not show the contract it announced'

  return incompatibility(yield* contractOf(operation), served)
})
