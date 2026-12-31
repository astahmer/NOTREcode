import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Queue, Schedule } from 'effect'
import { McpProtocol, McpSchema, McpTest } from 'effect/ai'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { mcpPlugin, mcpRegistrations } from '../src/index.ts'
import { jsonSchemaOf } from '../src/catalog.ts'
import { extraPlugin, notesAdd, notesPlugin } from './fixtures/notes.ts'
import { services } from './harness.ts'

const local = { id: 'alice', kind: 'human' as const }

const connect = (kernel: KernelShape) => McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: local }), { protocols: [McpProtocol.v2025_11_25] })

const textOf = (result: McpSchema.CallToolResult) => result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')

const nextNotification = (client: McpTest.Client, method: string) =>
  Queue.take(client.notifications).pipe(Effect.repeat({ until: notification => notification.method === method }))

/** Drops the notifications already queued, so a strict wait afterwards can only see a new one. */
const settle = (client: McpTest.Client) =>
  Effect.gen(function* () {
    let next = yield* Queue.take(client.notifications).pipe(Effect.timeoutOption('50 millis'))
    while (Option.isSome(next)) next = yield* Queue.take(client.notifications).pipe(Effect.timeoutOption('50 millis'))
  })

describe('MCP server', () => {
  it.live('a server approval hint identifies the program and omits the private configuration', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin()])
        const client = yield* McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: local, include: ['mcp.servers.add'] }), {
          protocols: [McpProtocol.v2025_11_25],
        })
        const result = yield* client.callTool({
          name: 'mcp.servers.add',
          arguments: { server: { name: 'docs', transport: { _tag: 'Stdio', command: 'node', args: ['private/input'] } } },
        })
        assert.include(textOf(result), 'approval')
        assert.include(textOf(result), 'node')
        assert.notInclude(JSON.stringify(result), 'private/input')
        const invalid = yield* client.callTool({
          name: 'mcp.servers.add',
          arguments: { server: { name: 'private/name', transport: { _tag: 'Stdio', command: 'node' } } },
        })
        assert.isTrue(invalid.isError)
        assert.notInclude(JSON.stringify(invalid), 'private/name')
      }),
    ).pipe(Effect.provide(services())),
  )
  it.live('tools/list serves marked operations with the same input schema as `ops describe`', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const plugins = [mcpPlugin({ defaultExposures: false }), notesPlugin]
        const kernel = yield* makeKernel(plugins)
        const client = yield* connect(kernel)
        const listed = yield* client.listTools()
        const names = listed.tools.map(tool => tool.name)
        assert.deepStrictEqual(names, ['notes.add', 'notes.list'])
        const add = listed.tools.find(tool => tool.name === 'notes.add')
        // The `input` document `notre ops describe notes.add --json` prints (MCP's codec may reorder its keys).
        assert.deepStrictEqual<unknown>(add?.inputSchema, jsonSchemaOf(notesAdd.input))
        // `tools.list` itself is byte-identical to it: one source of truth for every channel.
        const catalog = yield* kernel.invoke(toolsList, {})
        assert.strictEqual(
          JSON.stringify(catalog.tools.find(tool => tool.operation === 'notes.add')?.inputSchema),
          JSON.stringify(jsonSchemaOf(notesAdd.input)),
        )
        assert.isFalse(add?.annotations?.readOnlyHint)
        // `Schema.Struct({})` is described as "not null"; MCP gets the empty object schema it requires.
        const list = listed.tools.find(tool => tool.name === 'notes.list')
        assert.deepStrictEqual(list?.inputSchema, { type: 'object', properties: {} })
        assert.isTrue(list?.annotations?.readOnlyHint)
        assert.isFalse(names.includes('notes.secret'))
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('tools/call runs as the MCP caller: reads succeed, an Ask guard returns the approval hint instead of running', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin])
        const client = yield* connect(kernel)
        const refused = yield* client.callTool({ name: 'notes.add', arguments: { text: 'from mcp' } })
        assert.isTrue(refused.isError)
        assert.match(textOf(refused), /needs a human's approval \(MCP callers need approval to add notes\)/)
        const listed = yield* client.callTool({ name: 'notes.list', arguments: {} })
        assert.isNotTrue(listed.isError)
        assert.deepStrictEqual(JSON.parse(textOf(listed)), [])
        const invalid = yield* client.callTool({ name: 'notes.add', arguments: { title: 1 } })
        assert.isTrue(invalid.isError)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a subscribed resource gets resources/updated when its watch emits; a reload adds tools with tools/list_changed', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const plugins = [mcpPlugin({ defaultExposures: false }), notesPlugin]
        const kernel = yield* makeKernel(plugins)
        const client = yield* connect(kernel)
        const resources = yield* client.listResources()
        assert.deepStrictEqual(
          resources.resources.map(resource => resource.uri),
          ['notrecode://notes'],
        )
        yield* client.subscribe({ uri: 'notrecode://notes' })
        // The local user (not an MCP caller) adds a note; the guard only asks MCP callers.
        yield* kernel.invoke(notesAdd, { text: 'hello' })
        const updated = yield* nextNotification(client, 'notifications/resources/updated')
        assert.deepStrictEqual(updated.payload, { uri: 'notrecode://notes' })
        const read = yield* client.readResource({ uri: 'notrecode://notes' })
        const content = read.contents[0]
        assert.include(content !== undefined && 'text' in content ? content.text : '', 'hello')

        yield* kernel.reload([...plugins, extraPlugin])
        yield* nextNotification(client, 'notifications/tools/list_changed')
        const names = (yield* client.listTools()).tools.map(tool => tool.name)
        assert.include(names, 'notes.count')
        yield* kernel.reload(plugins)
        // A removal must be announced too, not only an addition.
        yield* nextNotification(client, 'notifications/tools/list_changed')
        assert.notInclude(
          (yield* client.listTools()).tools.map(tool => tool.name),
          'notes.count',
        )
        const gone = yield* Effect.flip(client.callTool({ name: 'notes.count', arguments: {} }))
        assert.strictEqual(gone.code, McpSchema.INVALID_PARAMS_ERROR_CODE)
        assert.match(gone.message, /not found/)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('tools/list matches a fresh connection after either plugin is added last', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const mcp = mcpPlugin({ defaultExposures: false })
        const plugins = [mcp, notesPlugin, extraPlugin]
        for (const initial of [notesPlugin, extraPlugin]) {
          const kernel = yield* makeKernel([mcp, initial])
          const client = yield* connect(kernel)
          yield* client.listTools()
          yield* settle(client)
          yield* kernel.reload(plugins)
          yield* nextNotification(client, 'notifications/tools/list_changed')
          const fresh = yield* connect(kernel)
          const expected = (yield* fresh.listTools()).tools
          assert.includeMembers(
            expected.map(tool => tool.name),
            ['notes.count', 'notes.add'],
          )
          assert.deepStrictEqual((yield* client.listTools()).tools, expected)
        }
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('two sessions read the same tools/list, byte for byte, and a reload of the same plugins keeps it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const plugins = [mcpPlugin({ defaultExposures: false }), notesPlugin, extraPlugin]
        const kernel = yield* makeKernel(plugins)
        // The tool list heads every prompt: another order or another word there writes the whole prompt to the cache again.
        const listed = (client: McpTest.Client) => Effect.map(client.listTools(), answer => JSON.stringify(answer.tools))
        const first = yield* connect(kernel)
        const before = yield* listed(first)
        assert.include(before, 'notes.count')
        assert.strictEqual(yield* listed(yield* connect(kernel)), before)
        yield* kernel.reload(plugins)
        assert.strictEqual(yield* listed(first), before)
        assert.strictEqual(yield* listed(yield* connect(kernel)), before)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a plugin loaded while the server read its first tool list is listed too', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const plugins = [mcpPlugin({ defaultExposures: false }), notesPlugin]
        const kernel = yield* makeKernel(plugins)
        const reload = yield* Effect.cached(kernel.reload([...plugins, extraPlugin]))
        const client = yield* connect({
          ...kernel,
          // The first list is answered by the generation before the reload, as a slow start reads it.
          invoke: (operation, input, options) => {
            const answer = kernel.invoke(operation, input, options)
            return operation.id === toolsList.id ? Effect.tap(answer, () => Effect.orDie(reload)) : answer
          },
        })
        const names = Effect.map(client.listTools(), listed => listed.tools.map(tool => tool.name))
        const listed = yield* names.pipe(Effect.repeat({ until: found => found.includes('notes.count'), schedule: Schedule.spaced('20 millis') }))
        assert.include(listed, 'notes.add')
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a reload that drops a plugin announces the tools and the resource it took away', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const plugins = [mcpPlugin({ defaultExposures: false }), notesPlugin]
        const kernel = yield* makeKernel(plugins)
        const client = yield* connect(kernel)
        assert.lengthOf((yield* client.listResources()).resources, 1)
        yield* settle(client)
        yield* kernel.reload([mcpPlugin({ defaultExposures: false }), extraPlugin])
        // Both catalogs changed; each sends its own notification, and neither waits on a client request.
        yield* nextNotification(client, 'notifications/tools/list_changed')
        yield* nextNotification(client, 'notifications/resources/list_changed')
        assert.deepStrictEqual((yield* client.listResources()).resources, [])
        assert.deepStrictEqual(
          (yield* client.listTools()).tools.map(tool => tool.name),
          ['notes.count'],
        )
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a flat client sees the tool a reload takes away leave its list', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const plugins = [mcpPlugin({ defaultExposures: false }), notesPlugin]
        const kernel = yield* makeKernel(plugins)
        // `notrecode` is a flat client: it lists every tool, so every catalog delta reaches its `tools/list`.
        const client = yield* McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: local }), {
          protocols: [McpProtocol.v2025_11_25],
          clientInfo: { name: 'notrecode', version: '0' },
        })
        yield* client.listTools()
        yield* settle(client)
        yield* kernel.reload([...plugins, extraPlugin])
        yield* nextNotification(client, 'notifications/tools/list_changed')
        assert.include(
          (yield* client.listTools()).tools.map(tool => tool.name),
          'notes.count',
        )
        yield* settle(client)
        yield* kernel.reload(plugins)
        yield* nextNotification(client, 'notifications/tools/list_changed')
        assert.deepStrictEqual(
          (yield* client.listTools()).tools.map(tool => tool.name),
          ['notes.add', 'notes.list'],
        )
      }),
    ).pipe(Effect.provide(services())),
  )
})
