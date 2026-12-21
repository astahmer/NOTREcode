/* oxlint-disable antislop/require-safety-comment-for-type-assertion, antislop/no-unknown-parameters, antislop/no-unknown-returns, antislop/no-unsafe-dictionary-type, antislop/no-known-value-widening, antislop/no-runtime-typeof -- verification/bench/ is evidence, not product code: these files intentionally type from the untyped shape each compiler actually receives (a decoded JSON value, a Zod mirror declared structurally, a workload harness), which is exactly what the rules police in shipped boundaries. */
/**
 * The schemas this benchmark measures: real ones, imported from the packages they ship in, with payloads shaped like the
 * traffic each one really sees. Nothing here is a synthetic stand-in for a codebase schema; the only hand-written parts
 * are the payload values.
 *
 * Four families, chosen because they cover what the compilers support and what they do not:
 *
 * 1. `transport` — the wire protocol. `ClientFrame` is a tagged union of five small frames, decoded on every WebSocket
 *    message; `ServerFrame` is a union of nine whose `Welcome` nests `Participant`, which contains a `Schema.suspend`.
 * 2. `languageHost` — the plugin handshake. `Hello` is the largest document a plugin sends; `PluginFrame` is the union
 *    of every JSON line it sends afterwards.
 * 3. `docklayout` — a persisted layout. `LayoutDocument` nests a recursive split tree (`Schema.suspend`) under a
 *    filtered `Layout` (`Schema.makeFilter`), so it is the mixed case: partly compiled, partly interpreted.
 * 4. `conformance` — a report: nested structs, arrays of findings, literal unions and optional keys, no recursion.
 *
 * Every workload carries a valid payload and an invalid one. The invalid one is the same value with one leaf broken, so
 * the failure path (which compilers do not speed up) is measured against a realistic error, not a rejected root.
 */
import { Schema } from 'effect'
import { ClientFrame, ClientInfo, GenerationInfo, ServerFrame } from '../../../packages/transport/src/protocol.ts'
import { ContributionSpec, Hello, OperationSpec, PluginFrame, PolyglotSpec } from '../../../packages/language-host/src/protocol.ts'
import { LayoutDocument } from '../../../packages/runtime-contracts/src/layout/document.ts'
import { emptyDocks, documentVersion } from '../../../packages/runtime-contracts/src/layout/schema.ts'
import { ConformanceReport } from '../../../packages/conformance/src/report.ts'

/** How a workload feeds its schema. `json` means the schema is wrapped in `Schema.fromJsonString` already. */
type WorkloadKind = 'decode' | 'encode' | 'is'

export interface Workload {
  readonly name: string
  /** What the row measures, in one line, in the README's column. */
  readonly summary: string
  readonly kind: WorkloadKind
  /** The exact schema object the codebase ships, or its `fromJsonString` wrapper. */
  readonly codec: Schema.Codec<any, any>
  readonly valid: unknown
  readonly invalid: unknown
  /** Payload size of `valid` as JSON, so the table can say how much data a row moves. */
  readonly bytes: number
}

const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length

// --- payloads -----------------------------------------------------------------------------------------------------

const clientInfo: ClientInfo = {
  kind: 'web',
  name: 'notrecode-web',
  version: '0.0.0',
  host: 'workstation.local',
  user: 'owner',
  platform: 'linux',
}

const generation: GenerationInfo['Type'] = {
  id: 7,
  identity: 'sha256:8f14e45fceea167a5a36dedd4bea2543',
  plugins: [
    { id: 'agent-loop', version: '0.0.0' },
    { id: 'threads', version: '0.0.0' },
    { id: 'memory', version: '0.0.0' },
    { id: 'watchtower', version: '0.0.0' },
  ],
  changes: { added: ['memory'], removed: [], changed: ['watchtower'] },
  diagnostics: [],
}

const operationSpec = (index: number): OperationSpec => ({
  id: `bench.op${index}`,
  kind: index % 2 === 0 ? 'query' : 'mutation',
  description: `Operation ${index}: a bench fixture that says enough to pass the description check.`,
  input: { type: 'object', properties: { id: { type: 'string' }, limit: { type: 'integer' } }, required: ['id'] },
  output: { type: 'object', properties: { items: { type: 'array', items: { type: 'string' } } } },
  expose: index % 3 === 0 ? { internal: 'driven by bench.pump only' } : { title: `Op ${index}`, readOnly: true },
})

