import { Option, Schema } from 'effect'
import type { McpServerLike } from '@notrecode/runtime-contracts/mcp-server-asks'
import type { HarnessSource, ImportItem, ImportStatus } from './settings-contracts.ts'
import type { HarnessMcpServer, HarnessSettings, HarnessTransport } from './settings-readers.ts'

/**
 * The plan of an import, computed without side effects: each harness setting mapped to the NOTREcode operation that
 * would carry it, with the input that operation takes and why it is (not) applied. Pure, so every mapping row is
 * unit-tested on invented values; the plugin only reads the current state and runs the items.
 */

/** An existing deny rule of this installation, enough to tell whether an import would change it. */
export interface CurrentRule {
  readonly tool: string
  readonly match: string
}

export interface CurrentSettings {
  /** Stored MCP configurations by name; null when the mcp plugin is not loaded. */
  readonly servers: ReadonlyMap<string, McpServerLike & { readonly revision: string }> | null
  /** Saved deny rules by name; null when the policies plugin is not loaded. */
  readonly rules: ReadonlyMap<string, CurrentRule> | null
  /** The effective `approvals.mode`; null when the config plugin is not loaded. */
  readonly mode: string | null
  /** The model of the effective `agent-loop.modelRoute` (Use for new threads); null when unset or the config plugin is not loaded. */
  readonly model: string | null
  /** Every model id `models.list` offers; null when the models plugin is not loaded. */
  readonly models: ReadonlySet<string> | null
}

export interface PlanInput {
  readonly source: HarnessSource
  readonly settings: HarnessSettings
  readonly current: CurrentSettings
}

const modes = ['ask', 'auto-edit', 'auto-review', 'full-access'] as const
type ApprovalMode = (typeof modes)[number]

/** Looser modes rank higher; `full-auto` is `full-access` with a different name. */
const rankOf = (mode: string): number => {
  if (mode === 'full-access' || mode === 'full-auto') return 3
  if (mode === 'auto-review') return 2
  if (mode === 'auto-edit') return 1
  return 0
}

const serverNames = /^[a-z0-9][a-z0-9_-]{0,31}$/u

/** An MCP server name: lower-case, `[^a-z0-9_-]` becomes `-`, at most 32 characters (`ServerName`). */
const serverName = (raw: string): string | undefined => {
  const name = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]/gu, '-')
    .replace(/^-+/u, '')
    .slice(0, 32)
  return serverNames.test(name) ? name : undefined
}

/** The secret alias an environment variable or header becomes: `<NAME>_<KEY>`, upper-case, `[^A-Z0-9_]` becomes `_`. */
const secretAlias = (name: string, key: string): string => `${name}_${key}`.toUpperCase().replaceAll(/[^A-Z0-9_]/gu, '_')

const escapeRegex = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/** A Claude path glob as a regex: `**` → `.*`, `*` → `[^/"]*`, everything else escaped. */
const globRegex = (glob: string): string => {
  let out = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index] ?? ''
    if (char === '*') {
      if (glob[index + 1] === '*') {
        out += '.*'
        index += 1
      } else out += '[^/"]*'
      continue
    }
    out += escapeRegex(char)
  }
  return out
}

/** A rule maps to one notrecode operation and the input pattern that denies it. */
interface MappedRule {
  readonly tool: string
  readonly match: string
}

const bashRule = (content: string): MappedRule => {
  // `Bash(git push:*)` denies every command starting with the prefix; `Bash(git push)` only that exact command.
  if (content.endsWith(':*')) return { tool: 'shell.run', match: `"command":"${escapeRegex(content.slice(0, -2))}` }
  return { tool: 'shell.run', match: `"command":"${escapeRegex(content)}"` }
}

const pathRule = (tool: string, glob: string): MappedRule => ({ tool, match: `"path":"[^"]*${globRegex(glob)}` })

