import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { approvalsPlugin } from '@notrecode/tools-core'
import { Effect, Schema } from 'effect'
import { McpProtocol, type McpSchema, McpTest } from 'effect/ai'
import { toolsSearch } from '../src/contracts/search.ts'
import { toolsIds } from '../src/contracts/tools.ts'
import { exposeTools, toolsList } from '@notrecode/runtime-contracts/exposure'
import { mcpPlugin, mcpRegistrations } from '../src/index.ts'
import { services } from './harness.ts'

const local = { id: 'alice', kind: 'human' as const }

const tool = (id: string, description: string, kind: 'query' | 'mutation' = 'query') =>
  defineOperation({ id, kind, description, input: Schema.Struct({ text: Schema.optionalKey(Schema.String) }), output: Schema.Struct({ ok: Schema.Boolean }) })

const catalog = [
  tool('weather.forecast', 'Weather forecast for a city: temperature and rain for the next days.'),
  tool('billing.invoices', 'Lists the invoices of a customer account.'),
  tool('deploy.release', 'Deploys a release to production. Runs only when the user asked.', 'mutation'),
  tool('github.createIssue', 'Opens an issue in a GitHub repository. Runs only when the user asked.', 'mutation'),
  tool('calendar.events', 'Upcoming calendar events and meetings.'),
]

/** A plugin exposing a few unrelated tools, none with a guard of its own. */
const catalogPlugin = definePlugin({
  id: 'catalog',
  version: '1.0.0',
  operations: catalog,
  setup: Effect.succeed([
    ...catalog.map(operation => contribute(operation).impl({ name: 'ok', run: () => Effect.succeed({ ok: true }) })),
    exposeTools({ name: 'catalog', entries: catalog.map(operation => ({ _tag: 'Tool' as const, operation: operation.id })) }),
  ]),
})

const connect = (kernel: KernelShape) => McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: local }), { protocols: [McpProtocol.v2025_11_25] })

const textOf = (result: McpSchema.CallToolResult) => result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')

describe('tools.search', () => {
  it.live('ranks tools by what they do; regex and select: pick by id; the scope fields narrow the catalog', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), catalogPlugin])
        const weather = yield* kernel.invoke(toolsSearch, { query: 'will it rain in Paris tomorrow? forecast' })
        assert.strictEqual(weather.tools[0]?.operation, 'weather.forecast')
        assert.strictEqual(weather.searched, 5)
        assert.strictEqual(weather.tools[0]?.description, 'Weather forecast for a city: temperature and rain for the next days.')
        const issue = yield* kernel.invoke(toolsSearch, { query: 'open a github issue', limit: 1 })
        assert.deepStrictEqual(
          issue.tools.map(match => [match.operation, match.kind]),
          [['github.createIssue', 'mutation']],
        )
        const regex = yield* kernel.invoke(toolsSearch, { query: '/^(billing|calendar)\\./' })
        assert.deepStrictEqual(regex.tools.map(match => match.operation).toSorted(), ['billing.invoices', 'calendar.events'])
        const selected = yield* kernel.invoke(toolsSearch, { query: 'select:deploy.release,weather.forecast' })
        assert.deepStrictEqual(
          selected.tools.map(match => match.operation),
          ['deploy.release', 'weather.forecast'],
        )
        const narrowed = yield* kernel.invoke(toolsSearch, { query: 'forecast', operations: ['billing.invoices'] })
        assert.deepStrictEqual(narrowed, { tools: [], searched: 1 }, 'a tool outside the scope is never found')
      }),
    ).pipe(Effect.provide(services())),
  )
})

