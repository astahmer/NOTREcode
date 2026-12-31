import { Option, Schema } from 'effect'
import { parse as parseToml, TomlError } from 'smol-toml'
import { stripJsonComments } from './jsonc.ts'
import type { HarnessSource } from './settings-contracts.ts'

/**
 * One file on disk as the plugin read it: where it came from, what it holds, and its text. Readers are pure (text in,
 * settings out), so every mapping is unit-testable without a file system.
 */
export type HarnessFileRole = 'claude' | 'claude-permissions' | 'codex' | 'opencode' | 'pi'

export interface HarnessSourceFile {
  readonly path: string
  readonly role: HarnessFileRole
  readonly text: string
}

/** A file that did not decode: its path and a message about the shape, never its content. */
interface InvalidHarnessFile {
  readonly path: string
  readonly reason: string
}

interface StdioHarnessServer {
  readonly kind: 'stdio'
  readonly command: string
  readonly args: ReadonlyArray<string>
  /** Environment variable names; the values stay in the other harness and are never kept. */
  readonly envKeys: ReadonlyArray<string>
  readonly cwd: string | undefined
}

interface HttpHarnessServer {
  readonly kind: 'http'
  readonly url: string
  /** Header names, never their values. */
  readonly headerKeys: ReadonlyArray<string>
  /** A codex `bearer_token_env_var`: the variable name, never its value. */
  readonly bearerEnv: string | undefined
}

export type HarnessTransport = StdioHarnessServer | HttpHarnessServer

export interface HarnessMcpServer {
  readonly name: string
  readonly transport: HarnessTransport
}

/** One key of another harness this reader did not map, with its dotted path and why. */
export interface HarnessSkippedKey {
  readonly key: string
  readonly reason: string
}

/** One Codex named profile: the settings it carries that NOTREcode has a profile equivalent for. */
export interface HarnessProfile {
  readonly name: string
  readonly model: string | undefined
  readonly modelProvider: string | undefined
  readonly reasoningEffort: string | undefined
  readonly mode: string | undefined
  readonly sandbox: string | undefined
}

/** Codex `sandbox_workspace_write`, the knobs NOTREcode's `tools.sandbox` can carry. */
export interface HarnessSandboxWorkspaceWrite {
  readonly networkAccess: boolean
  readonly writableRoots: ReadonlyArray<string>
}

export interface HarnessSettings {
  readonly mcpServers: ReadonlyArray<HarnessMcpServer>
  /** Deny rules in the harness's own spelling (`Bash(git push:*)`, `edit`, `bash: git push`, …). */
  readonly deny: ReadonlyArray<string>
  /** Claude's `permissions.allow` and `permissions.ask`: notrecode has no allowlist, so they are reported unsupported. */
  readonly allowAsk: ReadonlyArray<string>
  /** The harness's approval setting, before mapping (`defaultMode`, `approval_policy`, `permission.edit`). */
  readonly mode: string | undefined
  /** codex `sandbox_mode`, which decides the mapped mode together with `approval_policy`. */
  readonly sandbox: string | undefined
  /** A model id as the harness writes it. */
  readonly model: string | undefined
  /** Codex `model_provider`: only `openai` (or absent) names a provider NOTREcode has. */
  readonly modelProvider: string | undefined
  /** Names in Codex `[model_providers]`, a custom provider table NOTREcode does not import. */
  readonly modelProviderNames: ReadonlyArray<string>
  /** Codex `model_reasoning_effort`, before mapping to a NOTREcode effort name. */
  readonly reasoningEffort: string | undefined
  /** Codex `[profiles.*]`, the settings NOTREcode can carry in a user profile. */
  readonly profiles: ReadonlyArray<HarnessProfile>
  /** Codex `profile`: the profile it selects by default. */
  readonly activeProfile: string | undefined
  /** Codex `sandbox_workspace_write`, read when `sandbox_mode = "workspace-write"`. */
  readonly sandboxWorkspaceWrite: HarnessSandboxWorkspaceWrite | undefined
  /** Codex `project_doc_max_bytes`: the project AGENTS.md read limit. */
  readonly projectDocMaxBytes: number | undefined
  /** Every key (dotted path) the reader could not map, with why. Never a value. */
  readonly skipped: ReadonlyArray<HarnessSkippedKey>
}

export interface HarnessRead {
  readonly settings: HarnessSettings
  readonly invalid: ReadonlyArray<InvalidHarnessFile>
}

