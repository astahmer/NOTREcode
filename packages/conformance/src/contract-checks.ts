import type { AnyOperation } from '@notrecode/kernel/operation'
import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { optInsOf } from '@notrecode/runtime-contracts/schema-fields'
import { Option, Predicate, Schema, SchemaAST } from 'effect'
import { type CheckResult, type Finding, Results } from './report.ts'

const JsonObject = Schema.Record(Schema.String, Schema.Unknown)
type JsonObject = typeof JsonObject.Type
const asObject = (value: unknown): JsonObject | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(JsonObject)(value))
const JsonText = Schema.fromJsonString(Schema.Json)
const decodeList = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))
const asList = (value: unknown): ReadonlyArray<unknown> => Option.getOrElse(decodeList(value), () => [])

/** The document `notre ops describe` and `tools.list` publish: JSON Schema 2020-12 with shared definitions under `$defs`. */
const jsonSchemaOf = (codec: Schema.Top): JsonObject => {
  const document = Schema.toJsonSchemaDocument(codec)
  const definitions = Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', ...document.schema, ...definitions }
}

const error = (operation: string, message: string, fix: string): Finding => ({ severity: 'error', operation, message, fix })
const warn = (operation: string, message: string, fix: string): Finding => ({ severity: 'warn', operation, message, fix })

const thrown = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

const skippedKeys = new Set(['annotations', 'checks', 'context', 'encodingChecks', 'run', 'encodingRun'])

/**
 * Declarations (`Schema.declare`, custom classes) that no JSON codec covers: Effect derives `Json` for them, so the
 * schema reads `{}` and encoding a real value fails at the transport with "Expected JSON value". Classes encode through
 * their struct (`encoding`), built-ins (`Date`, `Uint8Array`, `URL`) carry a `toCodecJson` annotation.
 */
const opaqueDeclarations = <A>(root: A): ReadonlyArray<string> => {
  const seen = new WeakSet<object>()
  const found: Array<string> = []
  const visit = <A>(value: A, depth: number): void => {
    if (depth > 40 || typeof value !== 'object' || value === null || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    const tag = '_tag' in value ? value._tag : undefined
    if (tag === 'Declaration') {
      const annotations = 'annotations' in value ? asObject(value.annotations) : undefined
      const encoded = 'encoding' in value && value.encoding !== undefined
      if (!encoded && annotations?.['toCodecJson'] === undefined && annotations?.['toCodec'] === undefined)
        found.push(typeof annotations?.['identifier'] === 'string' ? annotations['identifier'] : 'an anonymous Schema.declare')
    }
    if (tag === 'Suspend' && 'thunk' in value && typeof value.thunk === 'function') visit(value.thunk(), depth + 1)
    for (const [key, child] of Object.entries(value)) if (!skippedKeys.has(key)) visit(child, depth + 1)
  }
  visit(root, 0)
  return found
}

/**
 * Every codec of every contract becomes a JSON Schema and that schema survives a JSON round trip: what crosses
 * processes, machines and languages (the transport, MCP, the SDK, isolated plugins) is described by it.
 */
const checkContractsSerialize = (operations: ReadonlyArray<AnyOperation>): CheckResult => {
  const findings = operations.flatMap(operation => {
    const codecs: ReadonlyArray<readonly [string, Schema.Top | undefined]> = [
      ['input', operation.input],
      ['output', operation.output],
      ['error', operation.error],
    ]
    return codecs.flatMap(([part, codec]) => {
      if (codec === undefined) return []
      const opaque = opaqueDeclarations(codec.ast)
      if (opaque.length > 0)
        return [
          error(
            operation.id,
            `its ${part} holds a type with no JSON form (${opaque.join(', ')})`,
            'Use a serializable Schema (Struct, Literals, Date, Uint8Array…) or give the declaration a toCodecJson annotation.',
          ),
        ]
      try {
        const document = jsonSchemaOf(codec)
        const text = JSON.stringify(document)
        return JSON.stringify(Schema.decodeUnknownSync(JsonText)(text)) === text
          ? []
          : [
              error(
                operation.id,
                `its ${part} JSON Schema does not survive a JSON round trip`,
                'Replace non-JSON values (functions, symbols, undefined) in annotations.',
              ),
            ]
      } catch (cause) {
        return [
          error(
            operation.id,
            `its ${part} Schema has no JSON Schema: ${thrown(cause)}`,
            `Describe the ${part} with serializable Effect Schema types (Struct, Union, Literals, Array…); declare a custom type with a JSON Schema annotation.`,
          ),
        ]
      }
    })
  })
  const malformed = operations.flatMap(operation => [
    ...(/^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)+$/u.test(operation.id)
      ? []
      : [
          error(
            operation.id,
            'the id is not `<group>.<verb>` in camelCase segments',
            'Rename it like `notes.list` or `reviews.requestChanges`; ids become CLI paths and tool names.',
          ),
        ]),
    ...((operation.description ?? '').trim() === ''
      ? [error(operation.id, 'it has no description', 'Describe what it does: agents, `notre --help`, MCP and the docs all show it.')]
      : []),
  ])
  return Results.of('contracts-serialize', [...findings, ...malformed])
}

