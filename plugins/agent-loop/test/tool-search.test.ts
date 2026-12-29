import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools, toolsList } from '@notrecode/runtime-contracts/exposure'
import type { ModelRequest } from '@notrecode/models/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schema, type Scope } from 'effect'
import { agentContext, agentRun, agentTools } from '../src/index.ts'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'

const forecast = defineOperation({
  id: 'catalog.forecast',
  kind: 'query',
  description: 'Weather forecast for a city: temperature and rain for the next days.',
  input: Schema.Struct({ city: Schema.String }),
  output: Schema.Struct({ city: Schema.String, forecast: Schema.String }),
})

const decoy = (name: string, description: string) =>
  defineOperation({
    id: `catalog.${name}`,
    kind: 'query',
    description,
    input: Schema.Struct({ text: Schema.optionalKey(Schema.String), limit: Schema.optionalKey(Schema.Int) }),
    output: Schema.Struct({ ok: Schema.Boolean }),
  })

const decoys = [
  decoy('invoices', 'Lists the invoices of a customer account with amounts and due dates.'),
  decoy('deploy', 'Shows the deployments of a service and their status.'),
  decoy('issues', 'Searches issues in the GitHub repositories of the organization.'),
  decoy('calendar', 'Upcoming calendar events and meetings of the user.'),
  decoy('email', 'Searches the mailbox for messages from a sender or about a subject.'),
  decoy('translate', 'Translates a text between languages.'),
  decoy('stocks', 'Stock quotes and daily price history of a ticker symbol.'),
  decoy('images', 'Searches the image library by caption.'),
  decoy('payroll', 'Payroll entries of an employee for a month.'),
  decoy('backups', 'Lists database backups and their sizes.'),
  decoy('dns', 'DNS records of a domain.'),
]

/** Twelve exposed tools the agent does not have in its own `tools`: the deferred catalog. */
const catalogPlugin = definePlugin({
  id: 'fixture-catalog',
  version: '1.0.0',
  operations: [forecast, ...decoys],
  setup: Effect.succeed([
    contribute(forecast).impl({ name: 'fixed', run: input => Effect.succeed({ city: input.city, forecast: 'sunny, 24°C' }) }),
    ...decoys.map(operation => contribute(operation).impl({ name: 'ok', run: () => Effect.succeed({ ok: true }) })),
    exposeTools({ name: 'catalog', entries: [forecast, ...decoys].map(operation => ({ _tag: 'Tool' as const, operation: operation.id })) }),
  ]),
})

const tiny = defineOperation({
  id: 'catalog.tiny',
  kind: 'query',
  description: 'Tiny.',
  input: Schema.Struct({}),
  output: Schema.Boolean,
})

const heavy = defineOperation({
  id: 'fixture.heavy',
  kind: 'query',
  description: `Heavy: ${'x'.repeat(400)}`,
  input: Schema.Struct({}),
  output: Schema.Boolean,
})

const weightPlugin = definePlugin({
  id: 'fixture-weight',
  version: '1.0.0',
  operations: [tiny, heavy],
  setup: Effect.succeed([
    contribute(tiny).impl({ name: 'ok', run: () => Effect.succeed(true) }),
    contribute(heavy).impl({ name: 'ok', run: () => Effect.succeed(true) }),
    exposeTools({ name: 'tiny', entries: [{ _tag: 'Tool' as const, operation: tiny.id }] }),
  ]),
})

const startThread = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'task' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })

const namesOf = (request: ModelRequest | undefined) => (request?.tools ?? []).map(tool => tool.name)

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)))

/**
 * The first full start and the first turn in a process load the code of both: on a loaded host that took most of the first
 * case's 10 s limit, and twice all of it. One start and one searching turn pay for it here; the 60 s are only for them.
 */