/** One Claude deny entry as notrecode rules; an entry with no equivalent is `undefined` (reported unsupported). */
const claudeDeny = (text: string): ReadonlyArray<MappedRule> | undefined => {
  const call = /^([A-Za-z]+)\((.*)\)$/u.exec(text)
  if (call !== null) {
    const [, kind = '', content = ''] = call
    if (kind === 'Bash') return [bashRule(content)]
    if (kind === 'Read') return [pathRule('fs.read', content)]
    if (kind === 'Edit' || kind === 'Write') return [pathRule('fs.write', content), pathRule('fs.edit', content)]
    if (kind === 'WebFetch') return [{ tool: 'web.fetch', match: escapeRegex(content.replace(/^domain:/u, '')) }]
    return undefined
  }
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(text)
  if (mcp !== null) return [{ tool: `mcp.${mcp[1] ?? ''}.${mcp[2] ?? ''}`, match: '' }]
  return undefined
}

/** One opencode deny entry (`edit`, `bash`, `bash: <pattern>`, `webfetch`) as notrecode rules. */
const opencodeDeny = (text: string): ReadonlyArray<MappedRule> | undefined => {
  if (text === 'edit')
    return [
      { tool: 'fs.write', match: '' },
      { tool: 'fs.edit', match: '' },
    ]
  if (text === 'bash') return [{ tool: 'shell.run', match: '' }]
  if (text === 'webfetch') return [{ tool: 'web.fetch', match: '' }]
  if (text.startsWith('bash: ')) return [{ tool: 'shell.run', match: `"command":"${escapeRegex(text.slice('bash: '.length))}` }]
  return undefined
}

/** `unavailable` first (no policies plugin), then same, then new or differs by name. */
const statusOfRule = (current: CurrentSettings, same: boolean, existing: CurrentRule | undefined): ImportStatus => {
  if (current.rules === null) return 'unavailable'
  if (same) return 'same'
  return existing === undefined ? 'new' : 'differs'
}

const reasonOfRule = (status: ImportStatus): string | null => {
  if (status === 'unavailable') return 'the policies plugin is not loaded, so deny rules cannot be imported'
  if (status === 'same') return 'a saved rule with this name and pattern already exists'
  if (status === 'differs') return 'a saved rule with this name covers a different pattern'
  return null
}

const denyRules = (input: PlanInput): ReadonlyArray<ImportItem> => {
  const native = (text: string) => (input.source === 'opencode' ? opencodeDeny(text) : claudeDeny(text))
  const ruleItem = (text: string, mapped: MappedRule): ImportItem => {
    const name = `${input.source}: ${text} → ${mapped.tool}`.slice(0, 120)
    const existing = input.current.rules?.get(name)
    const same = existing !== undefined && existing.tool === mapped.tool && existing.match === mapped.match
    const status: ImportStatus = statusOfRule(input.current, same, existing)
    const reason = reasonOfRule(status)
    return {
      id: `deny-rule:${name}`,
      kind: 'deny-rule',
      name,
      status,
      summary: `deny \`${mapped.tool}\`${mapped.match === '' ? ' entirely' : ` with /${mapped.match}/`}`,
      operation: status === 'unavailable' ? null : 'policies.save',
      input: status === 'unavailable' ? null : { name, tool: mapped.tool, match: mapped.match, reason: `Imported from ${input.source}` },
      secrets: [],
      reason,
    }
  }
  const items = input.settings.deny.flatMap(text => {
    const mapped = native(text)
    if (mapped === undefined)
      return [
        {
          id: `deny-rule:${`${input.source}: ${text}`.slice(0, 120)}`,
          kind: 'deny-rule' as const,
          name: `${input.source}: ${text}`.slice(0, 120),
          status: 'unsupported' as const,
          summary: 'a deny policy with no NOTREcode equivalent',
          operation: null,
          input: null,
          secrets: [],
          reason: `notrecode has no equivalent of \`${text}\`; add the rule with \`notre policies save\``,
        },
      ]
    return mapped.map(rule => ruleItem(text, rule))
  })
  return [
    ...items,
    ...input.settings.allowAsk.map((text): ImportItem => {
      const name = `${input.source}: ${text}`.slice(0, 120)
      return {
        id: `deny-rule:${name}`,
        kind: 'deny-rule',
        name,
        status: 'unsupported',
        summary: 'an allow or ask rule',
        operation: null,
        input: null,
        secrets: [],
        reason: 'notrecode has no allowlist; approvals.mode decides',
      }
    }),
  ]
}

