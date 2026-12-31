import { Option, Schema } from 'effect'
import type { PolicyEffect, RuleSource, UnmappedRule } from './contracts.ts'

/**
 * Reads Claude Code's permission settings into NOTREcode policies. The public file format is Claude Code's
 * (`~/.claude/settings.json`, `<project>/.claude/settings.json`, `<project>/.claude/settings.local.json`), and the rule
 * syntax is its `Tool` and `Tool(specifier)` syntax (`permissions.allow`, `ask`, `deny`). Tool names map onto NOTREcode
 * operation ids; a rule whose tool NOTREcode lacks, or whose specifier has no equivalent, is returned as `unmapped`
 * instead of being dropped. No rule text is interpreted beyond the documented pattern grammar, described in
 * plugins/policies/README.md.
 */

/** One Claude settings file as it was read, with the source it stands for and where its `/path` rules anchor. */
export interface ClaudeSettingsFile {
  readonly source: Extract<RuleSource, 'claude-user' | 'claude-project' | 'claude-local'>
  readonly path: string
  readonly text: string
}

/** Where a Claude rule's process-relative specifiers resolve: the person's home and Claude's own configuration home. */
export interface ClaudePlaces {
  readonly home?: string | undefined
  readonly claudeHome?: string | undefined
}

/** One mapped NOTREcode rule, before it gets its listed name and source. */
interface Mapped {
  readonly tool: string
  readonly match: string
}

/** A rule after mapping: one per NOTREcode tool an entry covers (an `Edit` entry covers both file editors). */
export interface ClaudeMappedRule {
  readonly name: string
  readonly tool: string
  readonly match: string
  readonly reason: string
  readonly enabled: boolean
  readonly effect: PolicyEffect
  readonly source: RuleSource
}

export interface ClaudeRead {
  readonly rules: ReadonlyArray<ClaudeMappedRule>
  readonly unmapped: ReadonlyArray<UnmappedRule>
  readonly defaultMode: string | undefined
  readonly files: ReadonlyArray<string>
  readonly skipped: ReadonlyArray<{ readonly path: string; readonly reason: string }>
}

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const asObject = (value: Schema.Json | undefined): Readonly<Record<string, Schema.Json>> | undefined =>
  value === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(JsonObject)(value))
const asStrings = (value: Schema.Json | undefined): ReadonlyArray<string> =>
  Array.isArray(value) ? value.flatMap(entry => (typeof entry === 'string' ? [entry] : [])) : []

const escapeRegex = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/** A literal as it appears inside a JSON string value, then as a regular expression matching those characters. */
const jsonLiteral = (text: string) => escapeRegex(JSON.stringify(text).slice(1, -1))

/** Any characters inside one JSON string value, stopping at its closing quote. */
const jsonText = '(?:[^\\\\]|\\\\.)*'

/** A regex that matches one field and its JSON string value, from the key through the closing quote. */
const jsonField = (field: string, inner: string) => `"${escapeRegex(field)}":"(?:${inner})"`

const commandPattern = (specifier: string): string => {
  let pattern = specifier.trim()
  if (pattern === '' || pattern === '*') return ''
  // Claude Code's `:*` suffix is another spelling of a trailing ` *`.
  if (pattern.endsWith(':*')) pattern = `${pattern.slice(0, -2)} *`
  const stars = [...pattern].filter(char => char === '*').length
  // A trailing ` *` that is the only wildcard also matches the bare command.
  if (stars === 1 && pattern.endsWith(' *')) {
    const prefix = pattern.slice(0, -2)
    return jsonField('command', `${jsonLiteral(prefix)}(?: ${jsonText})?`)
  }
  const inner = pattern.split('*').map(jsonLiteral).join(jsonText)
  return jsonField('command', inner)
}

const globBody = (glob: string): string => {
  let out = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index] ?? ''
    if (char === '*') {
      if (glob[index + 1] === '*') {
        if (glob[index + 2] === '/') {
          out += `(?:${jsonText}/)?`
          index += 2
          continue
        }
        out += jsonText
        index += 1
        continue
      }
      out += '[^/"]*'
      continue
    }
    if (char === '?') {
      out += '[^/"]'
      continue
    }
    out += escapeRegex(char)
  }
  return out
}