const emptySettings: HarnessSettings = {
  mcpServers: [],
  deny: [],
  allowAsk: [],
  mode: undefined,
  sandbox: undefined,
  model: undefined,
  modelProvider: undefined,
  modelProviderNames: [],
  reasoningEffort: undefined,
  profiles: [],
  activeProfile: undefined,
  sandboxWorkspaceWrite: undefined,
  projectDocMaxBytes: undefined,
  skipped: [],
}

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const decodeJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json))
const asObject = (value: Schema.Json | undefined): Readonly<Record<string, Schema.Json>> | undefined =>
  value === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(JsonObject)(value))

const asArray = (value: Schema.Json | undefined): ReadonlyArray<Schema.Json> | undefined =>
  value === undefined ? undefined : Option.getOrUndefined(decodeJsonArray(value))

const asString = (value: Schema.Json | undefined): string | undefined => (typeof value === 'string' ? value : undefined)

const asStrings = (value: Schema.Json | undefined): ReadonlyArray<string> => (asArray(value) ?? []).flatMap(entry => (typeof entry === 'string' ? [entry] : []))

const keysOf = (value: Schema.Json | undefined): ReadonlyArray<string> => Object.keys(asObject(value) ?? {}).sort()

const readJson = (text: string): { readonly value: Schema.Json } | { readonly invalid: string } => {
  const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(text))
  if (decoded === undefined) return { invalid: 'not valid JSON' }
  if (asObject(decoded) === undefined) return { invalid: 'the file does not hold a JSON object' }
  return { value: decoded }
}

const readJsonc = (text: string) => readJson(stripJsonComments(text))

const readToml = (text: string): { readonly value: Schema.Json } | { readonly invalid: string } => {
  let table: unknown
  try {
    table = parseToml(text)
  } catch (error) {
    return { invalid: error instanceof TomlError ? `not valid TOML (line ${error.line})` : 'not valid TOML' }
  }
  const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Json)(table))
  return decoded === undefined ? { invalid: 'the file does not hold a TOML table' } : { value: decoded }
}

/** Claude Code's `mcpServers` entry: a stdio `command`, or an `sse`/`http` `url`. */
const claudeServer = (name: string, raw: Schema.Json): HarnessMcpServer | undefined => {
  const server = asObject(raw)
  if (server === undefined) return undefined
  const url = asString(server.url)
  if (url !== undefined) return { name, transport: { kind: 'http', url, headerKeys: keysOf(server.headers), bearerEnv: undefined } }
  const command = asString(server.command)
  if (command === undefined) return undefined
  return {
    name,
    transport: { kind: 'stdio', command, args: asStrings(server.args), envKeys: keysOf(server.env), cwd: asString(server.cwd) },
  }
}

const mergeServers = (into: Map<string, HarnessMcpServer>, raw: Schema.Json | undefined) => {
  for (const [name, entry] of Object.entries(asObject(raw) ?? {})) {
    const server = claudeServer(name, entry)
    if (server !== undefined) into.set(name, server)
  }
  return into
}

/**
 * Claude Code: `~/.claude.json` (`mcpServers`, plus the `projects[<project>].mcpServers` of the project at hand) and
 * `<project>/.mcp.json` hold servers; `settings.json` holds `permissions{allow,deny,ask,defaultMode}` and `model`.
 * Later files win per server name.
 */
const readClaude = (input: { readonly project: string | undefined; readonly files: ReadonlyArray<HarnessSourceFile> }): HarnessRead => {
  const servers = new Map<string, HarnessMcpServer>()
  const deny: Array<string> = []
  const allowAsk: Array<string> = []
  const invalid: Array<InvalidHarnessFile> = []
  let mode: string | undefined
  let model: string | undefined
  for (const file of input.files) {
    if (file.role !== 'claude' && file.role !== 'claude-permissions') continue
    const read = readJson(file.text)
    if ('invalid' in read) {
      invalid.push({ path: file.path, reason: read.invalid })
      continue
    }
    const document = asObject(read.value) ?? {}
    if (file.role === 'claude') {
      mergeServers(servers, document.mcpServers)
      const project = input.project === undefined ? undefined : asObject(document.projects)?.[input.project]
      mergeServers(servers, asObject(project)?.mcpServers)
      continue
    }
    const permissions = asObject(document.permissions)
    deny.push(...asStrings(permissions?.deny))
    allowAsk.push(...asStrings(permissions?.allow), ...asStrings(permissions?.ask))
    mode = asString(permissions?.defaultMode) ?? mode
    model = asString(document.model) ?? model
  }
  return { settings: { ...emptySettings, mcpServers: [...servers.values()], deny, allowAsk, mode, model }, invalid }
}