const claudeMode = (native: string): ApprovalMode | undefined => {
  if (native === 'default') return 'ask'
  if (native === 'acceptEdits') return 'auto-edit'
  if (native === 'bypassPermissions') return 'full-access'
  return undefined
}

const codexMode = (native: string, sandbox: string | undefined): ApprovalMode | undefined => {
  if (native === 'never') return sandbox === 'danger-full-access' ? 'full-access' : 'auto-edit'
  if (native === 'on-failure') return 'auto-edit'
  if (native === 'on-request' || native === 'untrusted') return 'ask'
  return undefined
}

const opencodeMode = (native: string): ApprovalMode => {
  if (native === 'allow-edit-and-bash') return 'full-access'
  if (native === 'allow-edit') return 'auto-edit'
  return 'ask'
}

const mappedMode = (input: PlanInput): { readonly mode: ApprovalMode } | { readonly unsupported: string } | undefined => {
  const native = input.settings.mode
  if (native === undefined) return undefined
  if (input.source === 'claude') {
    const mode = claudeMode(native)
    return mode === undefined ? { unsupported: `\`${native}\` is not an approval mode notrecode knows` } : { mode }
  }
  if (input.source === 'codex') {
    const mode = codexMode(native, input.settings.sandbox)
    return mode === undefined ? { unsupported: `\`${native}\` is not an approval policy notrecode knows` } : { mode }
  }
  if (input.source === 'opencode') return { mode: opencodeMode(native) }
  return undefined
}

const modeItem = (input: PlanInput): ReadonlyArray<ImportItem> => {
  const mapped = mappedMode(input)
  if (mapped === undefined) return []
  if ('unsupported' in mapped)
    return [
      {
        id: `approval-mode:${input.source}`,
        kind: 'approval-mode',
        name: input.source,
        status: 'unsupported',
        summary: 'an approval mode with no notrecode equivalent',
        operation: null,
        input: null,
        secrets: [],
        reason: `the ${input.source} approval mode has no equivalent: ${mapped.unsupported}; set one with \`notre config set approvals.mode\``,
      },
    ]
  const target = mapped.mode
  const current = input.current.mode
  if (current === null)
    return [
      {
        id: `approval-mode:${input.source}`,
        kind: 'approval-mode',
        name: input.source,
        status: 'unavailable',
        summary: `approvals.mode ${target}`,
        operation: null,
        input: null,
        secrets: [],
        reason: 'the config plugin is not loaded, so approvals.mode cannot be read or set',
      },
    ]
  const status: ImportStatus = rankOf(target) === rankOf(current) ? 'same' : rankOf(target) > rankOf(current) ? 'loosens' : 'differs'
  const reason =
    status === 'same'
      ? 'already the effective approvals.mode'
      : status === 'loosens'
        ? `looser than the current approvals.mode (${current}); name it in items to apply it`
        : `stricter than the current approvals.mode (${current}); name it in items to apply it`
  return [
    {
      id: `approval-mode:${input.source}`,
      kind: 'approval-mode',
      name: input.source,
      status,
      summary: `approvals.mode ${target}`,
      operation: 'config.set',
      input: { key: 'approvals.mode', value: target },
      secrets: [],
      reason,
    },
  ]
}

