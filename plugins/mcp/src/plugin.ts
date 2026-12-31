import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { mcpServersCommand, mcpServersPopover, mcpServersSettingsSection } from './ui-metadata.ts'
import { contribute, type Contribution, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, Participants, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelHandleShape, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { type Plugin } from '@notrecode/kernel/plugin'
import { processState } from '@notrecode/kernel/process-state'
import { secretsRemove, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { effectiveMode } from '@notrecode/runtime-contracts/approval-mode'
import { ApprovalModes } from '@notrecode/runtime-contracts/approvals'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { migrate, rewriteInBatches } from '@notrecode/storage'
import { type Duration, Effect, type FileSystem, Option, type Path, Record, Redacted, Schema, Stream } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { defaultExposures, listTools, ToolCatalog } from './catalog.ts'
import { searchCatalog } from './search.ts'
import { confirmsInput, makeStandingApprovals, SqlFailure, type StandingApprovals, standingApprovalMigration, validPattern } from './standing-approvals.ts'
import { ToolSurfaces } from './surface.ts'
import type { ConnectionPool, Lease } from './client.ts'
import type { Client, Pending, Tokens } from './oauth.ts'
import { exposeTools, toolsExposed, toolsList } from '@notrecode/runtime-contracts/exposure'
import { operations as staticOperations } from './contracts.ts'
import { eventsPublish, eventsRecent, eventsWatch } from './contracts/events.ts'
import { toolsSearch } from './contracts/search.ts'
import {
  mcpServersAdd,
  mcpServersConfig,
  mcpServersList,
  mcpServersRefresh,
  mcpApprovalsGrant,
  mcpApprovalsList,
  mcpApprovalsRevoke,
  McpApprovalInvalid,
  McpLoginFailed,
  mcpServersSignIn,
  mcpServersSignInComplete,
  mcpServersSignOut,
  mcpServersRemove,
  mcpServersRestore,
  mcpServersDisable,
  mcpServersEnable,
  McpServerConflict,
  McpServerNotFound,
  McpStorageFailure,
  ServerConfig,
  type ServerStatus,
} from './contracts/servers.ts'
import { codemodeRunId } from '@notrecode/runtime-contracts/codemode-turn'
import { toolsCall, toolsDescribe, toolsIds, toolsSurface, type SurfaceChannel, type ToolSurface } from './contracts/tools.ts'
import { type EventHub, makeEventHub } from './events.ts'
import { loadProjectServers } from './project-servers.ts'
import { versionOf } from './version.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { McpServerAsks, type ReadStored, ServerAliases, type TurnOperations } from '@notrecode/runtime-contracts/mcp-server-asks'

export interface McpPluginOptions {
  /** How long connecting to one server (spawn, initialize, list tools) may take before it is reported as failed. Default 10 seconds. */
  readonly connectTimeout?: Duration.Input
  /** Events `events.recent` and resumed `events.watch` calls can still see. Default 256. */
  readonly retainEvents?: number
  /** Mark the harness's own reads, `threads.create`, `messages.send` and the live lists as exposed. Default true. */
  readonly defaultExposures?: boolean
  readonly exposeReadToolsFrom?: ReadonlyArray<string>
  /**
   * MCP callers (`kind: 'mcp'`) changing anything: `ask` (default) asks before every mutation unless the effective
   * approval mode is `full-access`; `guards` leaves it to the other guards alone.
   */
  readonly callerWrites?: 'ask' | 'guards'
  /** How each channel lists tools (`tools.surface`): every tool, or a core plus search/describe/call past a size. Default `auto`. */
  readonly surfaces?: Partial<Record.ReadonlyRecord<SurfaceChannel, ToolSurface>>
  /** Load the servers in a trusted project's `.mcp.json`. Default false. */
  readonly projectMcpJson?: boolean
  /** The project whose `.mcp.json` may load; default: the runtime's `RuntimeConfig.project`. */
  readonly project?: string | null
  /** Whether that project is trusted; default: the runtime's `PluginControl.projectTrusted` (untrusted when absent). */
  readonly projectTrusted?: Effect.Effect<boolean>
}

/** The name the MCP client reports (`clientInfo.name`): its participant id without the `mcp:` prefix. */
const clientNameOf = (participantId: string) => participantId.replace(/^mcp:/u, '')

/** Whether the exposure of one operation marks it destructive (`tools.exposed`); read only where an approval covers it. */
const markedDestructive = (id: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invoke(toolsExposed, {}).pipe(
      Effect.map(exposed => exposed.some(entry => entry._tag === 'Tool' && entry.operation === id && entry.destructive === true)),
      Effect.orElseSucceed(() => false),
    ),
  )

/**
 * Asks before every mutation an MCP caller runs, unless the effective approval mode is full access or a person granted
 * that one client a standing approval for the operation. A destructive operation always asks: what a person approved
 * once, they approved for the calls that could be taken back.
 */
const callerWritesAsk = (standing: StandingApprovals) =>
  contributeEach({
    // `tools.call` runs another tool and `codemode.run` runs each inner call: their own admission asks when it changes state.
    select: operation => operation.kind === 'mutation' && operation.id !== toolsCall.id && operation.id !== codemodeRunId,
    build: operation => {
      return {
        phase: 'admit' as const,
        name: `caller-writes:${operation.id}`,
        match: { participant: 'mcp' as const },
        guard: () =>
          Effect.gen(function* () {
            const mode = yield* effectiveMode('approvals.getMode')
            if (ApprovalModes.isFullAccess(mode)) return Verdict.allow
            const invocation = yield* CurrentInvocation
            const name = clientNameOf(invocation.participant.id)
            const covering = yield* standing
              .covering({ client: invocation.participant.id, operation: operation.id })
              .pipe(Effect.orElseSucceed(() => undefined))
            if (covering === undefined)
              return Verdict.ask(
                `${operation.id} changes state and MCP callers ask first (approval mode ${mode}). Approve it, let ${name} run it from now on with \`notre mcp approvals grant ${name} ${operation.id}\`, or set full access with \`notre config set approvals.mode full-access\`.`,
              )
            if ((yield* confirmsInput(operation)) || (yield* markedDestructive(operation.id)))
              return Verdict.ask(
                `${operation.id} is destructive, so MCP callers always ask, even under standing approval ${covering.id} (${covering.operations}). Approve this call.`,
              )

            return Verdict.allow
          }),
      }
    },
  })

const migrations = [
  {
    id: '001-servers',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE IF NOT EXISTS mcp_servers (name TEXT PRIMARY KEY, config TEXT NOT NULL, updated_at INTEGER NOT NULL)`
    }),
  },
  standingApprovalMigration,
  {
    // The tool list each server answered last, for the config it answered it under: a server that cannot connect at the
    // next start keeps those tools listed and reconnects on the first call.
    id: '003-tool-lists',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE IF NOT EXISTS mcp_tool_lists (name TEXT PRIMARY KEY, config TEXT NOT NULL, tools TEXT NOT NULL, updated_at INTEGER NOT NULL)`
    }),
  },
  {
    // A signed-in server's OAuth client: what the token endpoint needs to refresh. The tokens are secrets, never here.
    id: '004-oauth-clients',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE IF NOT EXISTS mcp_oauth (name TEXT PRIMARY KEY, client_id TEXT NOT NULL, token_endpoint TEXT NOT NULL, resource TEXT NOT NULL, updated_at INTEGER NOT NULL)`
    }),
  },
  {
    // The switch (mcp.servers.disable / enable): a server switched off keeps its configuration and is never connected.
    id: '005-server-switch',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE mcp_servers ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0`
    }),
  },
  rewriteInBatches({
    id: '006-server-revision',
    table: 'mcp_servers',
    prepare: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE mcp_servers ADD COLUMN revision TEXT NOT NULL DEFAULT ''`
    }),
    rewrite: ({ after, upTo }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE mcp_servers SET revision = hex(randomblob(16)) WHERE rowid > ${after} AND rowid <= ${upTo} AND revision = ''`
      }),
  }),
  {
    // The settings a change made with `keep` replaced (a pack's), and the revision that change wrote: mcp.servers.restore
    // puts them back while the server still holds that revision. The same private values as mcp_servers.
    id: '007-server-kept',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE IF NOT EXISTS mcp_server_kept (name TEXT PRIMARY KEY, config TEXT NOT NULL, written TEXT NOT NULL, updated_at INTEGER NOT NULL)`
    }),
  },
]

/** A token refresh runs between calls, for whoever's call needed it; the secret write is the installation's own. */
const refresher = () => ({ participant: { id: 'service:mcp-oauth', kind: 'service' as const }, scope: {}, correlationId: `mcp-oauth:${WallClock.randomId()}` })

/** Signing in opens a browser and stores credentials: a person's act, like granting a standing approval. */
const personOnly = {
  name: 'person-only',
  guard: () =>
    Effect.map(Effect.service(CurrentInvocation), invocation =>
      Participants.actsAsPerson(invocation.participant)
        ? Verdict.allow
        : Verdict.deny(
            'only a person signs in to an MCP server. Tell the person to run `notre mcp sign-in <name>` in a terminal, or to type `/mcp-servers` in the message box of the web app and sign in from the panel, then try again.',
          ),
    ),
}

/** How long a started sign-in waits for its browser step. */
const pendingMillis = 10 * 60 * 1000

const storeTokens = (kernel: KernelShape, name: string, tokens: Tokens) =>
  Effect.gen(function* () {
    yield* Participants.asPartOf('mcp')(
      kernel.invoke(secretsSet, { value: Redacted.make(`Bearer ${tokens.access_token}`), alias: ServerAliases.token(name), replace: true }),
    )
    if (tokens.refresh_token !== undefined)
      yield* Participants.asPartOf('mcp')(
        kernel.invoke(secretsSet, { value: Redacted.make(tokens.refresh_token), alias: ServerAliases.refresh(name), replace: true }),
      )
  }).pipe(
    Effect.mapError(
      error =>
        new McpLoginFailed({
          name,
          message: `the tokens for ${name} could not be stored (${error._tag})`,
          hint: 'Check where secrets are stored with `notre secrets backends`, then run `notre mcp sign-in` again.',
        }),
    ),
  )

type Values = Extract<ServerConfig['transport'], { readonly _tag: 'Stdio' }>['env']

/** Each setting of a server by name (`url`, `args`, `env.DEBUG`, `tools`) with its value as text, to compare two versions. */
const settingsOf = (server: ServerConfig): ReadonlyMap<string, string> => {
  const transport = server.transport
  const values = (field: string, record: Values) => Object.entries(record ?? {}).map(([key, value]) => [`${field}.${key}`, JSON.stringify(value)] as const)
  const own: ReadonlyArray<readonly [string, string]> =
    transport._tag === 'Stdio'
      ? [['command', transport.command], ['args', JSON.stringify(transport.args ?? [])], ['cwd', transport.cwd ?? ''], ...values('env', transport.env)]
      : [['url', transport.url], ...values('headers', transport.headers)]

  return new Map([
    ['transport', transport._tag],
    ['subscribe', JSON.stringify(server.subscribe ?? null)],
    ['tools', JSON.stringify(server.tools ?? null)],
    ...own,
  ])
}

/** The settings two versions of a server differ in, by name, never by value. */
const changedSettings = (from: ServerConfig, to: ServerConfig) => {
  const before = settingsOf(from)
  const after = settingsOf(to)

  return [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name) !== after.get(name)).toSorted()
}

const ConfigJson = Schema.fromJsonString(ServerConfig)
const decodeConfig = Schema.decodeUnknownEffect(ConfigJson)
const encodeConfig = Schema.encodeEffect(ConfigJson)

const makeStore = (sql: SqlClient.SqlClient) => ({
  all: sql<{ readonly config: string }>`SELECT config FROM mcp_servers ORDER BY name`.pipe(
    Effect.flatMap(rows => Effect.forEach(rows, row => decodeConfig(row.config))),
    Effect.mapError(SqlFailure.of),
  ),
  /** The servers switched off: configured, never connected. */
  disabled: sql<{ readonly name: string }>`SELECT name FROM mcp_servers WHERE disabled = 1`.pipe(
    Effect.map(rows => new Set(rows.map(row => row.name))),
    Effect.mapError(SqlFailure.of),
  ),
  selection: (name: string) =>
    sql<{ readonly config: string }>`SELECT config FROM mcp_servers WHERE name = ${name}`.pipe(
      Effect.map(rows => rows[0]?.config),
      Effect.mapError(SqlFailure.of),
    ),
  setDisabled: (name: string, disabled: boolean, selected: string | undefined) =>
    sql`UPDATE mcp_servers SET disabled = ${disabled ? 1 : 0}, updated_at = ${WallClock.currentTimeMillis()}
        WHERE name = ${name} AND (${disabled ? 1 : 0} = 1 OR config = ${selected ?? null}) RETURNING name`.pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(SqlFailure.of),
    ),
  has: (name: string) =>
    sql<{ readonly name: string }>`SELECT name FROM mcp_servers WHERE name = ${name}`.pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(SqlFailure.of),
    ),
  reports: sql<{ readonly config: string; readonly revision: string }>`SELECT config, revision FROM mcp_servers ORDER BY name`.pipe(
    Effect.flatMap(rows => Effect.forEach(rows, row => Effect.map(decodeConfig(row.config), server => ({ server, revision: row.revision })))),
    Effect.mapError(SqlFailure.of),
  ),
  /**
   * Saves a server. With `keep`, the settings it replaces are kept for mcp.servers.restore; a server whose kept settings
   * the last kept change wrote carries them on, so a restore goes back to the settings before the first change.
   */
  put: (config: ServerConfig, expected?: string, replace = true, keep = false) =>
    Effect.flatMap(Effect.mapError(encodeConfig(config), SqlFailure.of), text =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const before = keep
              ? yield* sql<{ readonly config: string; readonly revision: string }>`SELECT config, revision FROM mcp_servers WHERE name = ${config.name}`
              : []
            const written = yield* expected === undefined
              ? sql<{
                  readonly revision: string
                }>`INSERT INTO mcp_servers (name, config, updated_at, revision) VALUES (${config.name}, ${text}, ${WallClock.currentTimeMillis()}, hex(randomblob(16)))
                  ON CONFLICT (name) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at, revision = excluded.revision
                  WHERE ${replace ? 1 : 0} = 1 RETURNING revision`
              : sql<{
                  readonly revision: string
                }>`UPDATE mcp_servers SET config = ${text}, updated_at = ${WallClock.currentTimeMillis()}, revision = hex(randomblob(16))
                  WHERE name = ${config.name} AND revision = ${expected} AND ${replace ? 1 : 0} = 1 RETURNING revision`
            const revision = written[0]?.revision
            const previous = before[0]
            if (revision === undefined || previous === undefined) return revision !== undefined
            const carried = yield* sql`UPDATE mcp_server_kept SET written = ${revision}, updated_at = ${WallClock.currentTimeMillis()}
                WHERE name = ${config.name} AND written = ${previous.revision} RETURNING name`
            if (carried.length === 0)
              yield* sql`INSERT INTO mcp_server_kept (name, config, written, updated_at) VALUES (${config.name}, ${previous.config}, ${revision}, ${WallClock.currentTimeMillis()})
                  ON CONFLICT (name) DO UPDATE SET config = excluded.config, written = excluded.written, updated_at = excluded.updated_at`

            return true
          }),
        )
        .pipe(Effect.mapError(SqlFailure.of)),
    ),
  /** The kept settings of a server and how it stands now; `undefined` when nothing is kept for it. */
  kept: (name: string) =>
    Effect.gen(function* () {
      const kept = yield* sql<{ readonly config: string; readonly written: string }>`SELECT config, written FROM mcp_server_kept WHERE name = ${name}`
      const current = yield* sql<{ readonly config: string; readonly revision: string }>`SELECT config, revision FROM mcp_servers WHERE name = ${name}`
      const row = kept[0]
      if (row === undefined) return undefined
      const now = current[0]

      return {
        written: row.written,
        server: yield* decodeConfig(row.config),
        current: now === undefined ? undefined : { revision: now.revision, server: yield* decodeConfig(now.config) },
      }
    }).pipe(Effect.mapError(SqlFailure.of)),
  /** Puts the kept settings back while the server holds the revision the kept change wrote; its switch stays as it is. */
  restore: (name: string, written: string) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql`UPDATE mcp_servers SET config = (SELECT config FROM mcp_server_kept WHERE name = ${name}),
              updated_at = ${WallClock.currentTimeMillis()}, revision = hex(randomblob(16))
              WHERE name = ${name} AND revision = ${written} AND EXISTS (SELECT 1 FROM mcp_server_kept WHERE name = ${name}) RETURNING name`
          if (rows.length === 0) return false
          yield* sql`DELETE FROM mcp_server_kept WHERE name = ${name}`

          return true
        }),
      )
      .pipe(Effect.mapError(SqlFailure.of)),
  /** The saved tool list of each server, kept only where it was saved under the server's current config. */
  savedTools: (configs: ReadonlyArray<ServerConfig>) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ readonly name: string; readonly config: string; readonly tools: string }>`SELECT name, config, tools FROM mcp_tool_lists`
      const current = new Map(yield* Effect.forEach(configs, config => Effect.map(encodeConfig(config), text => [config.name, text] as const)))

      return new Map(rows.filter(row => current.get(row.name) === row.config).map(row => [row.name, row.tools]))
    }).pipe(Effect.mapError(SqlFailure.of)),
  saveTools: (config: ServerConfig, tools: string) =>
    Effect.flatMap(Effect.mapError(encodeConfig(config), SqlFailure.of), text =>
      sql`INSERT INTO mcp_tool_lists (name, config, tools, updated_at) VALUES (${config.name}, ${text}, ${tools}, ${WallClock.currentTimeMillis()})
          ON CONFLICT (name) DO UPDATE SET config = excluded.config, tools = excluded.tools, updated_at = excluded.updated_at`.pipe(
        Effect.asVoid,
        Effect.mapError(SqlFailure.of),
      ),
    ),
  oauthClient: (name: string) =>
    sql<{
      readonly client_id: string
      readonly token_endpoint: string
      readonly resource: string
    }>`SELECT client_id, token_endpoint, resource FROM mcp_oauth WHERE name = ${name}`.pipe(
      Effect.map(rows =>
        Option.map(Option.fromUndefinedOr(rows[0]), (row): Client => ({ clientId: row.client_id, tokenEndpoint: row.token_endpoint, resource: row.resource })),
      ),
      Effect.mapError(SqlFailure.of),
    ),
  putOauthClient: (name: string, client: Client) =>
    sql`INSERT INTO mcp_oauth (name, client_id, token_endpoint, resource, updated_at) VALUES (${name}, ${client.clientId}, ${client.tokenEndpoint}, ${client.resource}, ${WallClock.currentTimeMillis()})
        ON CONFLICT (name) DO UPDATE SET client_id = excluded.client_id, token_endpoint = excluded.token_endpoint, resource = excluded.resource, updated_at = excluded.updated_at`.pipe(
      Effect.asVoid,
      Effect.mapError(SqlFailure.of),
    ),
  removeOauthClient: (name: string) =>
    sql`DELETE FROM mcp_oauth WHERE name = ${name}`.pipe(
      Effect.flatMap(() => sql<{ readonly changes: number }>`SELECT changes() AS changes`),
      Effect.map(rows => (rows[0]?.changes ?? 0) > 0),
      Effect.mapError(SqlFailure.of),
    ),
  remove: (name: string) =>
    sql`DELETE FROM mcp_oauth WHERE name = ${name}`.pipe(
      Effect.andThen(sql`DELETE FROM mcp_tool_lists WHERE name = ${name}`),
      Effect.andThen(sql`DELETE FROM mcp_server_kept WHERE name = ${name}`),
      Effect.andThen(sql`DELETE FROM mcp_servers WHERE name = ${name}`),
      Effect.flatMap(() => sql<{ readonly changes: number }>`SELECT changes() AS changes`),
      Effect.map(rows => (rows[0]?.changes ?? 0) > 0),
      Effect.mapError(SqlFailure.of),
    ),
})

const refreshKernel = Effect.flatMap(Effect.service(Kernel), kernel =>
  kernel.refresh().pipe(
    Effect.mapError(
      error =>
        new McpStorageFailure({
          message: `the plugins could not be reloaded (${error.errors.length} errors); check the plugins, then run mcp.servers.refresh`,
        }),
    ),
  ),
)

/**
 * The MCP plugin: the tool exposure convention (`tools.exposed`, `tools.list`), the MCP client (`mcp.servers.*`, one
 * `mcp.<server>.<tool>` operation per remote tool) and the event seam (`events.*`). Its `operations` and `version`
 * follow the servers' tool lists, so `Kernel.refresh` re-registers them; connections and events outlive generations.
 */
/** The operations the MCP judge asks who the owner is and which approval mode is set. */
const turnOperations: TurnOperations = {
  membersMe: 'members.me',
  threadsGet: 'threads.get',
  approvalsGetMode: 'approvals.getMode',
  turnPerson: 'agent.turn.person',
}

/** How a server stands, read where it was loaded last, and the step that connects one this command only listed. */
type Loaded = {
  readonly statusOf: (name: string) => ServerStatus | undefined
  readonly settled: (name?: string) => Effect.Effect<void, McpStorageFailure, Kernel>
}
/**
 * The MCP plugin that set up last on each database. A setting another plugin saves reloads the plugins with a new MCP
 * plugin (and `notre serve` may import this file afresh), so an add or a switch that began on the one before reads how
 * its server stands from this one.
 */
const loadedLast = processState({ key: '@notrecode/mcp/plugin#loadedLast', make: () => new WeakMap<SqlClient.SqlClient, Loaded>() })

export const mcpPlugin = (
  options: McpPluginOptions = {},
): Plugin<SqlClient.SqlClient | ChildProcessSpawner.ChildProcessSpawner | Secrets | FileSystem.FileSystem | Path.Path> => {
  const events: EventHub = makeEventHub({ retain: options.retainEvents ?? 256 })
  /** The store and secrets of the generation that set up last: a token refresh between calls reads them. */
  let signIn: { readonly store: ReturnType<typeof makeStore>; readonly secrets: Secrets['Service'] } | undefined
  /** Sign-ins waiting for their browser step, by state; they outlive a generation swap, not a restart. */
  const pending = new Map<string, Pending & { readonly expiresAt: number }>()
  /**
   * A signed-in server refused its access token: trade the refresh token for a new one. Only once a kernel is live (a
   * refresh or a call), never while the first generation builds; anything that fails leaves the login hint standing.
   */
  const reauthorize = (input: { readonly server: string; readonly handle: KernelHandleShape }) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: a generation swap may replace signIn while this refresh waits
      const current = signIn
      if (current === undefined) return false
      const client = yield* current.store.oauthClient(input.server)
      if (Option.isNone(client)) return false
      const kernel = yield* input.handle.current
      const refreshToken = yield* current.secrets.resolve(`secret:${ServerAliases.refresh(input.server)}`)
      const oauth = yield* Effect.promise(() => import('./oauth.ts'))
      const tokens = yield* oauth.McpOAuth.refresh(input.server, client.value, Redacted.value(refreshToken))
      yield* storeTokens(kernel, input.server, tokens).pipe(withInvocation(refresher()))

      return true
    }).pipe(Effect.catch(error => Effect.as(Effect.logWarning(`the token of MCP server ${input.server} could not be refreshed: ${error._tag}`), false)))
  /** Imported on the first generation that has a server configured, so an installation without MCP servers never loads the client. */
  let pool: ConnectionPool | undefined
  const poolFor = Effect.suspend(() =>
    pool === undefined
      ? Effect.map(
          Effect.promise(() => import('./client.ts')),
          client => (pool ??= client.makeConnectionPool({ events, connectTimeout: options.connectTimeout ?? '10 seconds', reauthorize })),
        )
      : Effect.succeed(pool),
  )
  let operations: ReadonlyArray<AnyOperation> = staticOperations
  let version = versionOf([])
  /** The statuses of the generation that set up last, for `mcp.servers.list`. */
  let leases: ReadonlyArray<Lease> = []
  /** The servers that generation found switched off (mcp.servers.disable): listed, never connected. */
  let switchedOffStatuses: ReadonlyArray<ServerStatus> = []

  return {
    id: 'mcp',
    get version() {
      return version
    },
    get operations() {
      return operations
    },
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'mcp', migrations })
      const store = makeStore(sql)
      signIn = { store, secrets: yield* Secrets }
      const standing = makeStandingApprovals(sql)
      const stored = yield* store.all
      const switchedOff = yield* store.disabled
      const runtime = yield* Effect.serviceOption(RuntimeConfig)
      const control = yield* Effect.serviceOption(PluginControl)
      let project: string | null = null
      if (options.projectMcpJson === true) {
        if (options.project !== undefined) project = options.project
        else if (Option.isSome(runtime)) project = runtime.value.project
        else if (Option.isSome(control)) project = control.value.project
      }
      let trusted = false
      if (options.projectMcpJson === true && project !== null) {
        const verdict = options.projectTrusted ?? (Option.isSome(control) ? control.value.projectTrusted : Effect.succeed(false))
        trusted = yield* verdict.pipe(Effect.orElseSucceed(() => false))
      }
      const projectLoad = options.projectMcpJson === true && project !== null ? yield* loadProjectServers({ project, trusted }) : { configs: [], statuses: [] }
      const storedNames = new Set(stored.map(config => config.name))
      const projectServers = projectLoad.configs.filter(server => !storedNames.has(server.config.name))
      const projectStatuses = projectLoad.statuses.filter(status => !storedNames.has(status.name))
      const projectNames = new Set(projectServers.map(server => server.config.name))
      const all = [...stored.filter(config => !switchedOff.has(config.name)).map(config => ({ config, source: 'configured' as const })), ...projectServers]
      const allConfigs = all.map(entry => entry.config)
      // A one-shot command rarely calls an MCP tool, and it would wait at its end for every server it started to exit.
      const short = (yield* HostLifetime).takesRuns === false
      const saved = allConfigs.length === 0 ? new Map<string, string>() : yield* store.savedTools(allConfigs)
      const leased =
        all.length === 0
          ? []
          : yield* Effect.flatMap(poolFor, connections =>
              Effect.forEach(all, entry => connections.lease({ config: entry.config, saved: saved.get(entry.config.name), deferred: short, source: entry.source }), {
                concurrency: 'unbounded',
              }),
            )
      yield* Effect.forEach(
        all.flatMap((entry, index) => {
          const listed = leased[index]?.listed
          return listed === undefined || listed === saved.get(entry.config.name) ? [] : [{ config: entry.config, listed }]
        }),
        each => store.saveTools(each.config, each.listed),
      )
      const bindings = leased.flatMap(lease => lease.bindings)
      operations = [...staticOperations, ...bindings.map(binding => binding.operation)]
      version = versionOf(bindings.map(binding => `${binding.operation.id}@${binding.operation.version ?? ''}`))
      leases = leased

      /** A server switched off: what it is, and nothing connected. */
      const offStatus = (config: ServerConfig): ServerStatus => ({
        name: config.name,
        source: 'configured',
        transport: config.transport._tag === 'Stdio' ? 'stdio' : 'http',
        target: McpServerAsks.displayTarget(config),
        state: 'disconnected',
        error: null,
        problem: null,
        operations: [],
        serverInfo: null,
        enabled: false,
      })
      switchedOffStatuses = stored.filter(config => switchedOff.has(config.name)).map(offStatus)
      /** Every server as the generation loaded last reports it (a refresh replaces both lists before it returns). */
      const everyStatus = () =>
        [...leases.map(lease => lease.status), ...switchedOffStatuses, ...projectStatuses].toSorted((left, right) => left.name.localeCompare(right.name))
      const statusOf = (name: string) => everyStatus().find(status => status.name === name)
      /** Connects the servers this command only listed so far; true when their tools are not the ones listed. */
      const connectDeferred = (name?: string) => (short ? Effect.flatMap(poolFor, connections => connections.connectDeferred(name)) : Effect.succeed(false))
      /** Every answer about a connection asks for it first, so a short command reports what a server would. */
      const settled = (name?: string) => Effect.flatMap(connectDeferred(name), changed => (changed ? refreshKernel : Effect.void))
      const statuses = Effect.map(settled(), everyStatus)
      loadedLast.set(sql, { statusOf, settled })
      /** How a server stands once the plugins reloaded: on the generation loaded last, which may hold a newer MCP plugin. */
      const loadedStatus = (name: string) =>
        Effect.suspend(() => {
          const last = loadedLast.get(sql) ?? { statusOf, settled }
          return Effect.map(last.settled(name), () => last.statusOf(name))
        })
      /** Switch a server off or on, then load the generation that follows from it, and answer how it stands there. */
      const selections = new WeakMap<typeof mcpServersEnable.input.Type, string>()
      const switched = (input: typeof mcpServersEnable.input.Type, disabled: boolean) =>
        Effect.gen(function* () {
          const { name } = input
          const selected = selections.get(input)
          selections.delete(input)
          if (!(yield* store.setDisabled(name, disabled, selected))) {
            if (!(yield* store.has(name)))
              return yield* new McpServerNotFound({
                name: McpServerAsks.displayName(name),
                message: `no MCP server named ${McpServerAsks.displayName(name)}; mcp.servers.list shows the configured ones`,
              })
            return yield* new McpServerConflict({ name, message: `${name} changed. Review it in MCP servers and switch it on again.` })
          }
          yield* refreshKernel
          const found = yield* loadedStatus(name)
          if (found === undefined) return yield* new McpStorageFailure({ message: `${name} was switched but not loaded; run mcp.servers.refresh` })

          return found
        })
      const readStored: ReadStored = name => Effect.map(store.all, rows => Option.fromUndefinedOr(rows.find(row => row.name === name)))
      const contributions: ReadonlyArray<Contribution> = [
        // `defaultExposures: false` offers only what plugins mark themselves: every row here carries `harnessDefault`, so
        // the gate below drops them. The rest of the catalog lives beside the plugins that own the operations (composition
        // wave 6c), and each of those marks its own rows the same way.
        contribute(toolsExposed).impl({
          name: 'defaults',
          run: () => Effect.succeed(defaultExposures.map(entry => ({ ...entry, harnessDefault: true }))),
        }),
        // The harness catalog's rows stop here, after every plugin appended its own: an installation that turned the
        // harness catalog off keeps exactly the entries its plugins published themselves. A finalizer ordered first is
        // applied last (`plan.ts` folds the reversed order), so this is the last word on the list.
        contribute(toolsExposed).finalize({
          name: 'defaults-gate',
          band: 'outermost',
          map: entries => Effect.succeed(options.defaultExposures === false ? entries.filter(entry => entry.harnessDefault !== true) : entries),
        }),
        contribute(toolsList).impl({ name: 'registry', run: listTools }),
        contribute(toolsIds).impl({ name: 'registry', run: ToolCatalog.ids }),
        contribute(toolsSearch).impl({ name: 'bm25', run: searchCatalog }),
        contribute(toolsDescribe).impl({ name: 'registry', run: input => ToolSurfaces.describe(input.operations) }),
        contribute(toolsCall).impl({ name: 'registry', run: ToolSurfaces.call }),
        contribute(toolsSurface).impl({ name: 'registry', run: input => ToolSurfaces.of(input, options.surfaces ?? {}) }),
        contribute(mcpServersList).impl({ name: 'pool', run: () => statuses }),
        contribute(mcpServersConfig).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const stored = yield* store.reports
              const selected = input.name === undefined ? stored : stored.filter(row => row.server.name === input.name)
              if (input.name !== undefined && selected.length === 0)
                return yield* new McpServerNotFound({
                  name: McpServerAsks.displayName(input.name),
                  message: `no MCP server named ${McpServerAsks.displayName(input.name)}; mcp.servers.list shows the configured ones`,
                })

              return selected.map(({ server, revision }) => ({ ...McpServerAsks.redactConfig(server), ...(input.includeRevision ? { revision } : {}) }))
            }),
        }),
        contribute(mcpServersAdd).impl({
          name: 'pool',
          run: input =>
            Effect.gen(function* () {
              if (!(yield* store.put(input.server, input.expectedRevision, input.replace === true, input.keep === true)))
                return yield* new McpServerConflict({
                  name: input.server.name,
                  message:
                    input.expectedRevision === undefined
                      ? `an MCP server named ${input.server.name} exists; pass replace: true to change it, or pick another name`
                      : 'The stored server changed. Preview the import and review the selection again.',
                })
              yield* refreshKernel
              const status = yield* loadedStatus(input.server.name)
              if (status === undefined)
                return yield* new McpStorageFailure({ message: `${input.server.name} was saved but not loaded; run mcp.servers.refresh` })

              return status
            }),
        }),
        contribute(mcpServersRemove).impl({
          name: 'pool',
          run: input =>
            Effect.gen(function* () {
              const removed = yield* store.remove(input.name)
              if (!removed)
                return yield* new McpServerNotFound({
                  name: McpServerAsks.displayName(input.name),
                  message: `no MCP server named ${McpServerAsks.displayName(input.name)}; mcp.servers.list shows the configured ones`,
                })
              yield* refreshKernel

              return { name: input.name, removed }
            }),
        }),
        contribute(mcpServersRestore).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const kept = yield* store.kept(input.name)
              if (kept === undefined || kept.current === undefined)
                return yield* new McpServerNotFound({
                  name: McpServerAsks.displayName(input.name),
                  message: `no earlier settings are kept for ${McpServerAsks.displayName(input.name)}; mcp.servers.config shows how it stands`,
                })
              if (kept.current.revision !== kept.written)
                return yield* new McpServerConflict({
                  name: input.name,
                  message: `${input.name} changed after the change that kept its earlier settings, so they are not put back over it.`,
                  hint: `Keep it as it is now, or remove it (notre mcp remove ${input.name}) and add it again the way you want it.`,
                })
              const changes = changedSettings(kept.current.server, kept.server)
              if (input.confirm !== true) return { name: input.name, restored: false, changes }
              if (!(yield* store.restore(input.name, kept.written)))
                return yield* new McpServerConflict({
                  name: input.name,
                  message: `${input.name} changed while its earlier settings were being put back.`,
                  hint: `Look at it in MCP servers, then run notre mcp restore ${input.name} again.`,
                })
              yield* refreshKernel
              yield* settled(input.name)

              return { name: input.name, restored: true, changes }
            }),
        }),
        // Putting settings back starts a program like saving them: the same question as mcp.servers.add, for the kept settings.
        contribute(mcpServersRestore).admit({
          name: 'server-asks',
          guard: input =>
            Effect.gen(function* () {
              const kept = yield* Effect.option(store.kept(input.name))
              if (Option.isNone(kept)) return Verdict.deny('Cannot read the server. Check MCP servers and try again.')
              const servers = kept.value === undefined ? [] : [kept.value.server]
              return yield* McpServerAsks.judgeServerAdds(readStored, mcpServersRestore.id, turnOperations)(servers)
            }),
        }),
        contribute(mcpServersDisable).impl({ name: 'store', run: input => switched(input, true) }),
        contribute(mcpServersEnable).impl({ name: 'store', run: input => switched(input, false) }),
        // An agent's add or enable starts a program here: its own question, one card (`@notrecode/runtime-contracts/mcp-server-asks`).
        contribute(mcpServersAdd).admit({
          name: 'server-asks',
          guard: input => McpServerAsks.judgeServerAdds(readStored, mcpServersAdd.id, turnOperations)([input.server]),
        }),
        contribute(mcpServersEnable).admit({
          name: 'server-asks',
          guard: input =>
            Effect.gen(function* () {
              const row = yield* Effect.option(store.selection(input.name))
              if (Option.isNone(row)) return Verdict.deny('Cannot read the server. Check MCP servers and try again.')
              const selected = row.value
              selections.delete(input)
              if (selected !== undefined) selections.set(input, selected)
              const read: ReadStored = () => (selected === undefined ? Effect.succeed(Option.none()) : Effect.map(decodeConfig(selected), Option.some))
              return yield* McpServerAsks.judgeServerEnable(read, mcpServersEnable.id, turnOperations)(input.name)
            }),
        }),
        contribute(mcpServersRefresh).impl({
          name: 'pool',
          run: input =>
            Effect.gen(function* () {
              if (input.name !== undefined && !(yield* store.has(input.name)) && !projectNames.has(input.name))
                return yield* new McpServerNotFound({
                  name: McpServerAsks.displayName(input.name),
                  message: `no MCP server named ${McpServerAsks.displayName(input.name)}; mcp.servers.list shows the configured ones`,
                })
              yield* Effect.flatMap(poolFor, connections => connections.invalidate(input.name))
              yield* refreshKernel
              return yield* statuses
            }),
        }),
        contribute(mcpServersSignIn).impl({
          name: 'oauth',
          run: input =>
            Effect.gen(function* () {
              const server = (yield* store.all).find(each => each.name === input.name)
              if (server === undefined)
                return yield* new McpServerNotFound({
                  name: McpServerAsks.displayName(input.name),
                  message: `no MCP server named ${McpServerAsks.displayName(input.name)}; mcp.servers.list shows the configured ones`,
                })
              if (server.transport._tag !== 'Http')
                return yield* new McpLoginFailed({
                  name: McpServerAsks.displayName(input.name),
                  message: `${input.name} runs a local command, which has no sign-in`,
                  hint: `Pass its credentials as environment values: \`notre mcp add ${input.name} --replace --env NAME=secret:ALIAS -- <command>\`.`,
                })
              const oauth = yield* Effect.promise(() => import('./oauth.ts'))
              const started = yield* oauth.McpOAuth.start({
                name: input.name,
                url: server.transport.url,
                redirectUri: input.redirectUri,
                clientId: input.clientId,
              })

              const now = WallClock.currentTimeMillis()
              for (const [state, waiting] of pending) if (waiting.expiresAt < now) pending.delete(state)
              pending.set(started.state, { ...started.pending, expiresAt: now + pendingMillis })
              return { name: input.name, authorizationUrl: started.authorizationUrl, state: started.state }
            }),
        }),
        contribute(mcpServersSignInComplete).impl({
          name: 'oauth',
          run: input =>
            Effect.gen(function* () {
              const waiting = pending.get(input.state)
              pending.delete(input.state)
              if (waiting === undefined || waiting.expiresAt < WallClock.currentTimeMillis())
                return yield* new McpLoginFailed({
                  name: waiting?.name ?? 'unknown',
                  message: 'no sign-in is waiting for this browser answer: it expired after ten minutes, or was already used',
                  hint: 'Run `notre mcp sign-in <name>` again and finish it in the browser.',
                })
              const name = waiting.name
              const server = (yield* store.all).find(each => each.name === name)
              if (server === undefined || server.transport._tag !== 'Http')
                return yield* new McpServerNotFound({ name, message: `the MCP server ${name} was removed while it signed in` })
              const oauth = yield* Effect.promise(() => import('./oauth.ts'))
              const tokens = yield* oauth.McpOAuth.exchange(waiting, input.code)
              yield* storeTokens(yield* Kernel, name, tokens)
              yield* store.putOauthClient(name, waiting)
              yield* store.put({
                ...server,
                transport: { ...server.transport, headers: { ...server.transport.headers, Authorization: `secret:${ServerAliases.token(name)}` } },
              })
              yield* Effect.flatMap(poolFor, connections => connections.invalidate(name))
              yield* refreshKernel
              const status = yield* loadedStatus(name)
              if (status === undefined) return yield* new McpStorageFailure({ message: `${name} signed in but was not loaded; run mcp.servers.refresh` })

              return status
            }),
        }),
        contribute(mcpServersSignOut).impl({
          name: 'oauth',
          run: input =>
            Effect.gen(function* () {
              const server = (yield* store.all).find(each => each.name === input.name)
              if (server === undefined)
                return yield* new McpServerNotFound({
                  name: McpServerAsks.displayName(input.name),
                  message: `no MCP server named ${McpServerAsks.displayName(input.name)}; mcp.servers.list shows the configured ones`,
                })
              const signedOut = yield* store.removeOauthClient(input.name)
              const reference = `secret:${ServerAliases.token(input.name)}`
              if (server.transport._tag === 'Http' && server.transport.headers?.['Authorization'] === reference) {
                const headers = Record.remove(server.transport.headers, 'Authorization')
                yield* store.put({ ...server, transport: { _tag: 'Http', url: server.transport.url, headers } })
              }
              const kernel = yield* Kernel
              // A token another backend already lost is signed out too: removing what is not stored changes nothing.
              yield* Effect.forEach([ServerAliases.token(input.name), ServerAliases.refresh(input.name)], alias =>
                Participants.asPartOf('mcp')(kernel.invoke(secretsRemove, { alias, confirm: true })).pipe(Effect.ignore),
              )
              yield* Effect.flatMap(poolFor, connections => connections.invalidate(input.name))
              yield* refreshKernel

              return { name: input.name, signedOut }
            }),
        }),
        contribute(mcpServersSignIn).admit(personOnly),
        contribute(mcpServersSignInComplete).admit(personOnly),
        contribute(mcpServersSignOut).admit(personOnly),
        contribute(mcpApprovalsGrant).impl({
          name: 'store',
          run: input =>
            validPattern.test(input.operations)
              ? Effect.flatMap(CurrentInvocation, invocation =>
                  Effect.map(
                    standing.grant({ client: `mcp:${input.client}`, operations: input.operations, by: invocation.participant.id }),
                    // The row is stored against the participant id; both surfaces name the client the way its grant is written.
                    row => ({ ...row, client: clientNameOf(row.client) }),
                  ),
                )
              : Effect.fail(new McpApprovalInvalid({ message: `${input.operations} is not an operation id or a prefix.* pattern` })),
        }),
        contribute(mcpApprovalsList).impl({
          name: 'store',
          run: input =>
            Effect.map(standing.list(input.client === undefined ? {} : { client: `mcp:${input.client}` }), rows =>
              rows.map(row => ({ ...row, client: clientNameOf(row.client) })),
            ),
        }),
        contribute(mcpApprovalsRevoke).impl({
          name: 'store',
          run: input => Effect.map(standing.revoke(input.id), revoked => ({ id: input.id, revoked })),
        }),
        contribute(eventsWatch).impl({ name: 'hub', run: input => Stream.unwrap(Effect.as(connectDeferred(), events.watch(input))) }),
        contribute(eventsRecent).impl({ name: 'hub', run: events.recent }),
        contribute(eventsPublish).impl({ name: 'hub', run: events.publish }),
        exposeTools({
          name: 'configured-server-reads',
          entries: leased
            .filter(lease => options.exposeReadToolsFrom?.includes(lease.status.name))
            .flatMap(lease => lease.bindings)
            .filter(binding => binding.operation.kind === 'query')
            .map(binding => ({ _tag: 'Tool' as const, operation: binding.operation.id })),
        }),
        ...bindings.map(binding => binding.contribution),
      ]
      const serversCommand = contributeUi({ plugin: 'mcp', entries: [mcpServersCommand, mcpServersPopover, mcpServersSettingsSection] })
      // DSH's `/mcp-servers` in the composer's menus hangs the servers' quick panel above the draft.
      return options.callerWrites === 'guards' ? [...contributions, serversCommand] : [...contributions, callerWritesAsk(standing), serversCommand]
    }),
  }
}