/** Why a Codex top-level key this importer knows nothing for is skipped. */
const codexKeyReasons = new Map([
  [
    'model_providers',
    'NOTREcode providers are accounts in `models.accounts` (an official CLI login or an API key), not a user-defined provider table; add the provider with `notre accounts add`.',
  ],
  ['permissions', 'NOTREcode has no named permission profiles yet; use `approvals.mode` and `tools.sandbox`.'],
  ['default_permissions', 'NOTREcode has no named permission profiles yet; use `approvals.mode` and `tools.sandbox`.'],
  ['approvals_reviewer', 'NOTREcode has no approval reviewer routing; set `approvals.mode` or `approvals.autoReview.enabled`.'],
  ['auto_review', 'NOTREcode has no guardian auto-review table; set `approvals.mode auto-review` and `approvals.autoReview.enabled`.'],
  ['instructions', 'NOTREcode has no single system-instructions setting; put instructions in AGENTS.md or an agent preset.'],
  ['developer_instructions', 'NOTREcode has no global developer-instructions setting; put them in an agent preset’s instructions or AGENTS.md.'],
  [
    'project_doc_fallback_filenames',
    'NOTREcode reads AGENTS.md, CLAUDE.md and CLAUDE.local.md by default; extra file names are the instructions plugin option `fileNames`, not a NOTREcode setting.',
  ],
  [
    'project_root_markers',
    'NOTREcode uses `.jj` and `.git` as workspace markers; that is the instructions plugin option `workspaceMarkers`, not a NOTREcode setting.',
  ],
  ['include_apps_instructions', 'NOTREcode has no apps instructions to include.'],
  ['include_collaboration_mode_instructions', 'NOTREcode has no collaboration-mode instructions switch.'],
  [
    'include_environment_context',
    'NOTREcode has an optional environment block (`instructions.environment`), but it carries the model, provider, effort and workspace, not Codex’s environment context.',
  ],
  ['include_environment_context_time', 'NOTREcode’s environment block carries no time and has no time switch.'],
  ['include_permissions_instructions', 'NOTREcode has no permissions instructions block to toggle.'],
  ['personality', 'Codex personality is deprecated and NOTREcode has no personality setting.'],
  ['notify', 'NOTREcode notifications use the inbox and notification plugins; Codex’s external notify command has no setting.'],
  ['analytics', 'NOTREcode sends no analytics, so there is nothing to import.'],
  ['web_search', 'NOTREcode exposes web tools through plugins, not a `web_search` setting.'],
  ['tools', 'NOTREcode tool availability is decided by plugins and agent tool lists, not a Codex `tools` table.'],
  ['features', 'NOTREcode has no Codex feature-toggle table; each capability is a plugin switch (`notre plugins enable`).'],
])

const genericCodexKeyReason = (key: string) =>
  `Codex key \`${key}\` is not imported: no automatic NOTREcode setting mapping is defined for it. Run \`notre config schema\` to see the NOTREcode settings.`

const codexKeyReason = (key: string) => codexKeyReasons.get(key) ?? genericCodexKeyReason(key)

const unsupportedServerFields = new Set(['args', 'bearer_token_env_var', 'command', 'cwd', 'env', 'http_headers', 'url'])