/** A bare model id takes its harness's provider; a `provider/model` id stays as written. */
const mappedModel = (input: PlanInput): string | undefined => {
  const native = input.settings.model
  if (native === undefined) return undefined
  if (native.includes('/')) return native
  if (input.source === 'claude') return `anthropic/${native}`
  if (input.source === 'codex') return `openai/${native}`
  return native
}

const modelItem = (input: PlanInput): ReadonlyArray<ImportItem> => {
  const target = mappedModel(input)
  if (target === undefined) return []
  const known = input.current.models
  if (known === null)
    return [
      {
        id: `default-model:${input.source}`,
        kind: 'default-model',
        name: input.source,
        status: 'unavailable',
        summary: `agent-loop.modelRoute ${target}`,
        operation: null,
        input: null,
        secrets: [],
        reason: 'the models plugin is not loaded, so a model cannot be checked or set',
      },
    ]
  if (!known.has(target))
    return [
      {
        id: `default-model:${input.source}`,
        kind: 'default-model',
        name: input.source,
        status: 'unsupported',
        summary: `agent-loop.modelRoute ${target}`,
        operation: null,
        input: null,
        secrets: [],
        reason: `no such model in \`notre models list\` (${target}); pick one in the composer's model picker and press Use for new threads`,
      },
    ]
  const status: ImportStatus = input.current.model === target ? 'same' : 'new'
  return [
    {
      id: `default-model:${input.source}`,
      kind: 'default-model',
      name: input.source,
      status,
      summary: `agent-loop.modelRoute ${target}`,
      operation: 'config.set',
      input: { key: 'agent-loop.modelRoute', value: { model: target, account: null, effort: null } },
      secrets: [],
      reason: status === 'same' ? 'already the effective model' : null,
    },
  ]
}

/** The `mcp.servers.add` transport input: every environment or header value a `secret:ALIAS` reference. */
/** The `mcp.servers.add` transport input and the secret aliases it references. */
interface PlannedTransport {
  readonly input: Schema.Json
  readonly secrets: ReadonlyArray<string>
}

/** The mcp server transport a harness file describes, with every environment or header value a `secret:ALIAS` reference. */
const transportInput = (name: string, transport: HarnessTransport): PlannedTransport => {
  if (transport.kind === 'stdio') {
    const secrets = transport.envKeys.map(key => secretAlias(name, key))
    const env = Object.fromEntries(transport.envKeys.map((key, index) => [key, `secret:${secrets[index] ?? ''}`]))
    const planned = { _tag: 'Stdio', command: transport.command, args: transport.args, env }
    return { input: transport.cwd === undefined ? planned : { ...planned, cwd: transport.cwd }, secrets }
  }
  const keys = [...transport.headerKeys, ...(transport.bearerEnv === undefined ? [] : ['Authorization'])].filter(
    (key, index, all) => all.indexOf(key) === index,
  )
  const aliases = keys.map(key => secretAlias(name, key))
  return {
    input: { _tag: 'Http', url: transport.url, headers: Object.fromEntries(keys.map((key, index) => [key, `secret:${aliases[index] ?? ''}`])) },
    secrets: aliases,
  }
}

