import { Option, Schema } from 'effect'
import type { McpServerLike } from '@notrecode/runtime-contracts/mcp-server-asks'
import type { HarnessSource, ImportItem, ImportStatus, SkippedKey } from './settings-contracts.ts'
import type {
  HarnessProfile,
  HarnessSandboxWorkspaceWrite,
  HarnessSkippedKey,
  HarnessMcpServer,
  HarnessSettings,
  HarnessTransport,
} from './settings-readers.ts'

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
  /** The effort of the effective `agent-loop.modelRoute`; null when unset. */
  readonly modelEffort: string | null
  /** Every model id `models.list` offers; null when the models plugin is not loaded. */
  readonly models: ReadonlySet<string> | null
  /** The effective `tools.sandbox`; null when unset, undefined when the config plugin or the setting is unavailable. */
  readonly sandbox: Schema.Json | undefined
  /** The effective `agent-runtimes.codexProjectDocBytes`; null when unset, undefined when unavailable. */
  readonly projectDocBytes: Schema.Json | undefined
  /** The effective `profile.default`; null when unset, undefined when the config plugin is not loaded. */
  readonly profileDefault: Schema.Json | undefined
  /** Stored user profiles by name, their `profiles.get` documents; undefined when the config plugin is not loaded. */
  readonly profiles: ReadonlyMap<string, Schema.Json> | undefined
}

export interface PlanInput {
  readonly source: HarnessSource
  readonly settings: HarnessSettings
  readonly current: CurrentSettings
}

export interface PlannedImport {
  readonly items: ReadonlyArray<ImportItem>
  readonly skipped: ReadonlyArray<SkippedKey>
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

const reasoningEffortNames = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])

/** Codex spells `off` as `none`; every other level has the same name in NOTREcode. */
const mappedEffort = (raw: string): string | undefined => {
  if (raw === 'none') return 'off'
  return reasoningEffortNames.has(raw) ? raw : undefined
}

const providerProblem = (provider: string) =>
  `Codex model_provider \`${provider}\` has no NOTREcode equivalent: NOTREcode providers are accounts in models.accounts (\`notre accounts add\`), and a model id names its provider as \`provider/model\`.`

/** A bare model id takes its harness's provider; a `provider/model` id stays as written. */
const mappedModel = (
  input: PlanInput,
  skipped: Array<SkippedKey>,
): { readonly target: string; readonly effort: string | null } | { readonly unsupported: string } | undefined => {
  const native = input.settings.model
  if (native === undefined) {
    if (input.source === 'codex' && input.settings.modelProvider !== undefined)
      skipped.push({
        key: 'model_provider',
        reason: 'NOTREcode names the provider in the model id of agent-loop.modelRoute; no model is set to attach it to.',
      })
    if (input.settings.reasoningEffort !== undefined)
      skipped.push({
        key: 'model_reasoning_effort',
        reason:
          'NOTREcode stores reasoning effort on the model route (agent-loop.modelRoute.effort) or agent-loop.reasoningEffort; no model is set for it here.',
      })
    return undefined
  }
  if (input.source === 'codex') {
    const provider = input.settings.modelProvider
    if (provider !== undefined && provider !== 'openai') {
      const reason = providerProblem(provider)
      skipped.push({ key: 'model_provider', reason })
      if (!native.includes('/')) return { unsupported: reason }
    }
  }
  let effort: string | null = null
  if (input.settings.reasoningEffort !== undefined) {
    const mapped = mappedEffort(input.settings.reasoningEffort)
    if (mapped === undefined)
      skipped.push({
        key: 'model_reasoning_effort',
        reason: `Codex reasoning effort \`${input.settings.reasoningEffort}\` is not one NOTREcode knows; choose one in the model picker.`,
      })
    else effort = mapped
  }
  if (native.includes('/')) return { target: native, effort }
  if (input.source === 'claude') return { target: `anthropic/${native}`, effort }
  if (input.source === 'codex') return { target: `${input.settings.modelProvider ?? 'openai'}/${native}`, effort }
  return { target: native, effort }
}

