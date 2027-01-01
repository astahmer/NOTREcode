import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ServerConfig, ServerName, type ServerStatus } from './contracts/servers.ts'

/**
 * Reads a project's `.mcp.json` into MCP server configurations for a generation. The file is read through the sessions
 * plugin's existing Claude settings reader (one parser for every harness file), so no secret value ever leaves the
 * reader: environment and header values become `secret:ALIAS` references through the same mapping
 * (`sessions.settings.apply`), and a server that needs one waits for it with the `notre secrets set` hint. An entry whose
 * transport NOTREcode lacks (SSE, WebSocket) is reported unsupported with its reason; an untrusted project reads nothing
 * and reports the trust command to run.
 */
interface ProjectServer {
  readonly config: ServerConfig
  readonly source: 'project'
}

interface ProjectServers {
  readonly configs: ReadonlyArray<ProjectServer>
  /** Servers or notices to list beside the configured ones (unsupported transport, invalid file, untrusted project). */
  readonly statuses: ReadonlyArray<ServerStatus>
}

const notice = (input: {
  readonly name: string
  readonly transport: ServerStatus['transport']
  readonly target: string
  readonly state: 'unsupported' | 'untrusted'
  readonly summary: string
  readonly reason: string
}): ServerStatus => ({
  name: input.name,
  source: 'project',
  transport: input.transport,
  target: input.target,
  state: input.state,
  error: input.reason,
  problem: { summary: input.summary, fix: 'edit', detail: input.reason },
  operations: [],
  serverInfo: null,
  enabled: true,
  reason: input.reason,
})

const transportOfDeclared = (declared: string | undefined): ServerStatus['transport'] => {
  const type = declared?.toLowerCase()
  if (type === 'sse') return 'sse'
  if (type === 'ws' || type === 'websocket' || type === 'websockets') return 'websocket'
  if (type === 'stdio') return 'stdio'
  if (type === 'http') return 'http'
  return 'unknown'
}

const targetOf = (
  transport: { readonly kind: 'stdio'; readonly command: string; readonly args: ReadonlyArray<string> } | { readonly kind: 'http'; readonly url: string },
) => (transport.kind === 'stdio' ? [transport.command, ...transport.args].join(' ') : transport.url)

const withoutQuery = (url: string) => {
  const query = url.indexOf('?')
  return query < 0 ? url : `${url.slice(0, query)}?…`
}

/** Whether the file declares a remote transport NOTREcode does not speak: SSE, WebSocket or an unknown one. */
const unsupportedDeclared = (declared: string | undefined): string | undefined => {
  if (declared === undefined) return undefined
  const type = declared.toLowerCase()
  if (type === 'stdio' || type === 'http') return undefined
  return type
}

/**
 * Loads `<project>/.mcp.json` for the MCP plugin. Nothing is read when the file is absent or `trusted` is false: an
 * untrusted project only reports the trust command that would load it.
 */
export const loadProjectServers = Effect.fn('project mcp json read')(function* (input: {
  readonly project: string
  readonly trusted: boolean
}): Effect.fn.Return<ProjectServers, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(input.project, '.mcp.json')
  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return { configs: [], statuses: [] }
  if (!input.trusted)
    return {
      configs: [],
      statuses: [
        notice({
          name: '.mcp.json',
          transport: 'unknown',
          target: file,
          state: 'untrusted',
          summary: 'Project not trusted',
          reason: 'the project is not trusted: run `notre trust` to load its .mcp.json',
        }),
      ],
    }

  const text = yield* Effect.option(fs.readFileString(file))
  if (Option.isNone(text))
    return {
      configs: [],
      statuses: [
        notice({
          name: '.mcp.json',
          transport: 'unknown',
          target: file,
          state: 'unsupported',
          summary: 'Could not read .mcp.json',
          reason: `the file ${file} could not be read; check its permissions, then reload`,
        }),
      ],
    }

  const [{ HarnessSettingsReaders }, { PlannedTransports }] = yield* Effect.promise(() =>
    Promise.all([import('@notrecode/sessions/settings-readers'), import('@notrecode/sessions/settings-plan')]),
  )
  const read = HarnessSettingsReaders.claude({ project: input.project, files: [{ path: file, role: 'claude', text: text.value }] })
  const invalid = read.invalid.find(entry => entry.path === file)
  if (invalid !== undefined)
    return {
      configs: [],
      statuses: [
        notice({
          name: '.mcp.json',
          transport: 'unknown',
          target: file,
          state: 'unsupported',
          summary: 'Could not read .mcp.json',
          reason: `not a usable .mcp.json (${invalid.reason}); fix the file, then reload`,
        }),
      ],
    }

  const configs: Array<ProjectServer> = []
  const statuses: Array<ServerStatus> = []
  for (const server of read.settings.mcpServers) {
    const transport = server.transport.kind === 'stdio' ? 'stdio' : 'http'
    const target = server.transport.kind === 'stdio' ? targetOf(server.transport) : withoutQuery(server.transport.url)
    const declaredType = server.declaredType ?? (server.transport.kind === 'http' && /^wss?:\/\//iu.test(server.transport.url) ? 'ws' : undefined)
    const validName = Option.isSome(Schema.decodeUnknownOption(ServerName)(server.name))
    if (!validName) {
      statuses.push(
        notice({
          name: server.name,
          transport,
          target,
          state: 'unsupported',
          summary: 'Invalid server name',
          reason: `the server name ${server.name} is not valid here (lower-case letters, digits, _ and -, at most 32); rename it in .mcp.json`,
        }),
      )
      continue
    }
    const unsupported = unsupportedDeclared(declaredType)
    if (unsupported !== undefined) {
      const declared = transportOfDeclared(unsupported)
      const label = declared === 'sse' ? 'sse' : declared === 'websocket' ? 'websocket' : unsupported
      statuses.push(
        notice({
          name: server.name,
          transport: declared,
          target,
          state: 'unsupported',
          summary: `Unsupported ${label} transport`,
          reason: `the ${label} transport is not supported: notrecode connects over stdio or streamable HTTP; use an HTTP endpoint at the same URL if the server offers one`,
        }),
      )
      continue
    }
    if (server.transport.kind === 'http' && server.transport.url.includes('?')) {
      statuses.push(
        notice({
          name: server.name,
          transport: 'http',
          target,
          state: 'unsupported',
          summary: 'URL carries a query string',
          reason: 'the URL carries a query string, which may hold a token; move the token to a header secret and use the URL without the query in .mcp.json',
        }),
      )
      continue
    }
    const planned = PlannedTransports.fromHarness(server.name, server.transport)
    const decoded = Schema.decodeUnknownOption(ServerConfig)({ name: server.name, transport: planned.input })
    if (Option.isNone(decoded)) {
      statuses.push(
        notice({
          name: server.name,
          transport,
          target,
          state: 'unsupported',
          summary: 'Unsupported server entry',
          reason: `the server ${server.name} cannot be read as a stdio command or an HTTP endpoint; check it in .mcp.json`,
        }),
      )
      continue
    }
    configs.push({ config: decoded.value, source: 'project' })
  }
  return { configs, statuses }
})
