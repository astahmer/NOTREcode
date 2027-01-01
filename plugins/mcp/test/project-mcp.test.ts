import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, FileSystem, Path } from 'effect'
import { mcpServersList } from '../src/contracts/servers.ts'
import { mcpPlugin } from '../src/index.ts'
import { fixtureServer, hasOperation, services } from './harness.ts'

/**
 * A trusted project's `.mcp.json` loads through the sessions Claude reader: its stdio and HTTP servers join
 * `mcp.servers.list` with source `project` and register their tools, environment and header values become
 * `secret:ALIAS` references with the `notre secrets set` hint, an SSE or WebSocket server is listed unsupported with
 * its reason, an untrusted project loads nothing and names `notre trust`, and turning the setting off removes the
 * project servers again.
 */

const fixture = {
  local: { type: 'stdio', command: 'node', args: [fixtureServer] },
  remote: {
    type: 'http',
    url: 'https://mcp.example.test/mcp',
    headers: { Authorization: 'Bearer literal-header-secret' },
  },
  'secret-server': {
    type: 'stdio',
    command: 'node',
    args: [fixtureServer],
    env: { API_KEY: 'literal-env-secret' },
  },
  'sse-one': { type: 'sse', url: 'https://mcp.example.test/sse' },
  'ws-one': { type: 'ws', url: 'wss://mcp.example.test/ws' },
}

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'mcp-project-' })
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* fs.writeFileString(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: fixture }))

  return project
})

const boot = (options: { readonly projectMcpJson: boolean; readonly project: string; readonly trusted: boolean }) =>
  makeKernel([
    mcpPlugin({
      projectMcpJson: options.projectMcpJson,
      project: options.project,
      projectTrusted: Effect.succeed(options.trusted),
    }),
  ])

// The local fixture server is a Node process loading Effect, which takes longer than the 2 s default.
const spawnTimeout = 10_000

describe("a project's .mcp.json", () => {
  it.live(
    'trusted: loads its servers, marks them project, never shows a secret value, reports missing secrets and unsupported transports',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const project = yield* scratch
          const kernel = yield* boot({ projectMcpJson: true, project, trusted: true })
          const listed = yield* kernel.invoke(mcpServersList, {})

          const local = listed.find(server => server.name === 'local')
          assert.deepInclude(local, { source: 'project', transport: 'stdio', state: 'connected' })
          assert.isTrue(hasOperation('mcp.local.echo')(yield* kernel.operations), 'its tools register as operations')

          const remote = listed.find(server => server.name === 'remote')
          assert.deepInclude(remote, { source: 'project', transport: 'http', state: 'failed' })
          assert.include(remote?.problem?.detail ?? '', 'notre secrets set REMOTE_AUTHORIZATION')

          const secretServer = listed.find(server => server.name === 'secret-server')
          assert.deepInclude(secretServer, { source: 'project', transport: 'stdio', state: 'failed' })
          assert.include(secretServer?.problem?.detail ?? '', 'notre secrets set SECRET_SERVER_API_KEY')

          const sse = listed.find(server => server.name === 'sse-one')
          assert.deepInclude(sse, { source: 'project', transport: 'sse', state: 'unsupported' })
          assert.include(sse?.reason ?? '', 'sse')

          const ws = listed.find(server => server.name === 'ws-one')
          assert.deepInclude(ws, { source: 'project', transport: 'websocket', state: 'unsupported' })
          assert.include(ws?.reason ?? '', 'websocket')

          const json = JSON.stringify(listed)
          assert.notInclude(json, 'literal-env-secret', 'an environment value is never copied in clear')
          assert.notInclude(json, 'literal-header-secret', 'a header value is never copied in clear')
        }),
      ).pipe(Effect.provide(services())),
    spawnTimeout,
  )

  it.live(
    'untrusted: loads nothing and says which trust command to run',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const project = yield* scratch
          const kernel = yield* boot({ projectMcpJson: true, project, trusted: false })
          const listed = yield* kernel.invoke(mcpServersList, {})

          assert.isUndefined(listed.find(server => server.name === 'local'))
          assert.isUndefined(listed.find(server => server.name === 'sse-one'))
          assert.isFalse(hasOperation('mcp.local.echo')(yield* kernel.operations))
          assert.include(JSON.stringify(listed), 'notre trust')
        }),
      ).pipe(Effect.provide(services())),
    spawnTimeout,
  )

  it.live(
    'off: loads no project server, and turning the setting off removes servers already loaded',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const project = yield* scratch
          const kernel = yield* boot({ projectMcpJson: true, project, trusted: true })
          assert.isTrue(hasOperation('mcp.local.echo')(yield* kernel.operations))

          yield* kernel.reload([mcpPlugin({ projectMcpJson: false, project, projectTrusted: Effect.succeed(true) })])
          assert.isFalse(hasOperation('mcp.local.echo')(yield* kernel.operations), 'turning the setting off removes its tools')
          assert.deepStrictEqual(yield* kernel.invoke(mcpServersList, {}), [], 'and its server entries')
        }),
      ).pipe(Effect.provide(services())),
    spawnTimeout,
  )
})