const contributionSpec = (index: number): ContributionSpec => ({
  name: `contribution-${index}`,
  operation: `bench.op${index}`,
  phase: ['admit', 'prepare', 'impl', 'finalize', 'observe'][index % 5] as ContributionSpec['phase'],
  band: 'default',
  before: ['kernel.invoke'],
  after: [],
})

/** A plugin handshake with the sizes a real plugin sends: a handful of operations, a few contributions. */
const helloPayload = () => ({
  protocol: 1,
  plugin: { id: 'bench-plugin', version: '1.2.3' },
  operations: Array.from({ length: 8 }, (_, index) => operationSpec(index)),
  contributions: Array.from({ length: 6 }, (_, index) => contributionSpec(index)),
})

const polyglotPayload = (): PolyglotSpec => ({
  id: 'bench-polyglot',
  version: '1.0.0',
  kind: 'stdio',
  root: '/opt/plugins/bench-polyglot',
  entry: ['node', 'main.js'],
  grant: {
    read: ['/opt/plugins/bench-polyglot'],
    write: ['/tmp/bench'],
    childProcess: false,
    net: true,
    secrets: ['secret:OPENAI_API_KEY'],
    operations: ['threads.*', 'bench.op1'],
  },
})

/** The split tree a two-pane layout saves: nested branches, alternating orientations, sizes summing to 1. */
const layoutTree = () => ({
  _tag: 'Branch',
  orientation: 'row',
  children: [
    { size: 0.24, node: { _tag: 'Leaf', group: 'g1' } },
    {
      size: 0.76,
      node: {
        _tag: 'Branch',
        orientation: 'column',
        children: [
          { size: 0.6, node: { _tag: 'Leaf', group: 'g2' } },
          { size: 0.4, node: { _tag: 'Leaf', group: 'g3' } },
        ],
      },
    },
  ],
})

const panelRecord = (index: number) => ({ id: `p${index}`, kind: 'thread', params: { threadId: `t:${index}` }, title: `Thread ${index}` })

const layoutDocumentPayload = () => ({
  version: documentVersion,
  layout: {
    root: layoutTree(),
    groups: {
      g1: { id: 'g1', panels: ['p1'], active: 'p1' },
      g2: { id: 'g2', panels: ['p2', 'p3'], active: 'p2' },
      g3: { id: 'g3', panels: ['p4'], active: 'p4' },
      g4: { id: 'g4', panels: ['p5'], active: 'p5' },
    },
    panels: Object.fromEntries([1, 2, 3, 4, 5].map(index => [`p${index}`, panelRecord(index)])),
    floating: [{ group: 'g4', rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.25 } }],
    active: 'g2',
    maximized: null,
    docks: emptyDocks,
    seq: 12,
  },
  states: {
    p1: { scroll: 0, draft: '' },
    p2: { scroll: 128, draft: 'half of a message' },
    p3: { scroll: 0, draft: '' },
    p4: { scroll: 4096, draft: '' },
    p5: { scroll: 0 },
  },
})

const conformancePayload = () => ({
  plugin: 'watchtower',
  version: '0.0.0',
  operations: ['watchtower.list', 'watchtower.get', 'watchtower.observe', 'watchtower.refresh'],
  checks: [
    { check: 'contracts-serialize', status: 'pass', findings: [] },
    {
      check: 'writes-say-when',
      status: 'fail',
      findings: [
        {
          severity: 'error',
          operation: 'watchtower.refresh',
          message: 'A write operation does not say when it runs.',
          fix: 'Describe it as a write, or make it a query.',
        },
        { severity: 'warn', operation: 'watchtower.list', message: 'A read named like a destructive verb.', fix: 'Rename it, or confirm it writes.' },
      ],
    },
    { check: 'errors-hint', status: 'pass', findings: [] },
    { check: 'exposure-classified', status: 'skip', findings: [], note: 'no tools were requested' },
    { check: 'no-node-imports', status: 'pass', findings: [] },
  ],
})

/** The same document with one leaf broken: a string where an int belongs, one level down. */
const brokenClientFrame = () => ({ _tag: 'Invoke', id: 42, operation: 'threads.list', input: {} })

// --- the benchmark's schema set -----------------------------------------------------------------------------------

const fromString = Schema.fromJsonString

