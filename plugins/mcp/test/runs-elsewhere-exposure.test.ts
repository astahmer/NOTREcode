/**
 * VISION 7.18 channel parity for what runs elsewhere: `runs.elsewhere` is a default client read
 * (its contract declares the `default` audience), the Elsewhere panel and the TUI `/elsewhere` screen call it, and it had no
 * exposure entry, so an MCP caller could not reach it at all. One `Tool` row is the whole fix, and this test holds what
 * that row may not change: the tool is the operation's own read (same input schema, same description, no new `probe`
 * default), both MCP transports register from the one catalog and so choose the same operation, and a caller the
 * operation's own guard denies is still never invoked. `harness.peers` — admin only, and the peer names it carries —
 * stays off the catalog.
 */
import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
import { McpProtocol, McpSchema, McpTest } from 'effect/ai'
import { runsElsewhere } from '@notrecode/runs/contracts'
import { entries as runsRows } from '@notrecode/runs/exposures'
import { jsonSchemaOf } from '../src/catalog.ts'
import { exposeTools, toolsList } from '@notrecode/runtime-contracts/exposure'
import { mcpPlugin, mcpRegistrations } from '../src/index.ts'
import { services } from './harness.ts'

const local = { id: 'alice', kind: 'human' as const }

/** The id `tools/list`, `notre runs elsewhere` and the panel all use. */
const elsewhere = 'runs.elsewhere'

/** What the read answers with no probe: this installation's own servers, and `null` where nothing checked. */
const localAnswer = {
  servers: [{ name: 'linux' }],
  machines: null,
  workers: null,
  shared: null,
  team: null,
  runs: null,
  unreachable: [],
}

/**
 * A plugin registering the real `runs.elsewhere` contract (imported, not copied: the row must fit the operation the
 * panel already calls) with a test implementation that records the input it was run with. `admit` is the operation's own
 * guard: `deny` stands for a caller the read refuses, which listing the tool must not change.
 */
const elsewhereFixture = (admit: 'owner' | 'deny') => {
  const calls: Array<typeof runsElsewhere.input.Type> = []
  const plugin = definePlugin({
    id: 'elsewhere-fixture',
    version: '1.0.0',
    operations: [runsElsewhere],
    setup: Effect.succeed([
      contribute(runsElsewhere).impl({
        name: 'local',
        run: input =>
          Effect.sync(() => {
            calls.push(input)
            return localAnswer
          }),
      }),
      contribute(runsElsewhere).admit({
        name: 'owner',
        // `harness.peers` is @admin inside the read; a caller it refuses gets an empty report, never a peer's names.
        guard: () => Effect.succeed(admit === 'deny' ? Verdict.deny('runs.elsewhere is this installation’s own read') : Verdict.allow),
      }),
      // The row itself, from where wave 6c put it: the runs plugin's exposures, imported rather than copied, so this
      // test keeps holding the shipped row (same schema, same description, no new `probe` default).
      exposeTools({
        name: 'runs-elsewhere',
        defaults: true,
        entries: runsRows.filter(entry => entry._tag === 'Tool' && entry.operation === 'runs.elsewhere'),
      }),
    ]),
  })
  return { plugin, calls }
}

const connect = (kernel: KernelShape) => McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: local }), { protocols: [McpProtocol.v2025_11_25] })

const textOf = (result: McpSchema.CallToolResult) => result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')

/** The served input schema as the tool carries it: one optional boolean `probe`, nothing required. */
const ServedInput = Schema.Struct({
  type: Schema.Literal('object'),
  properties: Schema.Struct({ probe: Schema.Struct({ type: Schema.Literal('boolean'), description: Schema.String }) }),
  required: Schema.optionalKey(Schema.Array(Schema.String)),
})

const elsewhereTools = <A extends { readonly operation?: string; readonly name?: string }>(tools: ReadonlyArray<A>) =>
  tools.filter(tool => tool.operation === elsewhere || tool.name === elsewhere)

describe('runs.elsewhere as an MCP tool', () => {
  it.live('exposes the one read, with its own schema, its own description and no probe default', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { plugin } = elsewhereFixture('owner')
        const kernel = yield* makeKernel([mcpPlugin(), plugin])
        const client = yield* connect(kernel)

        // The catalog both MCP transports register from (`registrations` in server.ts reads `tools.list`), and the
        // served `tools/list` itself: one row, so one tool, described once.
        const catalog = yield* kernel.invoke(toolsList, {})
        const served = yield* client.listTools()
        const fromCatalog = elsewhereTools(catalog.tools)
        const fromServer = elsewhereTools(served.tools)
        assert.lengthOf(fromCatalog, 1)
        assert.lengthOf(fromServer, 1)
        const [catalogTool] = fromCatalog
        const [serverTool] = fromServer
        assert.isDefined(catalogTool)
        assert.isDefined(serverTool)
        // The same operation on both: the row adds no second descriptor, spelling or channel-only variant.
        assert.strictEqual(serverTool.name, elsewhere)
        assert.deepStrictEqual<unknown>(serverTool.inputSchema, catalogTool.inputSchema)

        // The read's own contract, unchanged: `probe` is optional, typed, and described where a caller reads it.
        assert.deepStrictEqual(catalogTool.inputSchema, jsonSchemaOf(runsElsewhere.input))
        const input = Schema.decodeUnknownSync(ServedInput)(catalogTool.inputSchema)
        assert.strictEqual(input.properties.probe.type, 'boolean')
        assert.notInclude(input.required ?? [], 'probe')

        // The description is the operation's, so `probe` keeps the meaning it has in the panel: an explicit ask.
        assert.strictEqual(catalogTool.description, runsElsewhere.description)
        assert.match(catalogTool.description, /`probe`/u)
        assert.isTrue(catalogTool.readOnly)
        assert.isFalse(catalogTool.destructive)
        assert.isTrue(serverTool.annotations?.readOnlyHint)

        // The admin-only read behind the peer names stays off the catalog: the row grants nothing new.
        assert.notInclude(
          catalog.tools.map(tool => tool.operation),
          'harness.peers',
        )
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live("a call with no arguments runs the read with {}, the schema's own default", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const allowed = elsewhereFixture('owner')
        const allowedKernel = yield* makeKernel([mcpPlugin(), allowed.plugin])
        const caller = yield* connect(allowedKernel)
        // No arguments is the empty input: `probe` absent, so the read answers this installation's own data only.
        const answered = yield* caller.callTool({ name: elsewhere, arguments: {} })
        assert.isNotTrue(answered.isError)
        assert.deepStrictEqual(allowed.calls, [{}])
        assert.deepStrictEqual(JSON.parse(textOf(answered)), localAnswer)
        // `probe: false` is the same read, spelled out.
        const spelled = yield* caller.callTool({ name: elsewhere, arguments: { probe: false } })
        assert.isNotTrue(spelled.isError)
        assert.deepStrictEqual(allowed.calls, [{}, { probe: false }])
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a refused caller gets the denial, and the implementation never runs', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const denied = elsewhereFixture('deny')
        const kernel = yield* makeKernel([mcpPlugin(), denied.plugin])
        const caller = yield* connect(kernel)
        const refused = yield* caller.callTool({ name: elsewhere, arguments: { probe: true } })
        assert.isTrue(refused.isError)
        assert.match(textOf(refused), /denied/u)
        assert.deepStrictEqual(denied.calls, [])
      }),
    ).pipe(Effect.provide(services())),
  )
})