/** The parsed form of a stored MCP transport, for telling `same` from `differs`. */
const TransportView = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal('Stdio'),
    command: Schema.String,
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    cwd: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    _tag: Schema.Literal('Http'),
    url: Schema.String,
    headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
])
type TransportViewType = typeof TransportView.Type
/** A stable string for one transport: the same secrets, command, URL and arguments compare equal in any key order. */
const transportFingerprint = (view: TransportViewType): string => {
  const pairs = (record: Readonly<Record<string, string>> | undefined) =>
    Object.entries(record ?? {})
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key}=${value}`)
      .join('\u0000')
  if (view._tag === 'Stdio') return ['stdio', view.command, (view.args ?? []).join('\u0000'), pairs(view.env), view.cwd ?? ''].join('\u001f')
  return ['http', view.url, pairs(view.headers)].join('\u001f')
}

const serverItem = (input: PlanInput, server: HarnessMcpServer): ImportItem => {
  const name = serverName(server.name)
  if (name === undefined)
    return {
      id: `mcp-server:${server.name}`,
      kind: 'mcp-server',
      name: server.name,
      status: 'unsupported',
      summary: 'an MCP server whose name is not a valid NOTREcode server name',
      operation: null,
      input: null,
      secrets: [],
      reason: `\`${server.name}\` does not match an MCP server name (lower-case letters, digits, \`_\` and \`-\`, at most 32); add it with \`notre mcp servers add\``,
    }
  if (server.transport.kind === 'http' && server.transport.url.includes('?'))
    return {
      id: `mcp-server:${name}`,
      kind: 'mcp-server',
      name,
      status: 'unsupported',
      summary: 'an HTTP MCP server whose URL carries a query string',
      operation: null,
      input: null,
      secrets: [],
      reason: 'the query string often carries a token; add it with `notre mcp servers add` after moving the token to a secret',
    }
  const planned = transportInput(name, server.transport)
  const existing = input.current.servers === null ? undefined : input.current.servers.get(name)
  const existingView = existing === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(TransportView)(existing.transport))
  const plannedView = Option.getOrUndefined(Schema.decodeUnknownOption(TransportView)(planned.input))
  // The source supplies no selection. Even an empty tool list differs from all tools.
  const unchanged =
    existing?.tools === undefined &&
    !existing?.subscribe?.length &&
    existingView !== undefined &&
    plannedView !== undefined &&
    transportFingerprint(existingView) === transportFingerprint(plannedView)
  const status = statusOfServer(input.current, existing, unchanged)
  const counts =
    server.transport.kind === 'stdio' ? `${server.transport.args.length} args, ${planned.secrets.length} env var(s)` : `${planned.secrets.length} header(s)`
  const bearer =
    server.transport.kind === 'http' && server.transport.bearerEnv !== undefined ? 'its bearer token: set the Authorization secret to `Bearer <token>`' : null
  const reason = reasonOfServer(status, bearer)
  const addInput = { server: { name, transport: planned.input } }
  return {
    id: `mcp-server:${name}`,
    kind: 'mcp-server',
    name,
    status,
    summary: server.transport.kind === 'stdio' ? `stdio: ${server.transport.command} (${counts})` : `http: ${server.transport.url} (${counts})`,
    operation: status === 'unavailable' ? null : 'mcp.servers.add',
    input:
      status === 'unavailable'
        ? null
        : status === 'differs' && existing !== undefined
          ? { ...addInput, replace: true, expectedRevision: existing.revision }
          : addInput,
    secrets: status === 'unavailable' ? [] : planned.secrets,
    reason,
  }
}

const statusOfServer = (current: CurrentSettings, existing: McpServerLike | undefined, unchanged: boolean): ImportStatus => {
  if (current.servers === null) return 'unavailable'
  if (existing === undefined) return 'new'
  return unchanged ? 'same' : 'differs'
}

const reasonOfServer = (status: ImportStatus, bearer: string | null): string | null => {
  if (status === 'unavailable') return 'the mcp plugin is not loaded, so servers cannot be imported'
  if (status === 'same') return bearer ?? 'an MCP server with the same transport is already configured'
  if (status === 'differs') return bearer ?? 'importing replaces this server configuration and uses all its tools without resource subscriptions'
  return bearer
}

/** The `mcp.servers.add` transport a harness file's server maps to, shared with the mcp plugin's project `.mcp.json` loader. */
export class PlannedTransports {
  static readonly fromHarness = transportInput
}

/** Everything importing `settings` would do, in a stable order: MCP servers, deny rules, approval mode, model. */
export const planItems = (input: PlanInput): ReadonlyArray<ImportItem> => [
  ...input.settings.mcpServers.map(server => serverItem(input, server)),
  ...denyRules(input),
  ...modeItem(input),
  ...modelItem(input),
]