const consent = /\bruns? only when\b/iu

const toolExposures = (exposures: ReadonlyArray<Exposure>) =>
  new Map(exposures.flatMap(entry => (entry._tag === 'Tool' ? [[entry.operation, entry] as const] : [])))

/** A mutation says in its description when it runs, so an agent never calls it unasked (AGENTS.md, writing plugins 2). */
const checkWritesSayWhen = (operations: ReadonlyArray<AnyOperation>, exposures: ReadonlyArray<Exposure>): CheckResult => {
  const tools = toolExposures(exposures)
  const findings = operations.flatMap(operation =>
    operation.kind !== 'mutation' || tools.get(operation.id)?.readOnly === true || consent.test(operation.description ?? '')
      ? []
      : [
          error(
            operation.id,
            'this mutation does not say when it runs',
            'End its description with "Runs only when the person asked." (or "…the person or an agent asked.").',
          ),
        ],
  )
  return Results.of('writes-say-when', findings)
}

const destructiveVerb = /^(?:remove|delete|purge|drop|reset|wipe|destroy|clear|prune|uninstall|discard|forget)/iu

/** A Boolean the caller sets or leaves out: no default when it is decoded or built, and none announced in its JSON Schema. */
const isBareBoolean = ({ type }: SchemaAST.PropertySignature) =>
  SchemaAST.isBoolean(type) &&
  type.encoding === undefined &&
  type.context?.constructorDefault === undefined &&
  type.annotations?.['default'] === undefined &&
  type.context?.annotations?.['default'] === undefined

/**
 * Whether the operation asks a person exactly when one of its own fields is true, and leaving that field out never means
 * yes: `device.close` powers a device off only with `shutdown: true`, and takes it off the panel without. Every field it
 * names has to hold, since each of them alone sets off the question.
 */
const asksOnlyOptedIn = ({ asksAs, input: { ast } }: AnyOperation) => {
  if (asksAs === undefined || Predicate.isString(asksAs) || !('onlyWith' in asksAs) || !SchemaAST.isObjects(ast)) return false
  const { propertySignatures } = ast
  return asksAs.onlyWith.length > 0 && asksAs.onlyWith.every(name => propertySignatures.some(field => field.name === name && isBareBoolean(field)))
}

/**
 * A destructive operation takes an explicit opt-in field with no default (`confirm: true`), so neither an agent nor a
 * script destroys anything by leaving a field out. An exposure marked `destructive` without it is an error; a
 * destructive-sounding verb without it is a warning for the reviewer. Since M72 (D170) `--yes` sets only a field named
 * `confirm`/`yes` or declared `ConfirmOptIn`: an undeclared `true`-only field still counts as the opt-in (a plugin written
 * before it keeps passing), with a warning that `--yes` no longer sets it; a declared plain opt-in (`unredacted`) is no
 * confirmation and does not count. An operation that destroys something only with a named field true may name that field
 * in `asksAs.onlyWith` instead (`asksOnlyOptedIn`).
 */
