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
  /** The transport kind the file declares (`stdio`, `http`, `sse`, `ws`, …), when it names one; never a value. */
  readonly declaredType?: string | undefined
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
}

export interface HarnessRead {
  readonly settings: HarnessSettings
  readonly invalid: ReadonlyArray<InvalidHarnessFile>
}

const emptySettings: HarnessSettings = { mcpServers: [], deny: [], allowAsk: [], mode: undefined, sandbox: undefined, model: undefined }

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
  const declaredType = asString(server.type)
  const declared = declaredType === undefined ? {} : { declaredType }
  const url = asString(server.url)
  if (url !== undefined) return { name, transport: { kind: 'http', url, headerKeys: keysOf(server.headers), bearerEnv: undefined }, ...declared }
  const command = asString(server.command)
  if (command === undefined) return undefined
  return {
    name,
    transport: { kind: 'stdio', command, args: asStrings(server.args), envKeys: keysOf(server.env), cwd: asString(server.cwd) },
    ...declared,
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
  return { settings: { mcpServers: [...servers.values()], deny, allowAsk, mode, sandbox: undefined, model }, invalid }
}

/** Codex: `config.toml` `model`, `approval_policy`, `sandbox_mode`, and `mcp_servers` (`command`/`args`/`env` or `url`/`http_headers`). */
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
    const servers = new Map<string, HarnessMcpServer>()
    for (const [name, raw] of Object.entries(asObject(config.mcp_servers) ?? {})) {
      const server = asObject(raw)
      if (server === undefined) continue
      const url = asString(server.url)
      if (url !== undefined) {
        servers.set(name, {
          name,
          transport: { kind: 'http', url, headerKeys: keysOf(server.http_headers), bearerEnv: asString(server.bearer_token_env_var) },
        })
        continue
      }
      const command = asString(server.command)
      if (command === undefined) continue
      servers.set(name, { name, transport: { kind: 'stdio', command, args: asStrings(server.args), envKeys: keysOf(server.env), cwd: asString(server.cwd) } })
    }
    settings = {
      mcpServers: [...servers.values()],
      deny: settings.deny,
      allowAsk: settings.allowAsk,
      mode: asString(config.approval_policy) ?? settings.mode,
      sandbox: asString(config.sandbox_mode) ?? settings.sandbox,
      model: asString(config.model) ?? settings.model,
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
  return { settings: { mcpServers: [...servers.values()], deny, allowAsk: [], mode: opencodeMode(permissions), sandbox: undefined, model }, invalid }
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