const codexProfile = (name: string, raw: Schema.Json, skipped: Array<HarnessSkippedKey>): HarnessProfile | undefined => {
  const table = asObject(raw)
  if (table === undefined) {
    skipped.push({ key: `profiles.${name}`, reason: `NOTREcode cannot import \`profiles.${name}\`: a Codex profile must be a TOML table.` })
    return undefined
  }
  let model: string | undefined
  let modelProvider: string | undefined
  let reasoningEffort: string | undefined
  let mode: string | undefined
  let sandbox: string | undefined
  for (const [key, value] of Object.entries(table)) {
    const path = `profiles.${name}.${key}`
    switch (key) {
      case 'model':
        if (typeof value === 'string') model = value
        else skipped.push({ key: path, reason: 'NOTREcode expects Codex profile model to be a string.' })
        break
      case 'model_provider':
        if (typeof value === 'string') modelProvider = value
        else skipped.push({ key: path, reason: 'NOTREcode expects Codex profile model_provider to be a string.' })
        break
      case 'model_reasoning_effort':
        if (typeof value === 'string') reasoningEffort = value
        else skipped.push({ key: path, reason: 'NOTREcode expects Codex profile model_reasoning_effort to be a string.' })
        break
      case 'approval_policy':
        if (typeof value === 'string') mode = value
        else
          skipped.push({
            key: path,
            reason: 'NOTREcode has no equivalent of a granular Codex approval_policy table; it maps only on-request, untrusted, on-failure and never.',
          })
        break
      case 'sandbox_mode':
        if (typeof value === 'string') sandbox = value
        else skipped.push({ key: path, reason: 'NOTREcode expects Codex profile sandbox_mode to be a string.' })
        break
      default:
        skipped.push({
          key: path,
          reason: `Codex profile key \`${key}\` is not imported: a NOTREcode profile carries plugin switches, plugin config and approval mode, with no mapping for it.`,
        })
    }
  }
  return { name, model, modelProvider, reasoningEffort, mode, sandbox }
}

