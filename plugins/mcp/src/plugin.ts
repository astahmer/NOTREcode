import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { mcpServersCommand, mcpServersPopover, mcpServersSettingsSection } from './ui-metadata.ts'
import { contribute, type Contribution, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelHandleShape, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { type Plugin } from '@notrecode/kernel/plugin'
import { secretsRemove, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { ApprovalMode, ApprovalModes } from '@notrecode/runtime-contracts/approvals'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { migrate } from '@notrecode/storage'
import { type Duration, Effect, Option, Record, Redacted, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { recordApprovalIssuer } from './approval-issuer.ts'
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
  mcpServersLogin,
  mcpServersLoginComplete,
  mcpServersLogout,
  mcpServersRemove,
  mcpServersDisable,
  mcpServersEnable,
  McpServerConflict,
  McpServerNotFound,
  McpStorageFailure,
  ServerConfig,
  type ServerStatus,
  type ServerTransport,
} from './contracts/servers.ts'
import { toolsCall, toolsDescribe, toolsIds, toolsSurface, type SurfaceChannel, type ToolSurface } from './contracts/tools.ts'
import { type EventHub, makeEventHub } from './events.ts'
import { versionOf } from './version.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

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
}

/** The name the MCP client reports (`clientInfo.name`): its participant id without the `mcp:` prefix. */
const clientNameOf = (participantId: string) => participantId.replace(/^mcp:/u, '')

const ApprovalModeOutput = Schema.Struct({ mode: Schema.String })
const decodeMode = Schema.decodeUnknownEffect(ApprovalModeOutput)

/**
 * The approval mode for the caller's scope: `approvals.getMode` when an approvals plugin is loaded (thread, project,
 * then installation), else the effective `approvals.mode` through `config.resolve`, else `ask`.
 */
const effectiveMode = Effect.gen(function* () {
  const kernel = yield* Kernel
  const registered = yield* Effect.option(kernel.operation('approvals.getMode'))
  if (registered._tag === 'None') return Option.getOrElse(yield* resolveSetting({ key: 'approvals.mode', schema: ApprovalMode }), (): string => 'ask')
  const output = yield* kernel.invokeEncoded('approvals.getMode', {})

  return (yield* decodeMode(output)).mode
}).pipe(Effect.orElseSucceed(() => 'ask'))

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
    // `tools.call` runs another tool, whose own admission asks when that tool changes state.
    select: operation => operation.kind === 'mutation' && operation.id !== toolsCall.id,
    build: operation => {
      return {
        phase: 'admit' as const,
        name: `caller-writes:${operation.id}`,
        match: { participant: 'mcp' as const },
        guard: () =>
          Effect.gen(function* () {
            const mode = yield* effectiveMode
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
]

/** The secret aliases a signed-in server's tokens are stored under: `MCP_LINEAR_TOKEN` holds `Bearer …`. */
const tokenAlias = (name: string) => `MCP_${name.toUpperCase().replaceAll('-', '_')}_TOKEN`
const refreshAlias = (name: string) => `MCP_${name.toUpperCase().replaceAll('-', '_')}_REFRESH`

/** A token refresh runs between calls, for whoever's call needed it; the secret write is the installation's own. */
const refresher = () => ({ participant: { id: 'service:mcp-oauth', kind: 'service' as const }, scope: {}, correlationId: `mcp-oauth:${WallClock.randomId()}` })

/** Signing in opens a browser and stores credentials: a person's act, like granting a standing approval. */
const personOnly = {
  name: 'person-only',
  guard: () =>
    Effect.map(Effect.service(CurrentInvocation), invocation =>
      invocation.participant.kind === 'human' ? Verdict.allow : Verdict.deny('only a person signs in to an MCP server; ask the user to run notre mcp login'),
    ),
}

/** How long a started sign-in waits for its browser step. */
const pendingMillis = 10 * 60 * 1000

const storeTokens = (kernel: KernelShape, name: string, tokens: Tokens) =>
  Effect.gen(function* () {
    yield* kernel.invoke(secretsSet, { value: Redacted.make(`Bearer ${tokens.access_token}`), alias: tokenAlias(name), replace: true })
    if (tokens.refresh_token !== undefined)
      yield* kernel.invoke(secretsSet, { value: Redacted.make(tokens.refresh_token), alias: refreshAlias(name), replace: true })
  }).pipe(
    Effect.mapError(
      error =>
        new McpLoginFailed({
          name,
          message: `the tokens for ${name} could not be stored (${error._tag})`,
          hint: 'Check where secrets are stored with `notre secrets backends`, then run `notre mcp login` again.',
        }),
    ),
  )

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
  setDisabled: (name: string, disabled: boolean) =>
    sql`UPDATE mcp_servers SET disabled = ${disabled ? 1 : 0}, updated_at = ${WallClock.currentTimeMillis()} WHERE name = ${name}`.pipe(
      Effect.asVoid,
      Effect.mapError(SqlFailure.of),
    ),
  has: (name: string) =>
    sql<{ readonly name: string }>`SELECT name FROM mcp_servers WHERE name = ${name}`.pipe(
      Effect.map(rows => rows.length > 0),
      Effect.mapError(SqlFailure.of),
    ),
  put: (config: ServerConfig) =>
    Effect.flatMap(Effect.mapError(encodeConfig(config), SqlFailure.of), text =>
      sql`INSERT INTO mcp_servers (name, config, updated_at) VALUES (${config.name}, ${text}, ${WallClock.currentTimeMillis()})
          ON CONFLICT (name) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at`.pipe(Effect.asVoid, Effect.mapError(SqlFailure.of)),
    ),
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
      Effect.andThen(sql`DELETE FROM mcp_servers WHERE name = ${name}`),
      Effect.flatMap(() => sql<{ readonly changes: number }>`SELECT changes() AS changes`),
      Effect.map(rows => (rows[0]?.changes ?? 0) > 0),
      Effect.mapError(SqlFailure.of),
    ),
})

const credentialKey = /token|key|secret|password|passwd|auth|credential|cookie|session|dsn/i
const credentialValue = /^(?:sk-|ghp_|gho_|github_pat_|xox[abp]-|glpat-|AKIA)|^[A-Za-z0-9_+/=-]{32,}$/

/** A value is reported as a reference when its name or its shape says credential (`API_KEY`, `Bearer …`, `sk-…`, a long random string). */
const looksSecret = (key: string, value: string) => credentialKey.test(key) || credentialValue.test(value) || /^(?:bearer|basic|token)\s/i.test(value)

/** A credential-looking header or environment value becomes `secret:<KEY>`: a stored config is reported, never its credentials. */
const redactConfig = (server: ServerConfig) => {
  const redacted: Array<string> = []
  const redact = (values: Record.ReadonlyRecord<string, string> | undefined) =>
    values === undefined
      ? undefined
      : Record.map(values, (value, key) => {
          if (value.startsWith('secret:') || !looksSecret(key, value)) return value
          redacted.push(key)
          return `secret:${key.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`
        })
  /** The transport with its credentials replaced by references; one carrying none is kept as it is. */
  const redactTransport = (transport: ServerTransport): ServerTransport => {
    if (transport._tag === 'Stdio') {
      const env = redact(transport.env)
      return env === undefined ? transport : { ...transport, env }
    }
    const headers = redact(transport.headers)
    return headers === undefined ? transport : { ...transport, headers }
  }
  const safe: ServerConfig = { ...server, transport: redactTransport(server.transport) }
  return { server: safe, redacted }
}

const refreshKernel = Effect.flatMap(Effect.service(Kernel), kernel =>
  kernel.refresh().pipe(
    Effect.mapError(
      error =>
        new McpStorageFailure({
          message: `the plugins could not be reloaded: ${error.errors.map(each => each.message).join('; ')}; fix the reported plugin, then run mcp.servers.refresh`,
        }),
    ),
  ),
)

/**
 * The MCP plugin: the tool exposure convention (`tools.exposed`, `tools.list`), the MCP client (`mcp.servers.*`, one
 * `mcp.<server>.<tool>` operation per remote tool) and the event seam (`events.*`). Its `operations` and `version`
 * follow the servers' tool lists, so `Kernel.refresh` re-registers them; connections and events outlive generations.
 */
export const mcpPlugin = (options: McpPluginOptions = {}): Plugin<SqlClient.SqlClient | ChildProcessSpawner.ChildProcessSpawner | Secrets> => {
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
      const refreshToken = yield* current.secrets.resolve(`secret:${refreshAlias(input.server)}`)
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
      yield* recordApprovalIssuer
      const store = makeStore(sql)
      signIn = { store, secrets: yield* Secrets }
      const standing = makeStandingApprovals(sql)
      const stored = yield* store.all
      const switchedOff = yield* store.disabled
      const configs = stored.filter(config => !switchedOff.has(config.name))
      const saved = configs.length === 0 ? new Map<string, string>() : yield* store.savedTools(configs)
      const leased =
        configs.length === 0
          ? []
          : yield* Effect.flatMap(poolFor, connections =>
              Effect.forEach(configs, config => connections.lease({ config, saved: saved.get(config.name) }), { concurrency: 'unbounded' }),
            )
      yield* Effect.forEach(
        configs.flatMap((config, index) => {
          const listed = leased[index]?.listed
          return listed === undefined || listed === saved.get(config.name) ? [] : [{ config, listed }]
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
        transport: config.transport._tag === 'Stdio' ? 'stdio' : 'http',
        target: config.transport._tag === 'Stdio' ? [config.transport.command, ...(config.transport.args ?? [])].join(' ') : config.transport.url,
        state: 'disconnected',
        error: null,
        problem: null,
        operations: [],
        serverInfo: null,
        enabled: false,
      })
      switchedOffStatuses = stored.filter(config => switchedOff.has(config.name)).map(offStatus)
      /** Every server as the generation loaded last reports it (a refresh replaces both lists before it returns). */
      const everyStatus = () => [...leases.map(lease => lease.status), ...switchedOffStatuses].toSorted((left, right) => left.name.localeCompare(right.name))
      const statusOf = (name: string) => everyStatus().find(status => status.name === name)
      const statuses = Effect.sync(everyStatus)
      /** Switch a server off or on, then load the generation that follows from it, and answer how it stands there. */
      const switched = (name: string, disabled: boolean) =>
        Effect.gen(function* () {
          if (!(yield* store.has(name)))
            return yield* new McpServerNotFound({ name, message: `no MCP server named ${name}; mcp.servers.list shows the configured ones` })
          yield* store.setDisabled(name, disabled)
          yield* refreshKernel
          const found = statusOf(name)
          if (found === undefined) return yield* new McpStorageFailure({ message: `${name} was switched but not loaded; run mcp.servers.refresh` })

          return found
        })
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
              const stored = yield* store.all
              const selected = input.name === undefined ? stored : stored.filter(server => server.name === input.name)
              if (input.name !== undefined && selected.length === 0)
                return yield* new McpServerNotFound({
                  name: input.name,
                  message: `no MCP server named ${input.name}; mcp.servers.list shows the configured ones`,
                })

              return selected.map(redactConfig)
            }),
        }),
        contribute(mcpServersAdd).impl({
          name: 'pool',
          run: input =>
            Effect.gen(function* () {
              if (input.replace !== true && (yield* store.has(input.server.name)))
                return yield* new McpServerConflict({
                  name: input.server.name,
                  message: `an MCP server named ${input.server.name} exists; pass replace: true to change it, or pick another name`,
                })
              yield* store.put(input.server)
              yield* refreshKernel
              const status = statusOf(input.server.name)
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
                  name: input.name,
                  message: `no MCP server named ${input.name}; mcp.servers.list shows the configured ones`,
                })
              yield* refreshKernel

              return { name: input.name, removed }
            }),
        }),
        contribute(mcpServersDisable).impl({ name: 'store', run: input => switched(input.name, true) }),
        contribute(mcpServersEnable).impl({ name: 'store', run: input => switched(input.name, false) }),
        contribute(mcpServersRefresh).impl({
          name: 'pool',
          run: input =>
            Effect.gen(function* () {
              if (input.name !== undefined && !(yield* store.has(input.name)))
                return yield* new McpServerNotFound({
                  name: input.name,
                  message: `no MCP server named ${input.name}; mcp.servers.list shows the configured ones`,
                })
              yield* Effect.flatMap(poolFor, connections => connections.invalidate(input.name))
              yield* refreshKernel
              return yield* statuses
            }),
        }),
        contribute(mcpServersLogin).impl({
          name: 'oauth',
          run: input =>
            Effect.gen(function* () {
              const server = (yield* store.all).find(each => each.name === input.name)
              if (server === undefined)
                return yield* new McpServerNotFound({
                  name: input.name,
                  message: `no MCP server named ${input.name}; mcp.servers.list shows the configured ones`,
                })
              if (server.transport._tag !== 'Http')
                return yield* new McpLoginFailed({
                  name: input.name,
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
        contribute(mcpServersLoginComplete).impl({
          name: 'oauth',
          run: input =>
            Effect.gen(function* () {
              const waiting = pending.get(input.state)
              pending.delete(input.state)
              if (waiting === undefined || waiting.expiresAt < WallClock.currentTimeMillis())
                return yield* new McpLoginFailed({
                  name: waiting?.name ?? 'unknown',
                  message: 'no sign-in is waiting for this browser answer: it expired after ten minutes, or was already used',
                  hint: 'Run `notre mcp login <name>` again and finish it in the browser.',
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
                transport: { ...server.transport, headers: { ...server.transport.headers, Authorization: `secret:${tokenAlias(name)}` } },
              })
              yield* Effect.flatMap(poolFor, connections => connections.invalidate(name))
              yield* refreshKernel
              const status = statusOf(name)
              if (status === undefined) return yield* new McpStorageFailure({ message: `${name} signed in but was not loaded; run mcp.servers.refresh` })

              return status
            }),
        }),
        contribute(mcpServersLogout).impl({
          name: 'oauth',
          run: input =>
            Effect.gen(function* () {
              const server = (yield* store.all).find(each => each.name === input.name)
              if (server === undefined)
                return yield* new McpServerNotFound({
                  name: input.name,
                  message: `no MCP server named ${input.name}; mcp.servers.list shows the configured ones`,
                })
              const signedOut = yield* store.removeOauthClient(input.name)
              const reference = `secret:${tokenAlias(input.name)}`
              if (server.transport._tag === 'Http' && server.transport.headers?.['Authorization'] === reference) {
                const headers = Record.remove(server.transport.headers, 'Authorization')
                yield* store.put({ ...server, transport: { _tag: 'Http', url: server.transport.url, headers } })
              }
              const kernel = yield* Kernel
              // A token another backend already lost is signed out too: removing what is not stored changes nothing.
              yield* Effect.forEach([tokenAlias(input.name), refreshAlias(input.name)], alias =>
                kernel.invoke(secretsRemove, { alias, confirm: true }).pipe(Effect.ignore),
              )
              yield* Effect.flatMap(poolFor, connections => connections.invalidate(input.name))
              yield* refreshKernel

              return { name: input.name, signedOut }
            }),
        }),
        contribute(mcpServersLogin).admit(personOnly),
        contribute(mcpServersLoginComplete).admit(personOnly),
        contribute(mcpServersLogout).admit(personOnly),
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
        // A person alone widens what an MCP client may run unasked: an MCP caller or an agent asking for itself is denied
        // outright, which beats the approval it might otherwise elicit.
        contribute(mcpApprovalsGrant).admit({
          name: 'person-only',
          guard: () =>
            Effect.map(Effect.service(CurrentInvocation), invocation =>
              invocation.participant.kind === 'human'
                ? Verdict.allow
                : Verdict.deny('only a person may grant an MCP client standing approval; ask the user to run notre mcp approvals grant'),
            ),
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
        contribute(eventsWatch).impl({ name: 'hub', run: events.watch }),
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
