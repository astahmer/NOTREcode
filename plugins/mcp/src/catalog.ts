import { type AnyOperation, isUnaryOperation, Kernel } from '@maocode/kernel'
import { Context, Effect, Option, Schema } from 'effect'
import { type Exposure, type ResourceDescriptor, type ToolDescriptor, type ToolExposure, toolsExposed, type ToolsListInput } from './contracts.ts'

/**
 * What the harness offers out of the box: reads of its own state, starting a thread and posting to it (what a remote
 * MCP caller needs to drive work), and the live lists as resources. Operations that are not loaded are skipped.
 */
export const defaultExposures: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'runtime.info' },
  {
    _tag: 'Internal',
    operation: 'notifications.audience',
    reason:
      'The routing and inbox adapters resolve an audience in-process when they publish an event; a transport caller must not enumerate recipients, infer a thread audience or read a team roster.',
  },
  { _tag: 'Tool', operation: 'threads.list' },
  { _tag: 'Tool', operation: 'threads.get' },
  { _tag: 'Tool', operation: 'threads.search' },
  { _tag: 'Tool', operation: 'messages.list' },
  { _tag: 'Tool', operation: 'runs.list' },
  { _tag: 'Tool', operation: 'runs.get' },
  // `mao inbox` is the list: the bare word runs this read with its own flags (`--status all`), and its help still lists
  // the verbs below it (`cli.default`). `mao inbox list` is the same read under its own name, `mao notifications list`
  // is the same rows under the notification center's own group (QA remote #8), and `i` is the letter the exposure claims
  // for the group word the bare call already runs: `mao i` is `mao inbox`, so the shortcut is declared where the command is.
  {
    _tag: 'Tool',
    operation: 'inbox.list',
    cli: { aliases: ['i', ['notifications', 'list']], positional: ['status'], default: true, capabilities: [] },
  },
  // The two writes behind `inbox read`: ids to mark read, then every unread row. Generated, like the read above, so the
  // CLI keeps no renderer of its own for the inbox.
  { _tag: 'Tool', operation: 'inbox.markRead', cli: { path: ['inbox', 'read'], positional: ['ids'], capabilities: [] } },
  { _tag: 'Tool', operation: 'inbox.markAllRead', cli: { path: ['inbox', 'read-all'], capabilities: [] } },
  { _tag: 'Tool', operation: 'inbox.counts' },
  { _tag: 'Tool', operation: 'tools.list' },
  {
    _tag: 'Internal',
    operation: 'tools.ids',
    reason: 'the selection of tools.list without its JSON Schemas: agent-loop, tools.search and the runtime server call it; tools.list is the exposed read',
  },
  { _tag: 'Tool', operation: 'tools.search', cli: { positional: ['query'] } },
  { _tag: 'Tool', operation: 'tools.describe', cli: { positional: ['operations'] } },
  { _tag: 'Tool', operation: 'tools.call', cli: { positional: ['operation'], flags: { input: { name: 'input', aliases: ['input-value'] } } } },
  {
    _tag: 'Tool',
    operation: 'tools.surface',
    cli: { positional: ['channel'] },
    render: {
      _tag: 'Text',
      lines: [
        '{channel}: {mode} ({reason})',
        'lists {tools|count} tools (~{estimatedTokens} tokens), {deferred} through tools.search/describe/call; flat: ~{flatEstimatedTokens} tokens',
        { each: 'tools', lines: ['  {operation}'] },
      ],
    },
  },
  { _tag: 'Tool', operation: 'mcp.servers.list' },
  { _tag: 'Tool', operation: 'events.recent' },
  { _tag: 'Tool', operation: 'threads.create' },
  { _tag: 'Tool', operation: 'messages.send' },
  {
    _tag: 'Resource',
    uri: 'maocode://threads',
    name: 'threads',
    description: 'Threads, most recently updated first.',
    read: 'threads.list',
    watch: 'threads.watch',
  },
  { _tag: 'Resource', uri: 'maocode://runs', name: 'runs', description: 'Durable runs and their states.', read: 'runs.list', watch: 'runs.watch' },
  {
    _tag: 'Resource',
    uri: 'maocode://inbox',
    name: 'inbox',
    description: "The caller's attention inbox: approvals, failures, finished runs and mentions.",
    read: 'inbox.list',
    watch: 'inbox.watch',
  },
  {
    _tag: 'Resource',
    uri: 'maocode://events',
    name: 'events',
    description: 'Recent harness events (MCP notifications, plugin events).',
    read: 'events.recent',
    watch: 'events.watch',
  },
]

const toJson = Schema.decodeUnknownOption(Schema.Json)

/**
 * A codec's schema document never changes, and a generation resolves one per exposed operation on every `tools.list`,
 * `tools.surface`, `tools.describe` and `tools.call`: 533 descriptors cost 25.5 ms to rebuild that way. Held per codec
 * identity, which a reload replaces along with the operations it describes.
 */
const schemaByCodec = new WeakMap<Schema.Top, Schema.Json>()

/** A JSON Schema 2020-12 document for one codec, shaped exactly like `mao ops describe` prints it. */
export const jsonSchemaOf = (codec: Schema.Top): Schema.Json => {
  const cached = schemaByCodec.get(codec)
  if (cached !== undefined) return cached
  const document = Schema.toJsonSchemaDocument(codec)
  const definitions = Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }
  const schema = Option.getOrElse(toJson({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...document.schema, ...definitions }), () => ({}))
  schemaByCodec.set(codec, schema)
  return schema
}

/**
 * Where the catalog reports each tool it describes, so a boot that serves no MCP can prove it described none: a
 * `Context` service a test provides its own layer for, never a module-level counter.
 */