/** Codex: `$CODEX_HOME/config.toml` (`model`, `model_provider`, `profiles`, `mcp_servers`, `approval_policy`, `sandbox_mode`, `project_doc_*`). */
const readCodex = (input: { readonly files: ReadonlyArray<HarnessSourceFile> }): HarnessRead => {
  const invalid: Array<InvalidHarnessFile> = []
  let settings = emptySettings
  for (const file of input.files) {
    if (file.role !== 'codex') continue
    const read = readToml(file.text)
    if ('invalid' in read) {
      invalid.push({ path: file.path, reason: read.invalid })
      continue
    }
    const config = asObject(read.value) ?? {}
    const skipped: Array<HarnessSkippedKey> = [...settings.skipped]
    const servers = new Map<string, HarnessMcpServer>()
    let model = settings.model
    let modelProvider = settings.modelProvider
    let modelProviderNames = settings.modelProviderNames
    let reasoningEffort = settings.reasoningEffort
    let mode = settings.mode
    let sandbox = settings.sandbox
    let sandboxWorkspaceWrite = settings.sandboxWorkspaceWrite
    let projectDocMaxBytes = settings.projectDocMaxBytes
    let profiles = settings.profiles
    let activeProfile = settings.activeProfile
    let workspaceWriteTable: HarnessSandboxWorkspaceWrite | undefined
    let hasWorkspaceWriteTable = false

    for (const [key, value] of Object.entries(config)) {
      switch (key) {
        case 'model':
          if (typeof value === 'string') model = value
          else skipped.push({ key, reason: 'NOTREcode expects Codex `model` to be a string; nothing was imported from it.' })
          break
        case 'model_provider':
          if (typeof value === 'string') modelProvider = value
          else skipped.push({ key, reason: 'NOTREcode expects Codex `model_provider` to be a string; nothing was imported from it.' })
          break
        case 'model_reasoning_effort':
          if (typeof value === 'string') reasoningEffort = value
          else skipped.push({ key, reason: 'NOTREcode expects Codex `model_reasoning_effort` to be a string; nothing was imported from it.' })
          break
        case 'approval_policy':
          if (typeof value === 'string') mode = value
          else
            skipped.push({
              key,
              reason: 'NOTREcode has no equivalent of a granular Codex `approval_policy` table; it maps only on-request, untrusted, on-failure and never.',
            })
          break
        case 'sandbox_mode':
          if (typeof value === 'string') sandbox = value
          else skipped.push({ key, reason: 'NOTREcode expects Codex `sandbox_mode` to be a string; nothing was imported from it.' })
          break
        case 'project_doc_max_bytes':
          if (typeof value === 'number' && Number.isInteger(value) && value >= 0) projectDocMaxBytes = value
          else skipped.push({ key, reason: 'NOTREcode expects Codex `project_doc_max_bytes` to be a non-negative integer.' })
          break
        case 'profile':
          if (typeof value === 'string') activeProfile = value
          else skipped.push({ key, reason: 'NOTREcode expects Codex `profile` to be a string; nothing was imported from it.' })
          break
        case 'profiles': {
          const table = asObject(value)
          if (table === undefined) {
            skipped.push({ key, reason: 'NOTREcode expects Codex `profiles` to be a table of named profiles.' })
            break
          }
          const parsed: Array<HarnessProfile> = []
          for (const [name, raw] of Object.entries(table)) {
            const profile = codexProfile(name, raw, skipped)
            if (profile !== undefined) parsed.push(profile)
          }
          profiles = parsed
          break
        }
        case 'model_providers': {
          const table = asObject(value)
          if (table === undefined) {
            skipped.push({ key, reason: 'NOTREcode expects Codex `model_providers` to be a table.' })
            break
          }
          modelProviderNames = Object.keys(table).sort()
          skipped.push({ key, reason: codexKeyReason(key) })
          break
        }
        case 'sandbox_workspace_write': {
          const table = asObject(value)
          if (table === undefined) {
            skipped.push({ key, reason: 'NOTREcode expects Codex `sandbox_workspace_write` to be a table.' })
            break
          }
          hasWorkspaceWriteTable = true
          let networkAccess = false
          let writableRoots: Array<string> = []
          for (const [field, raw] of Object.entries(table)) {
            if (field === 'network_access') {
              if (typeof raw === 'boolean') networkAccess = raw
              else skipped.push({ key: `${key}.${field}`, reason: 'NOTREcode expects Codex `network_access` to be a boolean.' })
            } else if (field === 'writable_roots') {
              if (Array.isArray(raw)) writableRoots = raw.flatMap(entry => (typeof entry === 'string' ? [entry] : []))
              else skipped.push({ key: `${key}.${field}`, reason: 'NOTREcode expects Codex `writable_roots` to be an array of strings.' })
            } else {
              skipped.push({
                key: `${key}.${field}`,
                reason: `Codex \`sandbox_workspace_write.${field}\` is not imported: NOTREcode’s tools.sandbox always gives the command a private /tmp and has no switch for it.`,
              })
            }
          }
          workspaceWriteTable = { networkAccess, writableRoots }
          break
        }
        case 'mcp_servers': {
          const table = asObject(value)
          if (table === undefined) {
            skipped.push({ key, reason: 'NOTREcode expects Codex `mcp_servers` to be a table.' })
            break
          }
          for (const [name, raw] of Object.entries(table)) {
            const server = asObject(raw)
            if (server === undefined) {
              skipped.push({ key: `mcp_servers.${name}`, reason: 'NOTREcode expects a Codex MCP server entry to be a table.' })
              continue
            }
            for (const field of Object.keys(server)) {
              if (unsupportedServerFields.has(field)) continue
              skipped.push({
                key: `mcp_servers.${name}.${field}`,
                reason:
                  field === 'enabled'
                    ? `Codex \`mcp_servers.${name}.enabled\` is not imported: NOTREcode adds the server enabled; disable it after with \`notre mcp servers disable ${name}\`.`
                    : `Codex MCP server field \`${field}\` has no NOTREcode equivalent in mcp.servers.add; nothing was imported from it.`,
              })
            }
            const url = asString(server.url)
            if (url !== undefined) {
              servers.set(name, {
                name,
                transport: { kind: 'http', url, headerKeys: keysOf(server.http_headers), bearerEnv: asString(server.bearer_token_env_var) },
              })
              continue
            }
            if (server.url !== undefined) {
              skipped.push({ key: `mcp_servers.${name}.url`, reason: 'NOTREcode expects a Codex MCP server url to be a string.' })
              continue
            }
            const command = asString(server.command)
            if (command === undefined) {
              skipped.push({
                key: `mcp_servers.${name}`,
                reason: 'NOTREcode cannot import this Codex MCP server: it names neither a command nor a url.',
              })
              continue
            }
            servers.set(name, {
              name,
              transport: { kind: 'stdio', command, args: asStrings(server.args), envKeys: keysOf(server.env), cwd: asString(server.cwd) },
            })
          }
          break
        }
        default:
          skipped.push({ key, reason: codexKeyReason(key) })
      }
    }

    if (hasWorkspaceWriteTable) {
      if (sandbox === 'workspace-write' && workspaceWriteTable !== undefined) sandboxWorkspaceWrite = workspaceWriteTable
      else {
        sandboxWorkspaceWrite = undefined
        skipped.push({
          key: 'sandbox_workspace_write',
          reason: 'Codex `sandbox_workspace_write` only applies to `sandbox_mode = "workspace-write"`; NOTREcode’s tools.sandbox maps it only there.',
        })
      }
    }
    settings = {
      ...emptySettings,
      mcpServers: [...servers.values()],
      deny: settings.deny,
      allowAsk: settings.allowAsk,
      mode,
      sandbox,
      model,
      modelProvider,
      modelProviderNames,
      reasoningEffort,
      profiles,
      activeProfile,
      sandboxWorkspaceWrite,
      projectDocMaxBytes,
      skipped,
    }
  }
  return { settings, invalid }
}