beforeAll(
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            plugins: [catalogPlugin],
            agentLoop: { defaultModel: model },
            turns: [{ toolCalls: [{ name: 'tools_search', params: { query: 'weather forecast' } }] }, { text: ['done'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('warm up')
            yield* kernel.invoke(agentRun, { threadId, wait: true })
            yield* kernel.invoke(agentContext, { threadId })
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    ),
  60_000,
)

// One after another: a case is computation, not waiting (`agent-modes.test.ts`).
describe('deferred tools', () => {
  live('the model searches the catalog, the match is loaded into the next call and the agent calls it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          plugins: [catalogPlugin],
          agentLoop: { defaultModel: model },
          turns: [
            request => {
              requests.push(request)
              return { toolCalls: [{ name: 'tools_search', params: { query: 'weather forecast for a city', limit: 1 } }] }
            },
            request => {
              requests.push(request)
              return { toolCalls: [{ name: 'catalog_forecast', params: { city: 'Paris' } }] }
            },
            request => {
              requests.push(request)
              return { text: ['Sunny in Paris.'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('What is the weather in Paris?')
          const before = yield* kernel.invoke(agentTools, { threadId })
          assert.strictEqual(before.mode, 'deferred')
          assert.isAtLeast(before.catalog.size, 12)
          assert.deepStrictEqual(before.loaded, [])

          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')

          assert.include(namesOf(requests[0]), 'tools_search')
          assert.notInclude(namesOf(requests[0]), 'catalog_forecast', 'the catalog is not in the first call')
          const searchResult = JSON.stringify(requests[1]?.messages.at(-1))
          assert.include(searchResult, 'catalog.forecast')
          assert.notInclude(searchResult, 'fs.read', "a search only finds the agent's catalog, not its own tools")
          assert.strictEqual(namesOf(requests[1]).at(-1), 'catalog_forecast', 'the match is loaded into the next call')
          assert.deepInclude(requests[1]?.tools?.at(-1)?.parameters, { required: ['city'] })
          assert.include(JSON.stringify(requests[2]?.messages.at(-1)), 'sunny, 24°C')

          const after = yield* kernel.invoke(agentTools, { threadId })
          assert.deepInclude(after.loaded, { operationId: 'catalog.forecast', toolName: 'catalog_forecast' })
          const context = yield* kernel.invoke(agentContext, { threadId })
          assert.include(
            context.tools.map(tool => tool.name),
            'catalog_forecast',
            'loaded tools stay loaded: they come from the thread history',
          )
        }),
      )
    }),
  )

  live('a catalog tool called by name before any search is loaded for the next step and its full description rides the first result', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          plugins: [catalogPlugin],
          agentLoop: { defaultModel: model },
          turns: [
            request => {
              requests.push(request)
              return { toolCalls: [{ name: 'catalog_forecast', params: { city: 'Paris' } }] }
            },
            request => {
              requests.push(request)
              return { text: ['Sunny in Paris.'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('What is the weather in Paris?')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')
          assert.notInclude(namesOf(requests[0]), 'catalog_forecast', 'no search loaded it yet')
          assert.include(namesOf(requests[1]), 'catalog_forecast', 'first use loads the full schema for the next call')
          assert.deepInclude(requests[1]?.tools?.find(tool => tool.name === 'catalog_forecast')?.parameters, { required: ['city'] })
          const firstResult = JSON.stringify(requests[1]?.messages.at(-1))
          assert.include(firstResult, 'Weather forecast for a city: temperature and rain for the next days.', 'the first result carries the full description')
          assert.include(firstResult, 'sunny, 24\u00b0C')
          const after = yield* kernel.invoke(agentTools, { threadId })
          assert.deepInclude(after.loaded, { operationId: 'catalog.forecast', toolName: 'catalog_forecast' })
        }),
      )
    }),
  )

  live('a single tool past the per-tool token budget has its description trimmed and is flagged; always tools count against the total budget', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          plugins: [catalogPlugin, weightPlugin],
          turns: [],
          agentLoop: {
            agents: [
              { id: 'default', model, tools: ['fs.read'], deferredTools: ['catalog.forecast'], deferred: 'off', deferThreshold: { toolTokens: 20 } },
              { id: 'by-count', model, tools: ['fs.read'], deferredTools: ['catalog.tiny'], deferThreshold: { tools: 1, tokens: 100000 } },
              { id: 'by-tokens', model, tools: ['fixture.heavy'], deferredTools: ['catalog.tiny'], deferThreshold: { tools: 100, tokens: 60 } },
              { id: 'catalog-only', model, tools: [], deferredTools: ['catalog.tiny'], deferThreshold: { tools: 100, tokens: 60 } },
            ],
          },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('hi')
          const sized = yield* kernel.invoke(agentTools, { threadId })
          assert.deepInclude(sized.oversized, 'catalog.forecast')
          const context = yield* kernel.invoke(agentContext, { threadId })
          const forecast = context.tools.find(tool => tool.name === 'catalog_forecast')
          assert.include(forecast?.description ?? '', 'per-tool budget of 20 tokens')
          assert.notInclude(forecast?.description ?? '', 'next days')

          const byCount = yield* kernel.invoke(agentTools, { threadId, agent: 'by-count' })
          assert.strictEqual(byCount.mode, 'deferred', 'two always/catalog tools exceed a budget of one')
          const byTokens = yield* kernel.invoke(agentTools, { threadId, agent: 'by-tokens' })
          assert.strictEqual(byTokens.mode, 'deferred', 'the always tool + catalog exceed the token budget although the catalog alone fits')
          const catalogOnly = yield* kernel.invoke(agentTools, { threadId, agent: 'catalog-only' })
          assert.strictEqual(catalogOnly.mode, 'eager', 'the catalog alone fits the same budget')
        }),
      )
    }),
  )

  live('the agent catalog reads ids, not tool schemas: `tools.list` is never invoked', () => {
    let listCalls = 0
    const counting = definePlugin({
      id: 'count-list',
      version: '1.0.0',
      operations: [],
      setup: Effect.succeed([
        contribute(toolsList).observe({
          name: 'count',
          tap: event =>
            Effect.sync(() => {
              if (event._tag === 'Started') listCalls += 1
            }),
        }),
      ]),
    })
    return Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          plugins: [catalogPlugin, counting],
          turns: [],
          agentLoop: { defaultModel: model },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('hi')
          const before = yield* kernel.invoke(agentTools, { threadId })
          assert.isAtLeast(before.catalog.size, 12)
          assert.strictEqual(listCalls, 0, 'tools.ids built the catalog: no JSON Schema is built per model call')
        }),
      )
    })
  })

  live('deferring cuts the tools in the prompt: fewer schemas and bytes than eager for the same catalog; auto stays eager when small', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const own = { model, tools: ['fs.read'] }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          plugins: [catalogPlugin],
          turns: [],
          agentLoop: {
            agents: [
              { id: 'eager', ...own, deferredTools: ['catalog.*'], deferred: 'off' },
              { id: 'lazy', ...own, deferredTools: ['catalog.*'], deferred: 'always' },
              { id: 'small', ...own, deferredTools: ['catalog.forecast', 'catalog.dns'] },
              { id: 'plain', ...own },
            ],
          },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('hi')
          const eager = yield* kernel.invoke(agentContext, { threadId, agent: 'eager' })
          const lazy = yield* kernel.invoke(agentContext, { threadId, agent: 'lazy' })
          assert.strictEqual(eager.tools.length, 13)
          assert.deepStrictEqual(
            lazy.tools.map(tool => tool.name),
            ['fs_read', 'tools_search'],
          )
          const bytes = (tools: ReadonlyArray<unknown>) => JSON.stringify(tools).length
          assert.isBelow(bytes(lazy.tools), bytes(eager.tools) / 2, `lazy ${bytes(lazy.tools)} bytes vs eager ${bytes(eager.tools)}`)
          assert.isBelow(lazy.estimatedTokens, eager.estimatedTokens)

          const eagerSet = yield* kernel.invoke(agentTools, { agent: 'eager' })
          const lazySet = yield* kernel.invoke(agentTools, { agent: 'lazy' })
          assert.deepStrictEqual([eagerSet.mode, lazySet.mode], ['eager', 'deferred'])
          assert.deepStrictEqual(eagerSet.catalog, lazySet.catalog, 'the same catalog either way')
          assert.strictEqual(lazySet.catalog.size, 12)
          assert.isBelow(lazySet.offered.estimatedTokens, eagerSet.offered.estimatedTokens)
          assert.deepStrictEqual(
            lazySet.alwaysLoaded.map(tool => tool.operationId),
            ['fs.read', 'tools.search'],
          )

          const small = yield* kernel.invoke(agentTools, { agent: 'small' })
          assert.strictEqual(small.mode, 'eager', 'auto keeps a catalog under the threshold in the prompt')
          assert.deepStrictEqual(
            small.alwaysLoaded.map(tool => tool.operationId),
            ['fs.read', 'catalog.dns', 'catalog.forecast'],
            'catalog tools follow tools.list order (by id)',
          )
          const plain = yield* kernel.invoke(agentTools, { agent: 'plain' })
          assert.deepInclude(plain, { mode: 'none', catalog: { size: 0, estimatedTokens: 0 } })
        }),
      )
    }),
  )

  live('a later loaded tool appends at the end so already-sent tool specs keep their positions', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          plugins: [catalogPlugin],
          agentLoop: { defaultModel: model },
          turns: [
            request => {
              requests.push(request)
              return { toolCalls: [{ name: 'tools_search', params: { query: 'payroll entries', limit: 1 } }] }
            },
            request => {
              requests.push(request)
              return { toolCalls: [{ name: 'tools_search', params: { query: 'DNS records of a domain', limit: 1 } }] }
            },
            request => {
              requests.push(request)
              return { text: ['done'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('load payroll then dns')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')
          const [first, payroll, both] = requests
          assert.isDefined(first)
          assert.isDefined(payroll)
          assert.isDefined(both)
          assert.strictEqual(namesOf(payroll).at(-1), 'catalog_payroll')
          assert.strictEqual(namesOf(both).at(-1), 'catalog_dns', 'the later loaded tool comes after the earlier one, not in catalog order')
          assert.strictEqual(namesOf(both).at(-2), 'catalog_payroll')
          assert.deepStrictEqual(namesOf(both).slice(0, namesOf(payroll).length), namesOf(payroll), 'the previous call tools keep their positions')
        }),
      )
    }),
  )
})