const modelItem = (input: PlanInput, skipped: Array<SkippedKey>): ReadonlyArray<ImportItem> => {
  const mapped = mappedModel(input, skipped)
  if (mapped === undefined) return []
  if ('unsupported' in mapped)
    return [
      {
        id: `default-model:${input.source}`,
        kind: 'default-model',
        name: input.source,
        status: 'unsupported',
        summary: 'agent-loop.modelRoute',
        operation: null,
        input: null,
        secrets: [],
        reason: mapped.unsupported,
      },
    ]
  const target = mapped.target
  const effort = mapped.effort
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
  const sameModel = input.current.model === target
  const sameEffort = (input.current.modelEffort ?? null) === effort
  const status: ImportStatus = sameModel && sameEffort ? 'same' : sameModel ? 'differs' : 'new'
  const reason =
    status === 'same'
      ? 'already the effective model'
      : status === 'differs'
        ? 'the effective model is the same but its reasoning effort differs; name it in items to apply it'
        : null
  return [
    {
      id: `default-model:${input.source}`,
      kind: 'default-model',
      name: input.source,
      status,
      summary: `agent-loop.modelRoute ${target}${effort === null ? '' : ` · effort ${effort}`}`,
      operation: 'config.set',
      input: { key: 'agent-loop.modelRoute', value: { model: target, account: null, effort } },
      secrets: [],
      reason,
    },
  ]
}

type SandboxView = {
  readonly mode: 'off' | 'enforce'
  readonly network: boolean
  readonly allowWrite: ReadonlyArray<string>
}

const JsonRecord = Schema.Record(Schema.String, Schema.Json)
const decodeJsonRecord = Schema.decodeUnknownOption(JsonRecord)
const isJsonArray = Schema.is(Schema.Array(Schema.Json))
const isJsonRecord = Schema.is(JsonRecord)
const asJsonRecord = (value: Schema.Json | null | undefined): Readonly<Record<string, Schema.Json>> | undefined =>
  value === null || value === undefined ? undefined : Option.getOrUndefined(decodeJsonRecord(value))

const sandboxView = (value: Schema.Json | null | undefined): SandboxView => {
  const record = asJsonRecord(value)
  const mode = record?.['mode'] === 'enforce' ? 'enforce' : 'off'
  const network = record?.['network'] === true
  const rawWrites = record?.['allowWrite']
  const writes = isJsonArray(rawWrites) ? rawWrites.filter((entry): entry is string => Schema.is(Schema.String)(entry)) : []
  return { mode, network, allowWrite: [...new Set(writes)].sort() }
}