const wireClient = (): Workload[] => {
  const invoke = { _tag: 'Invoke' as const, id: 'r-1', operation: 'threads.list', input: { limit: 50 } }
  const invokeJson = JSON.stringify(invoke)
  const hello = { _tag: 'Hello' as const, token: 'tok_bench', protocol: { min: 1, max: 2 }, client: clientInfo }
  const welcome = {
    _tag: 'Welcome' as const,
    participant: { id: 'web-1', kind: 'human' as const, installation: 'bench' },
    generation,
    protocol: 2,
    contracts: { 'threads.list': 'sha256:1', 'threads.get': 'sha256:2' },
    limits: { maxFrameBytes: 1 << 20, maxInFlight: 32 },
  }
  const result = {
    _tag: 'Result' as const,
    id: 'r-1',
    output: { threads: Array.from({ length: 20 }, (_, index) => ({ id: `t:${index}`, title: `Thread ${index}`, updatedAt: 1_763_000_000_000 + index })) },
  }
  return [
    {
      name: 'clientFrame.invoke',
      summary: 'ClientFrame union, object decode, small frame, every inbound message',
      kind: 'decode',
      codec: ClientFrame,
      valid: invoke,
      invalid: brokenClientFrame(),
      bytes: jsonBytes(invoke),
    },
    {
      name: 'clientFrame.invoke.json',
      summary: 'decodeClientFrame (fromJsonString), small frame',
      kind: 'decode',
      codec: fromString(ClientFrame),
      valid: invokeJson,
      invalid: JSON.stringify(brokenClientFrame()),
      bytes: jsonBytes(invoke),
    },
    {
      name: 'clientFrame.hello',
      summary: 'ClientFrame Hello with protocol range and ClientInfo checks',
      kind: 'decode',
      codec: ClientFrame,
      valid: hello,
      invalid: { ...hello, client: { ...clientInfo, name: 'x'.repeat(81) } },
      bytes: jsonBytes(hello),
    },
    {
      name: 'serverFrame.welcome',
      summary: 'ServerFrame Welcome: Participant (Schema.suspend), GenerationInfo, limits',
      kind: 'decode',
      codec: ServerFrame,
      valid: welcome,
      invalid: { ...welcome, participant: { ...welcome.participant, onBehalfOf: { id: 'x' } } },
      bytes: jsonBytes(welcome),
    },
    {
      name: 'serverFrame.result',
      summary: 'ServerFrame Result carrying an array of 20 thread records',
      kind: 'decode',
      codec: ServerFrame,
      valid: result,
      invalid: { _tag: 'Result', id: 'r-1' },
      bytes: jsonBytes(result),
    },
    {
      name: 'serverFrame.encode',
      summary: 'encodeServerFrame for the same Result frame (outbound path)',
      kind: 'encode',
      codec: fromString(ServerFrame),
      valid: JSON.parse(JSON.stringify(result)),
      invalid: { _tag: 'Result', output: {} },
      bytes: jsonBytes(result),
    },
    {
      name: 'clientFrame.is',
      summary: 'Schema.is on the ClientFrame union (type guard, no output built)',
      kind: 'is',
      codec: ClientFrame,
      valid: invoke,
      invalid: brokenClientFrame(),
      bytes: jsonBytes(invoke),
    },
  ]
}

const languageHost = (): Workload[] => {
  const hello = helloPayload()
  const frame = { t: 'result' as const, id: 12, value: { ok: true, count: 3 } }
  const call = { t: 'call' as const, id: 13, run: 12, operation: 'threads.list', input: { limit: 10 } }
  return [
    {
      name: 'hello',
      summary: 'Hello: 8 OperationSpecs, 6 ContributionSpecs, nested structs and string arrays',
      kind: 'decode',
      codec: Hello,
      valid: hello,
      invalid: { ...hello, operations: hello.operations.map((spec, index) => (index === 3 ? { ...spec, input: 'not a record' } : spec)) },
      bytes: jsonBytes(hello),
    },
    {
      name: 'hello.json',
      summary: 'decodeHello (fromJsonString) over the same handshake',
      kind: 'decode',
      codec: fromString(Hello),
      valid: JSON.stringify(hello),
      invalid: JSON.stringify({ ...hello, contributions: [{ name: '', operation: '', phase: 'impl' }] }),
      bytes: jsonBytes(hello),
    },
    {
      name: 'pluginFrame.result',
      summary: 'PluginFrame union, small result line, every inbound JSON line',
      kind: 'decode',
      codec: PluginFrame,
      valid: frame,
      invalid: { t: 'result', id: '12', value: {} },
      bytes: jsonBytes(frame),
    },
    {
      name: 'pluginFrame.call',
      summary: 'PluginFrame union, callback line with an optional run id',
      kind: 'decode',
      codec: PluginFrame,
      valid: call,
      invalid: { t: 'call', id: 13, operation: 'threads.list' },
      bytes: jsonBytes(call),
    },
    {
      name: 'polyglot',
      summary: 'PolyglotSpec: grant arrays, literal union, nested entry list',
      kind: 'decode',
      codec: PolyglotSpec,
      valid: polyglotPayload(),
      invalid: { ...polyglotPayload(), kind: 'binary' },
      bytes: jsonBytes(polyglotPayload()),
    },
  ]
}

