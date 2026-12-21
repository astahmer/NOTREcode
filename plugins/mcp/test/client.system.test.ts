import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, FileSystem, Path, Queue, Schema, Stream } from 'effect'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { HarnessEvent } from '../src/contracts/events.ts'
import { toolsSearch } from '../src/contracts/search.ts'
import { mcpServersAdd, mcpServersList, mcpServersRemove } from '../src/contracts/servers.ts'
import { toolsCall } from '../src/contracts/tools.ts'
import { mcpPlugin } from '../src/index.ts'
import { awaitGeneration, fixtureServer, hasOperation, services } from './harness.ts'

const fake = {
  name: 'fake',
  transport: { _tag: 'Stdio' as const, command: 'node', args: [fixtureServer] },
  subscribe: ['fake://counter'],
}

// Each test spawns the fixture server (a Node process loading Effect), which takes longer than the 2 s default.
const spawnTimeout = 10_000

describe('MCP client', () => {
  it.live(
    "registers a stdio server's tools as operations, follows tools/list_changed, and turns notifications into events",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel([mcpPlugin({ exposeReadToolsFrom: ['fake'] })])
          const events = yield* Queue.unbounded<HarnessEvent>()
          // `after: 0` makes the watch gap-free across the generation swaps the tool changes cause.
          yield* kernel.streamEncoded('events.watch', { sources: ['mcp:*'], after: 0 }).pipe(
            Stream.mapEffect(event => Schema.decodeUnknownEffect(HarnessEvent)(event)),
            Stream.runForEach(event => Queue.offer(events, event)),
            Effect.forkScoped,
          )

          const status = yield* kernel.invoke(mcpServersAdd, { server: fake })
          assert.strictEqual(status.state, 'connected')
          assert.deepStrictEqual([...status.operations].sort(), ['mcp.fake.add_tool', 'mcp.fake.bump', 'mcp.fake.echo', 'mcp.fake.exit'])
          assert.deepStrictEqual(status.serverInfo, { name: 'fake', version: '1.0.0' })

          const echo = yield* kernel.operation('mcp.fake.echo')
          assert.strictEqual(echo.kind, 'query')
          assert.deepStrictEqual(yield* kernel.invokeEncoded('mcp.fake.echo', { text: 'hi' }), {
            text: 'echo: hi',
            content: [{ type: 'text', text: 'echo: hi' }],
            structured: null,
          })

          const matches = yield* kernel.invoke(toolsSearch, { query: 'fake echo' })
          assert.include(
            matches.tools.map(tool => tool.operation),
            'mcp.fake.echo',
          )
          assert.deepStrictEqual(yield* kernel.invoke(toolsCall, { operation: 'mcp.fake.echo', input: { text: 'gateway' } }), {
            text: 'echo: gateway',
            content: [{ type: 'text', text: 'echo: gateway' }],
            structured: null,
          })
          assert.strictEqual((yield* Effect.flip(kernel.invoke(toolsCall, { operation: 'mcp.fake.bump' })))._tag, 'ToolNotExposed')

          // The remote JSON Schema is what tools.list (and `ops describe`) show.
          const listed = yield* kernel.invoke(toolsList, { include: ['mcp.*'] })
          const echoTool = listed.tools.find(tool => tool.operation === 'mcp.fake.echo')
          assert.deepStrictEqual(JSON.stringify(echoTool?.inputSchema).includes('"text"'), true)
          assert.strictEqual(echoTool?.readOnly, true)

          // A tool registered at runtime: the server sends tools/list_changed, the plugin re-lists and refreshes the kernel.
          yield* kernel.invokeEncoded('mcp.fake.add_tool', { name: 'late' })
          yield* awaitGeneration(kernel, hasOperation('mcp.fake.late'))
          assert.deepInclude(yield* kernel.invokeEncoded('mcp.fake.late', {}), { text: 'late: late' })
          const changed = yield* Queue.take(events)
          assert.strictEqual(changed.type, 'notifications/tools/list_changed')
          assert.strictEqual(changed.source, 'mcp:fake')

          // The subscribed resource: bump sends resources/updated, which becomes an event with the URI as subject.
          yield* kernel.invokeEncoded('mcp.fake.bump', {})
          const updated = yield* Queue.take(events).pipe(Effect.repeat({ until: event => event.type === 'notifications/resources/updated' }))
          assert.strictEqual(updated.subject, 'fake://counter')

          yield* Effect.flip(kernel.invokeEncoded('mcp.servers.remove', { name: 'fake' }))
          assert.isTrue(hasOperation('mcp.fake.echo')(yield* kernel.operations), 'a remove without confirm: true changes nothing')
          const removed = yield* kernel.invoke(mcpServersRemove, { name: 'fake', confirm: true })
          assert.isTrue(removed.removed)
          assert.isFalse(hasOperation('mcp.fake.echo')(yield* kernel.operations))
          assert.deepStrictEqual(yield* kernel.invoke(mcpServersList, {}), [])
        }),
      ).pipe(Effect.provide(services())),
    spawnTimeout,
  )

  it.live(
    'a server process that exits keeps its tools listed, and the next call reconnects it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel([mcpPlugin()])
          yield* kernel.invoke(mcpServersAdd, { server: { name: 'fake', transport: fake.transport } })
          assert.strictEqual((yield* Effect.flip(kernel.invoke(toolsCall, { operation: 'mcp.fake.echo' })))._tag, 'ToolNotExposed')
          const lost = yield* Effect.flip(kernel.invokeEncoded('mcp.fake.exit', {}))
          assert.match(JSON.stringify(lost), /next call reconnects.*check whether exit ran/)
          assert.isTrue(hasOperation('mcp.fake.echo')(yield* kernel.operations), 'the tools stay listed while the server is down')
          assert.deepInclude(yield* kernel.invokeEncoded('mcp.fake.echo', { text: 'back' }), { text: 'echo: back' })
          // A write is sent on the new process too: the dead one was known dead before anything was sent.
          yield* Effect.flip(kernel.invokeEncoded('mcp.fake.exit', {}))
          assert.deepInclude(yield* kernel.invokeEncoded('mcp.fake.bump', {}), { text: 'count 1' })
          const [status] = yield* kernel.invoke(mcpServersList, {})
          assert.strictEqual(status?.state, 'connected')
        }),
      ).pipe(Effect.provide(services())),
    spawnTimeout * 2,
  )

  it.live(
    'a server that is down at the next start lists the tools it answered last time, and the first call connects it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const down = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-mcp-down-' }), 'down')
          const server = { name: 'fake', transport: { _tag: 'Stdio' as const, command: 'node', args: [fixtureServer], env: { FAKE_DOWN_WHEN: down } } }
          // The first start connects and saves the tool list; both kernels share one database, like two runs of one installation.
          yield* Effect.scoped(Effect.flatMap(makeKernel([mcpPlugin()]), kernel => kernel.invoke(mcpServersAdd, { server })))
          yield* fs.writeFileString(down, '')

          const kernel = yield* makeKernel([mcpPlugin()])
          assert.isTrue(hasOperation('mcp.fake.echo')(yield* kernel.operations), 'the saved tools are listed while the server is down')
          const [offline] = yield* kernel.invoke(mcpServersList, {})
          assert.strictEqual(offline?.state, 'disconnected')
          assert.match(offline?.error ?? '', /saved tools stay listed and the next call reconnects/)
          assert.match(JSON.stringify(yield* Effect.flip(kernel.invokeEncoded('mcp.fake.echo', { text: 'x' }))), /reconnecting failed/)

          yield* fs.remove(down)
          assert.deepInclude(yield* kernel.invokeEncoded('mcp.fake.echo', { text: 'up' }), { text: 'echo: up' })
          const [online] = yield* kernel.invoke(mcpServersList, {})
          assert.strictEqual(online?.state, 'connected')
        }),
      ).pipe(Effect.provide(services())),
    spawnTimeout * 2,
  )

  it.live(
    'a server that cannot start is reported with a hint, and does not block the other operations',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel([mcpPlugin({ connectTimeout: '5 seconds' })])
          const status = yield* kernel.invoke(mcpServersAdd, {
            server: { name: 'broken', transport: { _tag: 'Stdio', command: 'node', args: ['-e', 'process.exit(3)'] } },
          })
          assert.strictEqual(status.state, 'failed')
          assert.match(status.error ?? '', /mcp\.servers\.refresh/)
          const conflict = yield* Effect.flip(kernel.invoke(mcpServersAdd, { server: { name: 'broken', transport: { _tag: 'Stdio', command: 'node' } } }))
          assert.strictEqual(conflict._tag, 'McpServerConflict')
        }),
      ).pipe(Effect.provide(services())),
    spawnTimeout,
  )

  // A `secret:ALIAS` nothing holds is this server's failure too: the setup that resolved it inline used to fail, take
  // the whole mcp plugin with it, and leave every exposure mark targeting an operation the generation no longer had.
  it.live(
    'a server whose secret reference this installation does not hold is reported, and the plugin still loads',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel([mcpPlugin()])
          const status = yield* kernel.invoke(mcpServersAdd, {
            server: {
              name: 'unfunded',
              transport: { _tag: 'Stdio', command: 'node', args: [fixtureServer], env: { FAKE_TOKEN: 'secret:NOT_STORED' } },
            },
          })
          assert.strictEqual(status.state, 'failed')
          assert.match(status.error ?? '', /secret:NOT_STORED/)
          assert.match(status.error ?? '', /mcp\.servers\.refresh/)
          assert.isTrue(hasOperation('tools.exposed')(yield* kernel.operations), 'the generation still has the mcp plugin')
        }),
      ).pipe(Effect.provide(services())),
    spawnTimeout,
  )
})
