import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { mcpPlugin } from '@notrecode/mcp/plugin'
import { mcpServersAdd } from '@notrecode/mcp/contracts/servers'
import { layerEnvSecrets } from '@notrecode/runtime'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { scratch } from '@notrecode/cli-testing/scratch'

const ToolOutput = Schema.Struct({ text: Schema.String })

describe('notre mcp serve', () => {
  it.live(
    'an MCP client spawns `notre mcp serve`, registers its exposed tools as operations, creates a thread and lists it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const main = path.join(import.meta.dirname, '..', 'src', 'main.ts')
        // MCP callers' writes ask first unless the installation runs with full access.
        yield* (yield* FileSystem.FileSystem).writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
        const kernel = yield* makeKernel([mcpPlugin({ connectTimeout: '20 seconds' })])
        const status = yield* kernel.invoke(mcpServersAdd, {
          server: {
            name: 'notre',
            transport: { _tag: 'Stdio', command: 'node', args: [main, 'mcp', 'serve'], env: { NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project } },
          },
        })
        assert.strictEqual(status.state, 'connected', status.error ?? '')
        assert.includeMembers([...status.operations], ['mcp.notre.threads.create', 'mcp.notre.threads.list', 'mcp.notre.tools.list'])
        // A model reading the tool list gets the operation's description, not its JSON Schema: the description has to name
        // the text part's shape itself, or a caller guesses at `parts` and the server rejects the message.
        const messageTool = (yield* kernel.operations).find(operation => operation.id === 'mcp.notre.messages.send')
        assert.isDefined(messageTool, 'notre mcp serve exposes messages.send as a tool')
        const descriptor = messageTool?.description ?? ''
        assert.include(descriptor, '"_tag": "Text"')
        assert.include(descriptor, '"text"')
        yield* kernel.invokeEncoded('mcp.notre.threads.create', { title: 'made over MCP' })
        const page = yield* kernel.invokeEncoded('mcp.notre.threads.list', {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ToolOutput)))
        assert.include(page.text, 'made over MCP')
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            SqlitePlatform.node({ filename: ':memory:' }),
            NodeServices.layer,
            layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
          ),
        ),
      ),
    // Spawns the real CLI, which boots every capability before it answers `initialize`.
    30_000,
  )

  it.live(
    'a CLI agent turn hands it NOTRE_THREAD_ID: its calls run in that thread, so the thread’s own approval mode applies',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const main = path.join(import.meta.dirname, '..', 'src', 'main.ts')
        const thread = 'thread-scoped-by-env'
        // `notre config set approvals.mode full-access --scope thread --thread <id>` writes this file.
        yield* fs.makeDirectory(path.join(dirs.home, 'data', 'config', 'threads'), { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'data', 'config', 'threads', `${thread}.json`), JSON.stringify({ approvals: { mode: 'full-access' } }))
        const kernel = yield* makeKernel([mcpPlugin({ connectTimeout: '20 seconds' })])
        const env = { NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project }
        const connect = (name: string, extra: Record<string, string>) =>
          kernel.invoke(mcpServersAdd, {
            server: {
              name,
              transport: { _tag: 'Stdio', command: 'node', args: [main, 'mcp', 'serve', '--expose', 'approvals.getMode'], env: { ...env, ...extra } },
            },
          })
        const modeOf = (name: string) =>
          kernel.invokeEncoded(`mcp.${name}.approvals.getMode`, {}).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ToolOutput)),
            Effect.map(output => output.text),
          )
        const scoped = yield* connect('turn', { NOTRE_THREAD_ID: thread })
        assert.strictEqual(scoped.state, 'connected', scoped.error ?? '')
        const inThread = yield* modeOf('turn')
        assert.include(inThread, 'full-access')
        assert.include(inThread, '"thread"')
        const unscoped = yield* connect('plain', {})
        assert.strictEqual(unscoped.state, 'connected', unscoped.error ?? '')
        assert.include(yield* modeOf('plain'), '"default"', 'without the variable the server answers for no thread')
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            SqlitePlatform.node({ filename: ':memory:' }),
            NodeServices.layer,
            layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
          ),
        ),
      ),
    // Spawns the real CLI twice; each boots every capability before it answers `initialize`.
    60_000,
  )
})