const layout = (): Workload[] => {
  const payload = layoutDocumentPayload()
  return [
    {
      name: 'layoutDocument',
      summary: 'LayoutDocument: filtered Layout, recursive split tree (Schema.suspend), record of panel states',
      kind: 'decode',
      codec: LayoutDocument,
      valid: payload,
      // A branch whose child sizes sum to 0.9: the filter, not a struct field, is what refuses it.
      invalid: {
        ...payload,
        layout: {
          ...payload.layout,
          root: {
            _tag: 'Branch',
            orientation: 'row',
            children: [
              { size: 0.5, node: { _tag: 'Leaf', group: 'g1' } },
              { size: 0.4, node: { _tag: 'Leaf', group: 'g2' } },
            ],
          },
        },
      },
      bytes: jsonBytes(payload),
    },
  ]
}

const conformance = (): Workload[] => {
  const payload = conformancePayload()
  return [
    {
      name: 'conformanceReport',
      summary: 'ConformanceReport: arrays of findings, literal unions, optional keys',
      kind: 'decode',
      codec: ConformanceReport,
      valid: payload,
      invalid: { ...payload, checks: [{ check: 'nope', status: 'pass', findings: [] }] },
      bytes: jsonBytes(payload),
    },
  ]
}

/**
 * The two patterns the compilers refuse, measured so the table shows what is lost rather than only what is gained.
 *
 * 1. `jsonSchemaNode` is `packages/sdk/src/codegen.ts`'s recursive JSON Schema node, inlined because that file keeps it
 *    private. Every recursive position is a `Schema.suspend`, and the SDK decodes one document per generated module.
 * 2. `pickedFile` is the `Schema.declare` from `apps/web/src/web/views/attachments.ts`: a bootstrap predicate with no
 *    codec. `Schema.declare` is also what `SchemaRepresentation.fromJsonSchemaDocument` produces for a JSON Schema
 *    `pattern` or `format`, which is how every foreign-language plugin's contract is built.
 */
const unsupported = (): Workload[] => {
  interface JsonSchemaNode {
    readonly type?: string | ReadonlyArray<string>
    readonly properties?: Readonly<Record<string, JsonSchemaNode>>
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
    enum: Schema.optionalKey(Schema.Array(Schema.Json)),
    $ref: Schema.optionalKey(Schema.String),
    $defs: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.suspend(() => JsonSchemaNode),
      ),
    ),
  })
  const PickedFile = Schema.declare((value: unknown): value is { readonly name: string } => typeof value === 'object' && value !== null && 'name' in value)
  const node = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      nested: { $ref: '#/$defs/nested' },
    },
    required: ['id'],
    additionalProperties: false,
    $defs: { nested: { type: 'object', properties: { level: { type: 'number' } } } },
  }
  const file = { name: 'screenshot.png' }
  return [
    {
      name: 'jsonSchemaNode',
      summary: 'Recursive JSON Schema node (Schema.suspend at every position): the SDK decodes one per generated module',
      kind: 'decode',
      codec: JsonSchemaNode,
      valid: node,
      invalid: { ...node, properties: 'not a record' },
      bytes: jsonBytes(node),
    },
    {
      name: 'pickedFile',
      summary: 'Schema.declare at the root (the attachments.ts File guard; what a JSON Schema pattern becomes)',
      kind: 'decode',
      codec: PickedFile,
      valid: file,
      invalid: 'not a file',
      bytes: jsonBytes(file),
    },
  ]
}

/** Every workload, in the order the table lists them. */
export const workloads = (): ReadonlyArray<Workload> => [...wireClient(), ...languageHost(), ...layout(), ...conformance(), ...unsupported()]

/**
 * A schema almost nobody validates with: one field, used once. It exists to measure what a compiler costs a schema that
 * does not pay it back. Deliberately the most common shape in the codebase (a small struct of a string and an int).
 */
export const rareSchemas = (): ReadonlyArray<Schema.Codec<any, any>> =>
  Array.from({ length: 200 }, () => Schema.Struct({ name: Schema.String, count: Schema.Int, tag: Schema.optionalKey(Schema.String) }))

export const rarePayload = { name: 'rare', count: 1 }
