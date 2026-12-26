import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { ConfigResolveFailed, configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { threadsAncestry } from '@notrecode/threads/ancestry'
import { Effect, Schema } from 'effect'
import { McpProtocol, type McpSchema, McpTest } from 'effect/ai'
import { mcpPlugin, mcpRegistrations } from '../src/index.ts'
import { services } from './harness.ts'

const release = defineOperation({
  id: 'deploy.release',
  kind: 'mutation',
  description: 'Deploys a release. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
})
const status = defineOperation({
  id: 'deploy.status',
  kind: 'query',
  description: 'What is deployed.',
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
})

/** The two changes a planning thread may still make, and the mode switch it may not. */
const planned = ['questions.ask', 'todos.write', 'agent.mode'].map(id =>
  defineOperation({ id, kind: 'mutation', description: 'A stand-in.', input: Schema.Struct({}), output: Schema.Struct({ ok: Schema.Boolean }) }),
)

const deploys = (ran: Array<string>) =>
  definePlugin({
    id: 'deploys',
    version: '1.0.0',
    operations: [release, status, ...planned],
    setup: Effect.succeed([
      ...[release, status, ...planned].map(operation =>
        contribute(operation).impl({
          name: 'ok',
          run: () =>
            Effect.sync(() => {
              ran.push(operation.id)
              return { ok: true }
            }),
        }),
      ),
      exposeTools({ name: 'deploys', entries: [release, status, ...planned].map(operation => ({ _tag: 'Tool' as const, operation: operation.id })) }),
    ]),
  })

const modes = new Map([
  ['planning', 'plan'],
  ['building', 'build'],
  ['broken-mode', 'dreaming'],
])

/** Answers `config.resolve` as the runtime does: `held` only reads, `broken` has settings nobody can read. `below` was started from `held`; `planning` is in plan mode, `broken-mode` in no mode anybody knows. */
const settings = definePlugin({
  id: 'fixture-settings',
  version: '1.0.0',
  operations: [configResolve, threadsAncestry],
  setup: Effect.succeed([
    contribute(threadsAncestry).impl({
      name: 'one-level',
      run: input => Effect.succeed({ ancestors: input.threadId === 'below' ? [{ threadId: 'held', project: null, kind: 'delegation' }] : [], complete: true }),
    }),
    contribute(configResolve).impl({
      name: 'threads',
      run: input =>
        input.threadId === 'broken'
          ? Effect.fail(new ConfigResolveFailed({ key: input.key, message: 'the document is damaged', hint: 'restore it' }))
          : Effect.succeed({
              key: input.key,
              value: input.key === 'approvals.onlyReads' ? input.threadId === 'held' : (modes.get(input.threadId ?? '') ?? null),
              source: 'thread' as const,
              apply: 'live' as const,
              threadScoped: true,
            }),
    }),
  ]),
})

const textOf = (result: McpSchema.CallToolResult) => result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')

const setup = (thread: string) =>
  Effect.gen(function* () {
    const ran: Array<string> = []
    // Writes are left to the other guards, as in a thread with full access: only the thread's own rule can refuse.
    const kernel = yield* makeKernel([
      mcpPlugin({ callerWrites: 'guards', surfaces: { mcp: { mode: 'progressive', core: [release, status, ...planned].map(operation => operation.id) } } }),
      deploys(ran),
      settings,
    ])
    const client = yield* McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: { id: 'alice', kind: 'human' }, scope: { thread } }), {
      protocols: [McpProtocol.v2025_11_25],
    })

    return { client, ran }
  })

describe('MCP calls from a thread that only reads', () => {
  it.live('refuses a change before it runs, called directly or through tools.call, and answers a read', () =>
    Effect.gen(function* () {
      const { client, ran } = yield* setup('held')
      const direct = yield* client.callTool({ name: release.id, arguments: {} })
      assert.isTrue(direct.isError)
      assert.include(textOf(direct), 'this thread only reads')
      const meta = yield* client.callTool({ name: 'tools.call', arguments: { operation: release.id, input: {} } })
      assert.isTrue(meta.isError)
      assert.include(textOf(meta), 'this thread only reads')
      assert.isNotTrue((yield* client.callTool({ name: status.id, arguments: {} })).isError)
      assert.deepStrictEqual(ran, [status.id])
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('refuses a change from a thread started from it', () =>
    Effect.gen(function* () {
      const { client, ran } = yield* setup('below')
      const refused = yield* client.callTool({ name: release.id, arguments: {} })
      assert.isTrue(refused.isError)
      assert.include(textOf(refused), 'false --thread held')
      assert.lengthOf(ran, 0)
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('in plan mode asks the person and writes its plan, and refuses every other change, its own way out included', () =>
    Effect.gen(function* () {
      const { client, ran } = yield* setup('planning')
      for (const name of [release.id, 'agent.mode']) {
        const refused = yield* client.callTool({ name, arguments: {} })
        assert.isTrue(refused.isError, name)
        assert.include(textOf(refused), 'plan mode is read-only')
        const meta = yield* client.callTool({ name: 'tools.call', arguments: { operation: name, input: {} } })
        assert.include(textOf(meta), 'plan mode is read-only')
      }
      const allowed = [status.id, 'questions.ask', 'todos.write']
      for (const name of allowed) assert.isNotTrue((yield* client.callTool({ name, arguments: {} })).isError, name)
      assert.deepStrictEqual(ran, allowed)
      const building = yield* setup('building')
      assert.isNotTrue((yield* building.client.callTool({ name: release.id, arguments: {} })).isError)
      const unknown = yield* setup('broken-mode')
      assert.include(textOf(yield* unknown.client.callTool({ name: release.id, arguments: {} })), 'the mode of this thread could not be read')
      // Only plan mode lets these two through: a thread held by its setting refuses them.
      const held = yield* setup('held')
      assert.isTrue((yield* held.client.callTool({ name: 'todos.write', arguments: {} })).isError)
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('refuses when the thread\u2019s settings cannot be read, and leaves other threads alone', () =>
    Effect.gen(function* () {
      const broken = yield* setup('broken')
      const refused = yield* broken.client.callTool({ name: release.id, arguments: {} })
      assert.isTrue(refused.isError)
      assert.include(textOf(refused), 'could not be read')
      assert.lengthOf(broken.ran, 0)
      const free = yield* setup('free')
      assert.isNotTrue((yield* free.client.callTool({ name: release.id, arguments: {} })).isError)
      assert.deepStrictEqual(free.ran, [release.id])
    }).pipe(Effect.scoped, Effect.provide(services())),
  )
})
