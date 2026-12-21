import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
import { McpProtocol, type McpSchema, McpTest } from 'effect/ai'
import { exposeTools, type ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import { toolsCall, toolsDescribe, toolsSurface } from '../src/contracts/tools.ts'
import { mcpPlugin, mcpRegistrations, ToolSurfaces } from '../src/index.ts'
import { notesPlugin } from './fixtures/notes.ts'
import { services } from './harness.ts'

const local = { id: 'alice', kind: 'human' as const }

/** Twelve areas of ten tools each with realistic descriptions: the size of a harness with a dozen plugins. */
const areas = ['backlog', 'reviews', 'budgets', 'usage', 'goals', 'policies', 'references', 'prompts', 'tracing', 'checks', 'compute', 'weather']
const verbs = ['list', 'get', 'create', 'update', 'archive', 'search', 'export', 'import', 'report', 'watchers']
const Input = Schema.Struct({
  id: Schema.optionalKey(Schema.String.annotate({ description: 'The record id, as the list returns it.' })),
  query: Schema.optionalKey(Schema.String.annotate({ description: 'Words to match against titles and bodies.' })),
  limit: Schema.optionalKey(Schema.Int.annotate({ description: 'At most this many rows; default 20.' })),
})
const catalog = areas.flatMap(area =>
  verbs.map(verb =>
    defineOperation({
      id: `${area}.${verb}`,
      kind: verb === 'create' || verb === 'update' || verb === 'archive' || verb === 'import' ? 'mutation' : 'query',
      description: `${verb[0]?.toUpperCase()}${verb.slice(1)} ${area} records of the current project: filters by id or words, returns rows with their state, owner and timestamps. Runs only when the user asked when it changes something.`,
      input: Input,
      output: Schema.Struct({ area: Schema.String, verb: Schema.String, query: Schema.NullOr(Schema.String) }),
    }),
  ),
)
const catalogPlugin = definePlugin({
  id: 'catalog',
  version: '1.0.0',
  operations: catalog,
  setup: Effect.succeed([
    ...catalog.map(operation =>
      contribute(operation).impl({
        name: 'echo',
        run: input => Effect.succeed({ area: operation.id.split('.')[0] ?? '', verb: operation.id.split('.')[1] ?? '', query: input.query ?? null }),
      }),
    ),
    exposeTools({ name: 'catalog', entries: catalog.map(operation => ({ _tag: 'Tool' as const, operation: operation.id })) }),
  ]),
})

const plugins = [mcpPlugin(), notesPlugin, catalogPlugin]

const connect = (kernel: KernelShape, client: string) =>
  McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: local }), {
    protocols: [McpProtocol.v2025_11_25],
    clientInfo: { name: client, version: '1.0.0' },
  })

const textOf = (result: McpSchema.CallToolResult) => result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')

/** What a model reads per tool on MCP: the same estimate as the surface uses (4 characters per token). */
const tokensOf = (tools: ReadonlyArray<McpSchema.Tool>) =>
  Math.ceil(JSON.stringify(tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))).length / 4)

const descriptor = (operation: string): ToolDescriptor => ({
  operation,
  kind: 'query',
  description: `${operation} does one thing well and describes it at length so the estimate has something to count.`,
  readOnly: true,
  destructive: false,
  inputSchema: { type: 'object', properties: {} },
  outputSchema: {},
})