const globPattern = (glob: string): string => (glob.endsWith('/**') ? `${globBody(glob.slice(0, -3))}(?:/${jsonText})?` : globBody(glob))

const homePattern = (places: ClaudePlaces): string => (places.home === undefined || places.home === '~' ? '~' : `(?:~|${escapeRegex(places.home)})`)

const pathPattern = (specifier: string, source: RuleSource, places: ClaudePlaces): string | { readonly reason: string } => {
  const raw = specifier.trim()
  if (raw === '' || raw === '*') return ''
  if (raw.startsWith('!')) return { reason: 'negated path patterns (`!`) are not mapped' }
  if (raw.startsWith('//')) return jsonField('path', `/${globPattern(raw.slice(2))}`)
  if (raw.startsWith('~/')) return jsonField('path', `${homePattern(places)}/${globPattern(raw.slice(2))}`)
  if (raw.startsWith('/')) {
    const rest = raw.slice(1)
    if (source === 'claude-user') {
      const claude = places.claudeHome === undefined ? '~/\\.claude' : `(?:~/\\.claude|${escapeRegex(places.claudeHome)})`
      return jsonField('path', `${claude}/${globPattern(rest)}`)
    }
    return jsonField('path', `(?:\\./)?${globPattern(rest)}`)
  }
  const glob = raw.startsWith('./') ? raw.slice(2) : raw
  // A bare filename follows gitignore: it matches at any depth. A path with a directory anchors at the project root.
  return jsonField('path', glob.includes('/') ? `(?:\\./)?${globPattern(glob)}` : `(?:${jsonText}/)?${globPattern(glob)}`)
}

const caseInsensitive = (text: string): string =>
  [...text]
    .map(char => (/[a-z]/iu.test(char) ? `[${char.toLowerCase()}${char.toUpperCase()}]` : char === '.' || char === '-' ? `\\${char}` : escapeRegex(char)))
    .join('')

const hostParts = (host: string): string =>
  host
    .split('*')
    .map(part => caseInsensitive(part))
    .join('[a-zA-Z0-9-]+')

const domainPattern = (domain: string): string | { readonly reason: string } => {
  let host = domain.trim().toLowerCase()
  if (host.endsWith('.')) host = host.slice(0, -1)
  if (host === '' || host === '*') return ''
  const hostRegex = host.startsWith('*.') ? (host.slice(2) === '' ? '' : `(?:[a-zA-Z0-9-]+\\.)+${hostParts(host.slice(2))}`) : hostParts(host)
  if (hostRegex === '') return ''
  const inner = `[a-zA-Z][a-zA-Z0-9+.-]*://(?:${hostRegex})(?::[0-9]+)?(?:[/?#]${jsonText})?`
  return jsonField('url', inner)
}

const mcpMapping = (toolName: string): ReadonlyArray<Mapped> | undefined => {
  if (!toolName.startsWith('mcp__')) return undefined
  const rest = toolName.slice('mcp__'.length)
  if (rest === '*' || rest === '') return [{ tool: 'mcp.*', match: '' }]
  const separator = rest.indexOf('__')
  const server = separator === -1 ? rest : rest.slice(0, separator)
  const tool = separator === -1 ? '*' : rest.slice(separator + 2) || '*'
  if (server === '*' || server === '') return [{ tool: 'mcp.*', match: '' }]
  return [{ tool: `mcp.${server}.${tool}`, match: '' }]
}

const parseTool = (text: string): { readonly toolName: string; readonly specifier: string | undefined } | undefined => {
  const trimmed = text.trim()
  const open = trimmed.indexOf('(')
  if (open === -1) return /^[A-Za-z0-9_*.-]+$/u.test(trimmed) ? { toolName: trimmed, specifier: undefined } : undefined
  if (!trimmed.endsWith(')')) return undefined
  const toolName = trimmed.slice(0, open)
  if (!/^[A-Za-z0-9_*.-]+$/u.test(toolName)) return undefined
  return { toolName, specifier: trimmed.slice(open + 1, -1) }
}