/** opencode's mode comes from its permission matrix; the reader keeps the two flags the plan maps, nothing else. */
const opencodeMode = (permissions: Readonly<Record<string, Schema.Json>> | undefined): string => {
  const allows = (value: Schema.Json | undefined) => value === 'allow'
  const edit = allows(permissions?.edit)
  const bash = allows(permissions?.bash)
  if (edit && bash) return 'allow-edit-and-bash'
  if (edit) return 'allow-edit'
  return 'ask'
}

/**
 * opencode: `mcp.<name>` is `{type:'local', command:[…], environment}` or `{type:'remote', url, headers}`;
 * `permission.{edit,bash,webfetch}` is `allow|ask|deny` (bash may map a command pattern to one); `model` is
 * `provider/model`. The file is JSONC. Later files win per server name.
 */
const readOpencode = (input: { readonly files: ReadonlyArray<HarnessSourceFile> }): HarnessRead => {
  const servers = new Map<string, HarnessMcpServer>()
  const deny: Array<string> = []
  const invalid: Array<InvalidHarnessFile> = []
  let permissions: Readonly<Record<string, Schema.Json>> | undefined
  let model: string | undefined
  for (const file of input.files) {
    if (file.role !== 'opencode') continue
    const read = readJsonc(file.text)
    if ('invalid' in read) {
      invalid.push({ path: file.path, reason: read.invalid })
      continue
    }
    const config = asObject(read.value) ?? {}
    for (const [name, raw] of Object.entries(asObject(config.mcp) ?? {})) {
      const server = asObject(raw)
      if (server === undefined) continue
      const url = asString(server.url)
      if (url !== undefined) {
        servers.set(name, { name, transport: { kind: 'http', url, headerKeys: keysOf(server.headers), bearerEnv: undefined } })
        continue
      }
      const [command, ...args] = asStrings(server.command)
      if (command === undefined) continue
      servers.set(name, { name, transport: { kind: 'stdio', command, args, envKeys: keysOf(server.environment), cwd: undefined } })
    }
    permissions = { ...permissions, ...asObject(config.permission) }
    model = asString(config.model) ?? model
  }
  for (const [permission, value] of Object.entries(permissions ?? {})) {
    if (typeof value === 'string') {
      if (value === 'deny') deny.push(permission)
      continue
    }
    for (const [pattern, action] of Object.entries(asObject(value) ?? {})) if (action === 'deny') deny.push(`${permission}: ${pattern}`)
  }
  return { settings: { ...emptySettings, mcpServers: [...servers.values()], deny, allowAsk: [], mode: opencodeMode(permissions), model }, invalid }
}

/** pi: `agent/settings.json` `defaultProvider` and `defaultModel`; pi has no MCP servers or permission rules. */
const readPi = (input: { readonly files: ReadonlyArray<HarnessSourceFile> }): HarnessRead => {
  const invalid: Array<InvalidHarnessFile> = []
  let model: string | undefined
  for (const file of input.files) {
    if (file.role !== 'pi') continue
    const read = readJson(file.text)
    if ('invalid' in read) {
      invalid.push({ path: file.path, reason: read.invalid })
      continue
    }
    const document = asObject(read.value) ?? {}
    const provider = asString(document.defaultProvider)
    const chosen = asString(document.defaultModel)
    model = chosen === undefined ? model : provider === undefined ? chosen : `${provider}/${chosen}`
  }
  return { settings: { ...emptySettings, model }, invalid }
}

/** Every harness reader, one namespace: the plugin picks by source, tests call one directly. */
export class HarnessSettingsReaders {
  static readonly claude = readClaude
  static readonly codex = readCodex
  static readonly opencode = readOpencode
  static readonly pi = readPi
  /** Which reader answers for a source; a source only ever receives its own roles. */
  static readonly read = (input: {
    readonly source: HarnessSource
    readonly project: string | undefined
    readonly files: ReadonlyArray<HarnessSourceFile>
  }): HarnessRead => {
    if (input.source === 'claude') return readClaude({ project: input.project, files: input.files })
    if (input.source === 'codex') return readCodex({ files: input.files })
    if (input.source === 'opencode') return readOpencode({ files: input.files })
    return readPi({ files: input.files })
  }
}