const stableJson = (value: Schema.Json): string => {
  if (isJsonArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (isJsonRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableJson(value[key] ?? null)}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

const sandboxLooser = (current: SandboxView, planned: SandboxView): boolean => {
  if (current.mode === 'enforce' && planned.mode === 'off') return true
  if (current.mode !== planned.mode) return false
  if (planned.network && !current.network) return true
  return planned.allowWrite.some(path => !current.allowWrite.includes(path))
}

const plannedSandbox = (
  sandbox: string,
  workspaceWrite: HarnessSandboxWorkspaceWrite | undefined,
): { readonly value: Schema.Json } | { readonly reason: string } => {
  if (sandbox === 'danger-full-access') return { value: { mode: 'off' } }
  if (sandbox === 'workspace-write')
    return {
      value: {
        mode: 'enforce',
        ...(workspaceWrite?.networkAccess === true ? { network: true } : {}),
        ...(workspaceWrite !== undefined && workspaceWrite.writableRoots.length > 0 ? { allowWrite: [...workspaceWrite.writableRoots] } : {}),
      },
    }
  if (sandbox === 'read-only')
    return {
      reason:
        'NOTREcode’s tools.sandbox always allows writing the workspace; approvals.onlyReads is a per-thread, person-only hold, not an installation setting, so sandbox_mode read-only is not imported.',
    }
  return { reason: `\`${sandbox}\` is not a sandbox mode NOTREcode knows (danger-full-access and workspace-write map to tools.sandbox).` }
}

const sandboxReason = (status: ImportStatus): string | null => {
  switch (status) {
    case 'same':
      return 'already the effective tools.sandbox'
    case 'loosens':
      return 'looser than the current tools.sandbox; name it in items to apply it'
    case 'differs':
      return 'differs from the current tools.sandbox; name it in items to apply it'
    default:
      return null
  }
}

const sandboxItem = (input: PlanInput, skipped: Array<SkippedKey>): ReadonlyArray<ImportItem> => {
  if (input.source !== 'codex' || input.settings.sandbox === undefined) return []
  const planned = plannedSandbox(input.settings.sandbox, input.settings.sandboxWorkspaceWrite)
  if ('reason' in planned) {
    skipped.push({ key: 'sandbox_mode', reason: planned.reason })
    return []
  }
  const value = planned.value
  const id = `sandbox-mode:${input.source}`
  if (input.current.sandbox === undefined)
    return [
      {
        id,
        kind: 'sandbox-mode',
        name: input.source,
        status: 'unavailable',
        summary: `tools.sandbox ${JSON.stringify(value)}`,
        operation: null,
        input: null,
        secrets: [],
        reason: 'the config plugin or the tools.sandbox setting is not loaded, so tools.sandbox cannot be read or set',
      },
    ]
  const currentView = sandboxView(input.current.sandbox)
  const plannedView = sandboxView(value)
  const same = stableJson(currentView) === stableJson(plannedView)
  let status: ImportStatus
  if (same) status = 'same'
  else if (input.current.sandbox === null) status = 'new'
  else status = sandboxLooser(currentView, plannedView) ? 'loosens' : 'differs'
  const reason = sandboxReason(status)
  return [
    {
      id,
      kind: 'sandbox-mode',
      name: input.source,
      status,
      summary: `tools.sandbox ${JSON.stringify(value)}`,
      operation: 'config.set',
      input: { key: 'tools.sandbox', value },
      secrets: [],
      reason,
    },
  ]
}

const projectDocItem = (input: PlanInput, skipped: Array<SkippedKey>): ReadonlyArray<ImportItem> => {
  if (input.source !== 'codex' || input.settings.projectDocMaxBytes === undefined) return []
  const bytes = input.settings.projectDocMaxBytes
  if (bytes < 1024) {
    skipped.push({
      key: 'project_doc_max_bytes',
      reason: `agent-runtimes.codexProjectDocBytes takes at least 1024 bytes; Codex’s ${bytes} (no project instructions) has no NOTREcode setting in this importer.`,
    })
    return []
  }
  const id = `project-doc:${input.source}`
  const summary = `agent-runtimes.codexProjectDocBytes ${bytes}`
  if (input.current.projectDocBytes === undefined)
    return [
      {
        id,
        kind: 'project-doc',
        name: input.source,
        status: 'unavailable',
        summary,
        operation: null,
        input: null,
        secrets: [],
        reason: 'the config plugin or the agent-runtimes.codexProjectDocBytes setting is not loaded, so it cannot be read or set',
      },
    ]
  const same = input.current.projectDocBytes === bytes
  const status: ImportStatus = same ? 'same' : input.current.projectDocBytes === null ? 'new' : 'differs'
  const reason =
    status === 'same'
      ? 'already the effective agent-runtimes.codexProjectDocBytes'
      : status === 'differs'
        ? `differs from the current agent-runtimes.codexProjectDocBytes (${String(input.current.projectDocBytes)}); name it in items to apply it`
        : null
  return [
    {
      id,
      kind: 'project-doc',
      name: input.source,
      status,
      summary,
      operation: 'config.set',
      input: { key: 'agent-runtimes.codexProjectDocBytes', value: bytes },
      secrets: [],
      reason,
    },
  ]
}

const profileNamePattern = /^[a-z0-9][a-z0-9-]{0,39}$/u
const reservedProfileNames = new Set(['minimal', 'full', 'team'])

interface BuiltProfile {
  readonly name: string
  readonly document: Schema.Json
  readonly parts: ReadonlyArray<string>
}

const buildProfile = (input: PlanInput, profile: HarnessProfile, skipped: Array<SkippedKey>): BuiltProfile | undefined => {
  if (!profileNamePattern.test(profile.name) || reservedProfileNames.has(profile.name)) {
    skipped.push({
      key: `profiles.${profile.name}`,
      reason: `Codex profile name \`${profile.name}\` is not a valid NOTREcode profile name (lower-case letters, digits and dashes, at most 40) or is a built-in profile name; create it under another name with \`notre profiles create\`.`,
    })
    return undefined
  }
  const name = profile.name
  const parts: Array<string> = []
  let approvals: Schema.Json | undefined
  const builtin: { [id: string]: Schema.Json } = {}

  if (profile.mode !== undefined) {
    const mapped = codexMode(profile.mode, profile.sandbox ?? input.settings.sandbox)
    if (mapped === undefined)
      skipped.push({
        key: `profiles.${name}.approval_policy`,
        reason: `the Codex approval policy \`${profile.mode}\` has no NOTREcode equivalent; a profile can set approvals.mode to ask, auto-edit, auto-review or full-access.`,
      })
    else {
      approvals = { mode: mapped }
      parts.push(`approvals.mode ${mapped}`)
    }
  }

  if (profile.model !== undefined) {
    const provider = profile.modelProvider ?? input.settings.modelProvider
    if (provider !== undefined && provider !== 'openai' && !profile.model.includes('/'))
      skipped.push({ key: `profiles.${name}.model`, reason: providerProblem(provider) })
    else {
      const target = profile.model.includes('/') ? profile.model : `${provider ?? 'openai'}/${profile.model}`
      let effort: string | null = null
      if (profile.reasoningEffort !== undefined) {
        const mapped = mappedEffort(profile.reasoningEffort)
        if (mapped === undefined)
          skipped.push({
            key: `profiles.${name}.model_reasoning_effort`,
            reason: `Codex reasoning effort \`${profile.reasoningEffort}\` is not one NOTREcode knows; choose one in the model picker.`,
          })
        else effort = mapped
      }
      builtin['agent-loop'] = { config: { modelRoute: { model: target, account: null, effort } } }
      parts.push(`agent-loop.modelRoute ${target}${effort === null ? '' : ` (${effort})`}`)
    }
  } else if (profile.modelProvider !== undefined) {
    skipped.push({
      key: `profiles.${name}.model_provider`,
      reason: 'the Codex profile names a model_provider without a model; NOTREcode names the provider in the model id of agent-loop.modelRoute.',
    })
  }

  if (profile.sandbox !== undefined) {
    const mapped = plannedSandbox(profile.sandbox, input.settings.sandboxWorkspaceWrite)
    if ('reason' in mapped) skipped.push({ key: `profiles.${name}.sandbox_mode`, reason: mapped.reason })
    else {
      builtin['tools'] = { config: { sandbox: mapped.value } }
      parts.push(`tools.sandbox ${JSON.stringify(mapped.value)}`)
    }
  }

  if (parts.length === 0) {
    skipped.push({
      key: `profiles.${name}`,
      reason: `Codex profile \`${name}\` sets no key this importer can map to a NOTREcode profile (a NOTREcode profile carries plugin switches, plugin config and approval mode).`,
    })
    return undefined
  }

  const config: Schema.Json = {
    ...(approvals === undefined ? {} : { approvals }),
    ...(Object.keys(builtin).length === 0 ? {} : { plugins: { builtin } }),
  }
  return {
    name,
    document: {
      format: 'notrecode.profile',
      version: 1,
      name,
      description: 'Imported from Codex config.toml',
      config,
    },
    parts,
  }
}

interface ProfilePlanResult {
  readonly items: ReadonlyArray<ImportItem>
  readonly names: ReadonlySet<string>
}

const profileItems = (input: PlanInput, skipped: Array<SkippedKey>): ProfilePlanResult => {
  const items: Array<ImportItem> = []
  const names = new Set<string>()
  if (input.source !== 'codex') return { items, names }
  for (const profile of input.settings.profiles) {
    const built = buildProfile(input, profile, skipped)
    if (built === undefined) continue
    names.add(built.name)
    const id = `profile:${built.name}`
    const summary = `profiles.import ${built.name} (${built.parts.join(', ')})`
    if (input.current.profiles === undefined) {
      items.push({
        id,
        kind: 'profile',
        name: `codex profile ${built.name}`,
        status: 'unavailable',
        summary,
        operation: null,
        input: null,
        secrets: [],
        reason: 'the config plugin is not loaded, so user profiles cannot be read or imported',
      })
      continue
    }
    const existing = input.current.profiles.get(built.name)
    const same = existing !== undefined && stableJson(existing) === stableJson(built.document)
    const status: ImportStatus = existing === undefined ? 'new' : same ? 'same' : 'differs'
    const reason =
      status === 'same'
        ? 'this profile already has the same settings'
        : status === 'differs'
          ? `a profile named ${built.name} already exists; importing replaces it (name it in items to apply)`
          : null
    items.push({
      id,
      kind: 'profile',
      name: `codex profile ${built.name}`,
      status,
      summary,
      operation: 'profiles.import',
      input: { document: built.document, place: 'home', apply: true, confirm: true },
      secrets: [],
      reason,
    })
  }
  return { items, names }
}

const activeProfileItem = (input: PlanInput, mappedProfiles: ReadonlySet<string>, skipped: Array<SkippedKey>): ReadonlyArray<ImportItem> => {
  if (input.source !== 'codex' || input.settings.activeProfile === undefined) return []
  const active = input.settings.activeProfile
  if (!mappedProfiles.has(active)) {
    skipped.push({
      key: 'profile',
      reason: `Codex profile \`${active}\` is not defined in [profiles] with settings this importer can map, so profile.default cannot be set to it.`,
    })
    return []
  }
  const id = `active-profile:${input.source}`
  const summary = `profile.default ${active}`
  if (input.current.profileDefault === undefined)
    return [
      {
        id,
        kind: 'active-profile',
        name: input.source,
        status: 'unavailable',
        summary,
        operation: null,
        input: null,
        secrets: [],
        reason: 'the config plugin is not loaded, so profile.default cannot be read or set',
      },
    ]
  const current = typeof input.current.profileDefault === 'string' ? input.current.profileDefault : null
  const status: ImportStatus = current === active ? 'same' : current === null ? 'new' : 'differs'
  const reason =
    status === 'same'
      ? 'already the default profile'
      : status === 'differs'
        ? `another profile is the default (${current}); name it in items to apply it`
        : null
  return [
    {
      id,
      kind: 'active-profile',
      name: input.source,
      status,
      summary,
      operation: 'config.set',
      input: { key: 'profile.default', value: active },
      secrets: [],
      reason,
    },
  ]
}

/** The `mcp.servers.add` transport input: every environment or header value a `secret:ALIAS` reference. */
interface PlannedTransport {
  readonly input: Schema.Json
  readonly secrets: ReadonlyArray<string>
}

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

const mergedSkipped = (base: ReadonlyArray<HarnessSkippedKey>, extra: ReadonlyArray<SkippedKey>): ReadonlyArray<SkippedKey> => {
  const byKey = new Map<string, string>()
  for (const entry of [...base, ...extra]) if (!byKey.has(entry.key)) byKey.set(entry.key, entry.reason)
  return [...byKey.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, reason]) => ({ key, reason }))
}

/** Everything importing `settings` would do, and every Codex key it cannot map with the reason. */
export const planImport = (input: PlanInput): PlannedImport => {
  const skipped: Array<SkippedKey> = []
  const profiles = profileItems(input, skipped)
  const items: ReadonlyArray<ImportItem> = [
    ...input.settings.mcpServers.map(server => serverItem(input, server)),
    ...denyRules(input),
    ...modeItem(input),
    ...modelItem(input, skipped),
    ...sandboxItem(input, skipped),
    ...projectDocItem(input, skipped),
    ...profiles.items,
    ...activeProfileItem(input, profiles.names, skipped),
  ]
  return { items, skipped: mergedSkipped(input.settings.skipped, skipped) }
}

/** The importable items in a stable order: MCP servers, deny rules, approval mode, model, sandbox, project doc, profiles. */
export const planItems = (input: PlanInput): ReadonlyArray<ImportItem> => planImport(input).items