const mapEntry = (entry: string, source: RuleSource, places: ClaudePlaces): { readonly rules: ReadonlyArray<Mapped> } | { readonly reason: string } => {
  if (entry.trim() === '') return { reason: 'an empty rule' }
  const parsed = parseTool(entry)
  if (parsed === undefined) return { reason: 'a rule in neither `Tool` nor `Tool(specifier)` form' }
  const { toolName, specifier } = parsed
  const mcp = mcpMapping(toolName)
  if (mcp !== undefined) {
    if (specifier !== undefined && specifier.trim() !== '') return { reason: 'a parameter rule on an MCP tool (`Tool(param:value)`), which is not mapped yet' }
    return { rules: mcp }
  }
  if (toolName === '*') return { rules: [{ tool: '*', match: '' }] }
  if (toolName.includes('*')) return { reason: `a tool-name glob \`${toolName}\`, which is not mapped yet` }
  if (toolName === 'Bash') return { rules: [{ tool: 'shell.run', match: commandPattern(specifier ?? '') }] }
  if (toolName === 'Read') {
    if (specifier === undefined) return { rules: [{ tool: 'fs.read', match: '' }] }
    const match = pathPattern(specifier, source, places)
    return typeof match === 'string' ? { rules: [{ tool: 'fs.read', match }] } : { reason: match.reason }
  }
  if (toolName === 'Edit' || toolName === 'Write') {
    if (specifier === undefined || specifier.trim() === '*' || specifier.trim() === '')
      return {
        rules: [
          { tool: 'fs.edit', match: '' },
          { tool: 'fs.write', match: '' },
          { tool: 'fs.applyPatch', match: '' },
        ],
      }
    const match = pathPattern(specifier, source, places)
    if (typeof match !== 'string') return { reason: match.reason }
    return {
      rules: [
        { tool: 'fs.edit', match },
        { tool: 'fs.write', match },
      ],
    }
  }
  if (toolName === 'Glob') {
    return specifier === undefined || specifier.trim() === '*' || specifier.trim() === ''
      ? { rules: [{ tool: 'fs.glob', match: '' }] }
      : { reason: 'a path specifier on Glob, which Claude Code itself does not match (use Read)' }
  }
  if (toolName === 'Grep') {
    return specifier === undefined || specifier.trim() === '*' || specifier.trim() === ''
      ? { rules: [{ tool: 'fs.grep', match: '' }] }
      : { reason: 'a path specifier on Grep, which Claude Code itself does not match (use Read)' }
  }
  if (toolName === 'WebFetch') {
    if (specifier === undefined || specifier.trim() === '*' || specifier.trim() === '') return { rules: [{ tool: 'web.fetch', match: '' }] }
    if (!specifier.startsWith('domain:')) return { reason: 'a WebFetch specifier without `domain:`' }
    const match = domainPattern(specifier.slice('domain:'.length))
    return typeof match === 'string' ? { rules: [{ tool: 'web.fetch', match }] } : { reason: match.reason }
  }
  if (toolName === 'WebSearch') {
    return specifier === undefined || specifier.trim() === '*'
      ? { rules: [{ tool: 'web.search', match: '' }] }
      : { reason: 'a WebSearch specifier, which has no NOTREcode equivalent' }
  }
  return { reason: `NOTREcode has no tool named \`${toolName}\`` }
}

const labelOf = (source: RuleSource) => (source === 'claude-user' ? 'claude user' : source === 'claude-project' ? 'claude project' : 'claude local')

const ruleName = (label: string, entry: string, tool: string): string => {
  const full = `${label}: ${entry} → ${tool}`
  if (full.length <= 120) return full
  const suffix = `… → ${tool}`
  return `${full.slice(0, Math.max(1, 120 - suffix.length))}${suffix}`.slice(0, 120)
}