describe('ToolSurfaces.select', () => {
  const small = [...ToolSurfaces.metaTools, 'threads.list', 'notes.list'].map(descriptor)
  const large = [...small, ...areas.flatMap(area => verbs.map(verb => descriptor(`${area}.${verb}`)))]

  it('auto lists every tool while they fit, and the core plus search/describe/call past the thresholds', () => {
    const fitting = ToolSurfaces.select({ channel: 'mcp', tools: small })
    assert.strictEqual(fitting.mode, 'flat')
    assert.strictEqual(fitting.tools.length, small.length)
    const progressive = ToolSurfaces.select({ channel: 'mcp', tools: large })
    assert.strictEqual(progressive.mode, 'progressive')
    assert.deepStrictEqual(
      progressive.tools.map(tool => tool.operation),
      ['tools.search', 'tools.describe', 'tools.call', 'threads.list'],
      'meta-tools first, then the default core that is exposed',
    )
    assert.strictEqual(progressive.deferred, large.length - 4)
    assert.isBelow(progressive.estimatedTokens, progressive.flatEstimatedTokens / 10)
    assert.strictEqual(progressive.flatEstimatedTokens, ToolSurfaces.estimateTokens(large))
  })

  it('a view adds the tools of what the caller shows, within maxTools; core patterns and flat clients are honored', () => {
    const viewed = ToolSurfaces.select({ channel: 'webmcp', tools: large, view: ['backlog'] })
    assert.includeMembers(
      viewed.tools.map(tool => tool.operation),
      verbs.map(verb => `backlog.${verb}`),
    )
    assert.notInclude(
      viewed.tools.map(tool => tool.operation),
      'reviews.list',
    )
    const capped = ToolSurfaces.select({ channel: 'webmcp', tools: large, view: ['backlog'], surface: { maxTools: 6 } })
    assert.strictEqual(capped.tools.length, 6, 'the view fills the room maxTools leaves')
    const pinned = ToolSurfaces.select({ channel: 'mcp', tools: large, surface: { core: ['reviews.*'] } })
    assert.includeMembers(
      pinned.tools.map(tool => tool.operation),
      ['reviews.list', 'reviews.get'],
    )
    assert.strictEqual(ToolSurfaces.select({ channel: 'mcp', tools: large, client: 'claude-code' }).mode, 'flat')
    assert.strictEqual(ToolSurfaces.select({ channel: 'mcp', tools: large, client: 'claude-code', surface: { flatClients: [] } }).mode, 'progressive')
    assert.strictEqual(ToolSurfaces.select({ channel: 'mcp', tools: small, surface: { mode: 'progressive' } }).mode, 'progressive')
    assert.strictEqual(ToolSurfaces.select({ channel: 'mcp', tools: large, surface: { mode: 'flat' } }).tools.length, large.length)
  })

  it('estimates the same tokens as serializing the definitions, without serializing them', () => {
    // `tools.list` returns fresh descriptors per call, so the measured path keys its lengths on the shared input schema.
    const fresh = large.map(tool => ({ ...tool }))
    assert.strictEqual(
      ToolSurfaces.estimateTokens(fresh),
      Math.ceil(JSON.stringify(fresh.map(tool => ({ name: tool.operation, description: tool.description, inputSchema: tool.inputSchema }))).length / 4),
    )
    assert.strictEqual(ToolSurfaces.estimateTokens([]), 0, 'no tools is no tokens, not the brackets')
    // The estimate is what the surface reports for the flat mode it decides on.
    assert.strictEqual(ToolSurfaces.select({ channel: 'mcp', tools: large }).flatEstimatedTokens, ToolSurfaces.estimateTokens(large))
  })

  it('stays flat when search, describe or call is not exposed: a hidden tool would be unreachable', () => {
    const withoutCall = large.filter(tool => tool.operation !== 'tools.call')
    const surface = ToolSurfaces.select({ channel: 'mcp', tools: withoutCall, surface: { mode: 'progressive' } })
    assert.strictEqual(surface.mode, 'flat')
    assert.include(surface.reason, 'tools.call')
  })
})