export class ToolDescribes extends Context.Service<ToolDescribes, { readonly describe: (operation: string) => void }>()('maocode/mcp/ToolDescribes') {}

const describeTool = (operation: AnyOperation, exposure: ToolExposure | undefined, describes: ToolDescribes['Service'] | undefined): ToolDescriptor => {
  const kind = operation.kind === 'query' ? 'query' : 'mutation'
  describes?.describe(operation.id)
  // A descriptor carries a title, a render spec, CLI naming or completions only when the exposure sets them.
  const optional: { -readonly [Key in 'title' | 'render' | 'cli' | 'complete' | 'audience']?: ToolDescriptor[Key] } = {}
  if (exposure?.title !== undefined) optional.title = exposure.title
  if (exposure?.render !== undefined) optional.render = exposure.render
  if (exposure?.cli !== undefined) optional.cli = exposure.cli
  if (exposure?.complete !== undefined) optional.complete = exposure.complete
  if (exposure?.audience !== undefined) optional.audience = exposure.audience
  return {
    operation: operation.id,
    kind,
    description: operation.description ?? operation.id,
    readOnly: exposure?.readOnly ?? kind === 'query',
    destructive: exposure?.destructive ?? false,
    inputSchema: jsonSchemaOf(operation.input),
    outputSchema: jsonSchemaOf(operation.output),
    ...optional,
  }
}

interface SelectedTool {
  readonly operation: AnyOperation
  readonly exposure: ToolExposure | undefined
}

/**
 * The marked exposures (plus `include`) resolved against the unary operations this generation serves: what `tools.list`
 * and `tools.ids` both start from, without building a JSON Schema.
 */
const selectTools = (input: ToolsListInput) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const registry = new Map((yield* kernel.operations).map(operation => [operation.id, operation]))
    const marked = yield* kernel.invoke(toolsExposed, {})
    const excluded = (id: string) => (input.exclude ?? []).some(pattern => ToolCatalog.matchesToolPattern(pattern, id))
    const wanted = (id: string) => (input.operations === undefined || input.operations.includes(id)) && !excluded(id)
    // Two entries for one operation merge, the later one's fields winning: a plugin may add a `render` to a default entry.
    const markedTools = new Map<string, ToolExposure>()
    for (const entry of marked) if (entry._tag === 'Tool') markedTools.set(entry.operation, { ...markedTools.get(entry.operation), ...entry })
    const ids =
      input.scope === 'all'
        ? [...registry.keys()]
        : [...markedTools.keys(), ...[...registry.keys()].filter(id => (input.include ?? []).some(pattern => ToolCatalog.matchesToolPattern(pattern, id)))]
    const entries = [...new Set(ids)]
      .filter(wanted)
      .sort()
      .flatMap((id): ReadonlyArray<SelectedTool> => {
        const operation = registry.get(id)
        return operation === undefined || !isUnaryOperation(operation) ? [] : [{ operation, exposure: markedTools.get(id) }]
      })
    const resources = marked.flatMap((entry): ReadonlyArray<ResourceDescriptor> => {
      if (entry._tag !== 'Resource') return []
      const read = registry.get(entry.read)
      if (read === undefined || !isUnaryOperation(read) || excluded(entry.read)) return []
      const watch = entry.watch === undefined ? undefined : registry.get(entry.watch)
      return [
        {
          uri: entry.uri,
          name: entry.name,
          description: entry.description ?? read.description ?? entry.name,
          read: entry.read,
          readInput: entry.readInput ?? {},
          watch: watch === undefined || watch.kind !== 'subscription' ? null : watch.id,
          watchInput: entry.watchInput ?? {},
        },
      ]
    })
    return { entries, resources }
  })

/**
 * `tools.list`: the marked exposures (plus `include`), resolved against the operations this generation serves. Its JSON
 * Schemas are built here and nowhere earlier: a command that serves no MCP never describes a tool.
 */
export const listTools = (input: ToolsListInput) =>
  Effect.gen(function* () {
    const describes = Option.getOrUndefined(yield* Effect.serviceOption(ToolDescribes))
    const selected = yield* selectTools(input)
    return {
      tools: selected.entries.map(entry => describeTool(entry.operation, entry.exposure, describes)),
      resources: selected.resources,
    }
  })

/** `tools.ids`: the same selection, keeping only the ids: no JSON Schema is built. */
const listToolIds = Effect.fn('tool ids list')(function* (input: ToolsListInput) {
  const selected = yield* selectTools(input)
  const kernel = yield* Kernel
  const served = new Set((yield* kernel.operations).map(operation => operation.id))
  // A plugin's own views' operations: reached by a client granted `@tools`, never listed as tools.
  const views = (yield* kernel.invoke(toolsExposed, {})).flatMap(entry => (entry._tag === 'View' && served.has(entry.operation) ? [entry.operation] : []))
  return { operations: selected.entries.map(entry => entry.operation.id), views: [...new Set(views)].sort() }
})

/** The catalog every caller starts from: the selection without schemas (`select`), and its ids (`ids`). */
export class ToolCatalog {
  /**
   * The one pattern language `include`, `exclude` and `--expose` share: an exact operation id, or `prefix.*` for every id
   * under that prefix (`threads.*`, never `threads` itself, which is no id). The CLI asks it which `--expose` patterns
   * select nothing, so the answer is the rule the selection itself applies.
   */
  static readonly matchesToolPattern = (pattern: string, id: string) => (pattern.endsWith('.*') ? id.startsWith(pattern.slice(0, -1)) : pattern === id)
  static readonly select = selectTools
  static readonly ids = listToolIds
}