/** What one Claude settings file holds: its three rule lists and its `permissions.defaultMode`. */
const parseSettings = (
  text: string,
):
  | {
      readonly ok: true
      readonly allow: ReadonlyArray<string>
      readonly ask: ReadonlyArray<string>
      readonly deny: ReadonlyArray<string>
      readonly defaultMode: string | undefined
    }
  | { readonly ok: false; readonly reason: string } => {
  const decoded = decodeJson(text)
  if (Option.isNone(decoded)) return { ok: false, reason: 'not valid JSON' }
  const document = asObject(decoded.value)
  if (document === undefined) return { ok: false, reason: 'the file does not hold a JSON object' }
  const permissions = asObject(document.permissions)
  if (permissions === undefined) return { ok: true, allow: [], ask: [], deny: [], defaultMode: undefined }
  return {
    ok: true,
    allow: asStrings(permissions.allow),
    ask: asStrings(permissions.ask),
    deny: asStrings(permissions.deny),
    defaultMode: typeof permissions.defaultMode === 'string' ? permissions.defaultMode : undefined,
  }
}

type ClaudeModeMapping = {
  readonly mode: 'ask' | 'auto-edit' | 'auto-review' | 'full-access' | null
  readonly dontAsk: boolean
  readonly pending: string | null
}

/** How a Claude `permissions.defaultMode` maps onto the approval modes. */
export const claudeMode = (defaultMode: string): ClaudeModeMapping => {
  if (defaultMode === 'default' || defaultMode === 'manual') return { mode: 'ask', dontAsk: false, pending: null }
  if (defaultMode === 'acceptEdits') return { mode: 'auto-edit', dontAsk: false, pending: null }
  if (defaultMode === 'bypassPermissions') return { mode: 'full-access', dontAsk: false, pending: null }
  if (defaultMode === 'dontAsk') return { mode: 'ask', dontAsk: true, pending: null }
  if (defaultMode === 'auto') return { mode: 'auto-review', dontAsk: false, pending: null }
  if (defaultMode === 'plan')
    return {
      mode: null,
      dontAsk: false,
      pending: '`plan` is a step of the approval cycle, not a starting mode: enter it with `notre approvals cycle-mode --thread <id>`',
    }
  return { mode: null, dontAsk: false, pending: `unknown Claude Code defaultMode \`${defaultMode}\`` }
}

/** Reading Claude Code's permission files into NOTREcode rules. */
export class ClaudePermissions {
  static readonly mode = claudeMode

  /**
   * Reads the files in precedence order (user, project, local): lists combine, a rule naming no tool NOTREcode has is
   * reported in `unmapped`, and the highest-priority `defaultMode` sets the reported mode and `dontAsk`.
   */
  static readonly read = (input: {
    readonly files: ReadonlyArray<ClaudeSettingsFile>
    readonly places: ClaudePlaces
    readonly skipped?: ReadonlyArray<{ readonly path: string; readonly reason: string }>
  }): ClaudeRead => {
    const rules: Array<ClaudeMappedRule> = []
    const unmapped: Array<UnmappedRule> = []
    const readFiles: Array<string> = []
    const skipped = [...(input.skipped ?? [])]
    let defaultMode: string | undefined
    for (const file of input.files) {
      const parsed = parseSettings(file.text)
      if (!parsed.ok) {
        skipped.push({ path: file.path, reason: parsed.reason })
        continue
      }
      readFiles.push(file.path)
      if (parsed.defaultMode !== undefined) defaultMode = parsed.defaultMode
      for (const effect of ['deny', 'ask', 'allow'] as const) {
        for (const entry of parsed[effect]) {
          // Claude Code skips an unanchored allow glob: it approves nothing.
          if (effect === 'allow' && entry.trim() === '*') {
            unmapped.push({ rule: entry, source: file.path, reason: 'an unanchored allow glob, which Claude Code skips' })
            continue
          }
          const mapped = mapEntry(entry, file.source, input.places)
          if ('reason' in mapped) {
            unmapped.push({ rule: entry, source: file.path, reason: mapped.reason })
            continue
          }
          for (const target of mapped.rules) {
            rules.push({
              name: ruleName(labelOf(file.source), entry, target.tool),
              tool: target.tool,
              match: target.match,
              reason: `Claude Code rule in ${file.path}`,
              enabled: true,
              effect,
              source: file.source,
            })
          }
        }
      }
    }
    return { rules, unmapped, defaultMode, files: readFiles, skipped }
  }
}