describe('pagination', () => {
  it.live('a slow pattern answers, and one that cannot run says what to write instead of ranking its text as words', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const long = tool('long.description', `${'a'.repeat(5_000)}!`)
        const plugin = definePlugin({
          id: 'long',
          version: '1.0.0',
          operations: [long],
          setup: Effect.succeed([
            contribute(long).impl({ name: 'ok', run: () => Effect.succeed({ ok: true }) }),
            exposeTools({ name: 'long', entries: [{ _tag: 'Tool', operation: long.id }] }),
          ]),
        })
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), plugin])
        const slow = yield* kernel.invoke(toolsSearch, { query: '/^(a+)+$/' })
        assert.deepStrictEqual([slow.tools, slow.searched], [[], 1])
        assert.lengthOf((yield* kernel.invoke(toolsSearch, { query: '/^A+!/' })).tools, 1, 'the case is ignored without a flag')
        assert.lengthOf((yield* kernel.invoke(toolsSearch, { query: '/^A+!/s' })).tools, 0)
        const refused = yield* Effect.flip(kernel.invoke(toolsSearch, { query: '/^(?!long)/' }))
        assert.strictEqual(refused._tag, 'ToolSearchRefused')
        assert.include(refused.message, '/^(?!long)/ cannot run: `(?!` looks ahead or behind', 'the pattern as it was typed')
        const broken = yield* Effect.flip(kernel.invoke(toolsSearch, { query: '/(/' }))
        assert.notInclude(broken.message, '(?i)', 'the flag we add is not quoted')
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('tools.list, tools.ids and tools.search page with cursor and nextCursor; no limit returns every match', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), catalogPlugin])
        const all = yield* kernel.invoke(toolsList, {})
        assert.strictEqual(all.tools.length, 5)
        assert.isUndefined(all.nextCursor, 'no limit keeps the pre-pagination output')

        const first = yield* kernel.invoke(toolsList, { limit: 2 })
        assert.strictEqual(first.tools.length, 2)
        assert.isString(first.nextCursor)
        const seen = first.tools.map(tool => tool.operation)
        let cursor = first.nextCursor
        while (cursor !== undefined) {
          const page = yield* kernel.invoke(toolsList, { limit: 2, cursor })
          for (const tool of page.tools) assert.notInclude(seen, tool.operation)
          seen.push(...page.tools.map(tool => tool.operation))
          cursor = page.nextCursor
        }
        assert.strictEqual(seen.length, 5, 'every tool is reached exactly once')

        const ids = yield* kernel.invoke(toolsIds, { limit: 2 })
        assert.strictEqual(ids.operations.length, 2)
        assert.isString(ids.nextCursor)
        if (ids.nextCursor === undefined) return
        const idsNext = yield* kernel.invoke(toolsIds, { limit: 2, cursor: ids.nextCursor })
        assert.isFalse(idsNext.operations.some(id => ids.operations.includes(id)))

        const found = yield* kernel.invoke(toolsSearch, { query: '/./', limit: 2 })
        assert.strictEqual(found.tools.length, 2)
        assert.isString(found.nextCursor)
        if (found.nextCursor === undefined) return
        const foundNext = yield* kernel.invoke(toolsSearch, { query: '/./', limit: 2, cursor: found.nextCursor })
        assert.isFalse(foundNext.tools.some(match => found.tools.some(first => first.operation === match.operation)))
      }),
    ).pipe(Effect.provide(services())),
  )
})

describe("MCP callers' writes", () => {
  it.live('ask by default, with the full-access hint; reads run', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), catalogPlugin])
        const client = yield* connect(kernel)
        const refused = yield* client.callTool({ name: 'deploy.release', arguments: {} })
        assert.isTrue(refused.isError)
        assert.match(textOf(refused), /deploy\.release changes state and MCP callers ask first \(approval mode ask\)/)
        assert.include(textOf(refused), 'notre config set approvals.mode full-access')
        const read = yield* client.callTool({ name: 'billing.invoices', arguments: {} })
        assert.isNotTrue(read.isError)
        // A person calling the same operation directly is not an MCP caller.
        assert.deepStrictEqual(yield* kernel.invoke(catalog[2] ?? tool('x', 'x'), {}), { ok: true })
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('the approval mode decides: full-access (and its alias full-auto) lets them run, auto-edit still asks', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const call = (plugins: Parameters<typeof makeKernel>[0]) =>
          Effect.gen(function* () {
            const kernel = yield* makeKernel(plugins)
            const client = yield* connect(kernel)
            return yield* client.callTool({ name: 'github.createIssue', arguments: { text: 'bug' } })
          })
        const full = yield* call([mcpPlugin({ defaultExposures: false }), catalogPlugin, approvalsPlugin({ defaultMode: 'full-access' })])
        assert.isNotTrue(full.isError, textOf(full))
        const alias = yield* call([mcpPlugin({ defaultExposures: false }), catalogPlugin, approvalsPlugin({ defaultMode: 'full-auto' })])
        assert.isNotTrue(alias.isError, textOf(alias))
        const edits = yield* call([mcpPlugin({ defaultExposures: false }), catalogPlugin, approvalsPlugin({ defaultMode: 'auto-edit' })])
        assert.isTrue(edits.isError)
        assert.include(textOf(edits), 'approval mode auto-edit')
        const guardsOnly = yield* call([mcpPlugin({ defaultExposures: false, callerWrites: 'guards' }), catalogPlugin])
        assert.isNotTrue(guardsOnly.isError, 'callerWrites: guards turns the MCP ask off')
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('without an approvals plugin, the effective approvals.mode from config.resolve decides', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settings = (mode: string) =>
          definePlugin({
            id: 'settings',
            version: mode,
            operations: [configResolve],
            setup: Effect.succeed([
              contribute(configResolve).impl({
                name: 'fixed',
                run: input => Effect.succeed({ key: input.key, value: mode, source: 'installation' as const, apply: 'live' as const, threadScoped: true }),
              }),
            ]),
          })
        const call = (mode: string) =>
          Effect.gen(function* () {
            const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), catalogPlugin, settings(mode)])
            const client = yield* connect(kernel)
            return yield* client.callTool({ name: 'github.createIssue', arguments: { text: 'bug' } })
          })
        const full = yield* call('full-access')
        assert.isNotTrue(full.isError, textOf(full))
        const asked = yield* call('auto-edit')
        assert.isTrue(asked.isError)
        assert.include(textOf(asked), 'approval mode auto-edit')
      }),
    ).pipe(Effect.provide(services())),
  )
})