describe('progressive MCP surface (end to end through an MCP client)', () => {
  it.live(
    'a client without tool search gets a small tools/list; search finds a hidden tool, describe gives its schema, tools.call runs it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel(plugins)
          const surface = yield* kernel.invoke(toolsSurface, { channel: 'mcp' })
          assert.isAbove(surface.flatEstimatedTokens, 10_000, 'the flat list of this catalog would not fit the default budget')

          const client = yield* connect(kernel, 'some-agent')
          const listed = (yield* client.listTools()).tools
          const names = listed.map(tool => tool.name)
          // The budget: a dozen tools and under 3 000 tokens instead of 120+ tools and ~16 000.
          assert.isAtMost(names.length, 12, names.join(', '))
          assert.isAtMost(tokensOf(listed), 3_000)
          assert.includeMembers(names, ['tools.search', 'tools.describe', 'tools.call'])
          assert.notInclude(names, 'weather.report')

          const found = yield* client.callTool({ name: 'tools.search', arguments: { query: 'weather report' } })
          assert.isNotTrue(found.isError, textOf(found))
          assert.include(textOf(found), 'weather.report', 'search reaches a tool the list does not show')

          const described = yield* client.callTool({ name: 'tools.describe', arguments: { operations: ['weather.report', 'nope.nothing'] } })
          const contract = JSON.parse(textOf(described))
          assert.strictEqual(contract.tools[0].operation, 'weather.report')
          assert.include(JSON.stringify(contract.tools[0].inputSchema), 'query')
          assert.deepStrictEqual(contract.missing, ['nope.nothing'])

          const called = yield* client.callTool({ name: 'tools.call', arguments: { operation: 'weather.report', input: { query: 'paris' } } })
          assert.isNotTrue(called.isError, textOf(called))
          assert.deepStrictEqual(JSON.parse(textOf(called)), { area: 'weather', verb: 'report', query: 'paris' })

          // The called tool keeps its own guards: notes.add asks MCP callers, through tools.call as directly.
          const guarded = yield* client.callTool({ name: 'tools.call', arguments: { operation: 'notes.add', input: { text: 'via call' } } })
          assert.isTrue(guarded.isError)
          assert.match(textOf(guarded), /notes\.add needs a human's approval/)
          const unexposed = yield* client.callTool({ name: 'tools.call', arguments: { operation: 'notes.secret', input: {} } })
          assert.isTrue(unexposed.isError)
          assert.include(textOf(unexposed), 'tools.search')
        }),
      ).pipe(Effect.provide(services())),
    // Builds the JSON Schemas of ~130 operations per tools.list call (sync, search, describe, call): over 2 s on a loaded machine.
    10_000,
  )

  it.live(
    'a client that defers tools itself (flatClients) gets every tool',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel(plugins)
          const names = (yield* (yield* connect(kernel, 'claude-code')).listTools()).tools.map(tool => tool.name)
          assert.isAtLeast(names.length, catalog.length)
          assert.include(names, 'weather.report')
        }),
      ).pipe(Effect.provide(services())),
    // Builds the JSON Schemas of ~130 operations per tools.list call (sync, search, describe, call): over 2 s on a loaded machine.
    10_000,
  )

  // prompt-cache study 2026-12-18: Claude Code put all 783 deferred names (~11k tokens) in every cached prefix.
  it.live(
    'a server started with a core lists search/describe/call and that core to every client, flat clients included',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel(plugins)
          const client = yield* McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: local, core: ['weather.*', 'backlog.get'] }), {
            protocols: [McpProtocol.v2025_11_25],
            clientInfo: { name: 'claude-code', version: '1.0.0' },
          })
          const names = (yield* client.listTools()).tools.map(tool => tool.name).toSorted()
          assert.deepStrictEqual(names, ['backlog.get', 'tools.call', 'tools.describe', 'tools.search', ...verbs.map(verb => `weather.${verb}`)].toSorted())
          const called = yield* client.callTool({ name: 'tools.call', arguments: { operation: 'usage.report', input: {} } })
          assert.isNotTrue(called.isError, textOf(called))
        }),
      ).pipe(Effect.provide(services())),
    // Builds the JSON Schemas of ~130 operations per tools.list call (sync, search, describe, call): over 2 s on a loaded machine.
    10_000,
  )

  it.live(
    'tools.describe and tools.call are operations too: the CLI, palette and plugins call them through the kernel',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel(plugins)
          const described = yield* kernel.invoke(toolsDescribe, { operations: ['backlog.search'] })
          assert.strictEqual(described.tools[0]?.operation, 'backlog.search')
          assert.deepStrictEqual(yield* kernel.invoke(toolsCall, { operation: 'backlog.search', input: { query: 'x' } }), {
            area: 'backlog',
            verb: 'search',
            query: 'x',
          })
          const refused = yield* Effect.flip(kernel.invoke(toolsCall, { operation: 'notes.secret' }))
          assert.strictEqual(refused._tag, 'ToolNotExposed')
        }),
      ).pipe(Effect.provide(services())),
    // Builds the JSON Schemas of ~130 operations per tools.list call (sync, search, describe, call): over 2 s on a loaded machine.
    10_000,
  )
})