const checkDestructiveConfirm = (operations: ReadonlyArray<AnyOperation>, exposures: ReadonlyArray<Exposure>): CheckResult => {
  const tools = toolExposures(exposures)
  const findings = operations.flatMap(operation => {
    if (operation.kind !== 'mutation') return []
    const optIns = optInsOf(jsonSchemaOf(operation.input))
    const undeclared = optIns
      .filter(each => each.role === 'undeclared')
      .map(each =>
        warn(
          operation.id,
          `its \`true\`-only field \`${each.key}\` is neither named \`confirm\` nor declared, so \`notre\` gives it a flag of its own and --yes never sets it`,
          'Declare it `ConfirmOptIn` (@notrecode/kernel/operation) if it is the confirmation --yes gives, `PlainOptIn` if it is a choice of its own, or make it a Boolean.',
        ),
      )
    const marked = tools.get(operation.id)?.destructive === true
    const verb = operation.id.split('.').at(-1) ?? ''
    if (!marked && !destructiveVerb.test(verb)) return undeclared
    if (optIns.some(each => each.role !== 'opt-in') || asksOnlyOptedIn(operation)) return undeclared
    return marked
      ? [
          error(
            operation.id,
            'it is marked destructive but takes no opt-in',
            'Add `confirm: Schema.Literal(true)` (required, no default) to its input, or declare its opt-in `ConfirmOptIn`; `notre` sets it with --yes. If only one Boolean field makes it destructive, name that field in `asksAs.onlyWith` and give it no default.',
          ),
        ]
      : [
          warn(
            operation.id,
            `"${verb}" sounds destructive and it takes no opt-in`,
            'Add `confirm: Schema.Literal(true)` to its input, or classify it as reversible in its description.',
          ),
        ]
  })
  return Results.of('destructive-confirm', findings)
}

const resolve = (root: JsonObject, node: JsonObject): JsonObject => {
  const ref = node['$ref']
  if (typeof ref !== 'string' || !ref.startsWith('#/$defs/')) return node
  const target = asObject(asObject(root['$defs'])?.[ref.slice('#/$defs/'.length)])
  return target === undefined ? node : resolve(root, target)
}

/** The tagged object branches of an error schema, with their tag: one per error class. */
const taggedBranches = (root: JsonObject, raw: JsonObject, depth = 0): ReadonlyArray<{ readonly tag: string; readonly node: JsonObject }> => {
  if (depth > 8) return []
  const node = resolve(root, raw)
  const branches = [...asList(node['anyOf']), ...asList(node['oneOf'])].flatMap(branch => {
    const object = asObject(branch)
    return object === undefined ? [] : taggedBranches(root, object, depth + 1)
  })
  const tagNode = asObject(asObject(node['properties'])?.['_tag'])
  if (tagNode === undefined) return branches
  const tag = typeof tagNode['const'] === 'string' ? tagNode['const'] : String(asList(tagNode['enum'])[0] ?? '?')
  return [...branches, { tag, node }]
}

/** Every typed error an operation can fail with carries a `hint`: the recovery path, never a dead end (AGENTS.md 4). */
const checkErrorsHint = (operations: ReadonlyArray<AnyOperation>): CheckResult => {
  const findings = operations.flatMap(operation => {
    if (operation.error === undefined) return []
    let root: JsonObject
    try {
      root = jsonSchemaOf(operation.error)
    } catch {
      // contracts-serialize already reports a schema with no JSON form.
      return []
    }
    return taggedBranches(root, root).flatMap(branch =>
      asObject(branch.node['properties'])?.['hint'] === undefined
        ? [
            error(
              operation.id,
              `error ${branch.tag} has no hint field`,
              `Add \`hint: Schema.String\` to ${branch.tag} and fill it with what to change or run next.`,
            ),
          ]
        : [],
    )
  })
  return Results.of('errors-hint', findings)
}

/**
 * Every operation is classified: offered as a tool (agent tool, MCP tool, `notre` command and palette action from one
 * entry), served as a resource, or kept internal with a reason (golden rule 3).
 */
const checkExposureClassified = (operations: ReadonlyArray<AnyOperation>, exposures: ReadonlyArray<Exposure>, note?: string): CheckResult => {
  const classified = new Set(
    exposures.flatMap(entry => (entry._tag === 'Resource' ? [entry.read, ...(entry.watch === undefined ? [] : [entry.watch])] : [entry.operation])),
  )
  const findings = operations.flatMap(operation =>
    classified.has(operation.id)
      ? []
      : [
          error(
            operation.id,
            'it is neither exposed nor internal',
            "Return `exposeTools({ name, entries: [{ _tag: 'Tool', operation }] })` from the setup, or an `Internal` entry with the reason it stays local.",
          ),
        ],
  )
  return Results.of('exposure-classified', findings, note)
}

/** The contract checks, each over a plugin's operations (and the exposure entries that classify them). */
export const ContractChecks = {
  serialize: checkContractsSerialize,
  writesSayWhen: checkWritesSayWhen,
  destructiveConfirm: checkDestructiveConfirm,
  errorsHint: checkErrorsHint,
  exposureClassified: checkExposureClassified,
}
