import { Effect, type FileSystem, Option, type Path, Schema } from 'effect'
import { AgentPreset, PresetId, type PresetEntry, type PresetSource, type PresetUnsupported, type ToolPolicy } from './contracts.ts'
import { builtinPresets } from './builtin-presets.ts'

/**
 * The small YAML subset of Claude Code agent front matter (`key: scalar`, inline and indented lists, `|`/`>` blocks).
 * It matches `@notrecode/skills/frontmatter`, kept here so agent-presets stays a leaf plugin without a package
 * dependency on the skills plugin.
 */

type FrontmatterValue = string | boolean | ReadonlyArray<string>

interface ParsedFrontmatter {
  readonly fields: Readonly<Record<string, FrontmatterValue>>
  /** The text after the closing `---`, or the whole text when there is no header. */
  readonly body: string
}

const unquote = (raw: string) => {
  const value = raw.trim()
  const quoted = value.length >= 2 && ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')))
  return quoted ? value.slice(1, -1) : value
}

const scalar = (raw: string): FrontmatterValue => {
  const value = raw.trim()
  if (value === 'true') return true
  if (value === 'false') return false
  if (value.startsWith('[') && value.endsWith(']'))
    return value
      .slice(1, -1)
      .split(',')
      .map(unquote)
      .filter(item => item.length > 0)
  return unquote(value)
}

const parseFrontmatter = (text: string): ParsedFrontmatter => {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized)
  if (match === null) return { fields: {}, body: normalized }
  const fields: Record<string, FrontmatterValue> = {}
  let listKey: string | undefined
  let blockKey: string | undefined
  let block: Array<string> = []
  const closeBlock = () => {
    if (blockKey !== undefined) fields[blockKey] = block.join('\n').trim()
    blockKey = undefined
    block = []
  }
  for (const line of (match[1] ?? '').split('\n')) {
    if (blockKey !== undefined) {
      if (line.startsWith(' ') || line.trim() === '') {
        block.push(line.trim())
        continue
      }
      closeBlock()
    }
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const item = /^\s*-\s+(.*)$/.exec(line)
    if (item !== null && listKey !== undefined) {
      const current = fields[listKey]
      fields[listKey] = [...(Array.isArray(current) ? current : []), unquote(item[1] ?? '')]
      continue
    }
    const entry = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)
    listKey = undefined
    if (entry === null) continue
    const key = entry[1] ?? ''
    const rest = (entry[2] ?? '').trim()
    if (rest === '') {
      listKey = key
      fields[key] = []
      continue
    }
    if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
      blockKey = key
      continue
    }
    fields[key] = scalar(rest)
  }
  closeBlock()
  return { fields, body: normalized.slice(match[0].length) }
}

/** A field as text: a list joins with `, `; a missing or boolean field is `undefined`. */
const textField = (fields: Readonly<Record<string, FrontmatterValue>>, key: string): string | undefined => {
  const value = fields[key]
  if (typeof value === 'string') return value === '' ? undefined : value
  if (Array.isArray(value)) return value.length === 0 ? undefined : value.join(', ')
  return undefined
}

/** A field as a list: `a, b`, `[a, b]` and `- a` lines all give `['a', 'b']`. */
const listField = (fields: Readonly<Record<string, FrontmatterValue>>, key: string): ReadonlyArray<string> | undefined => {
  const value = fields[key]
  if (Array.isArray(value)) return value
  if (typeof value === 'string')
    return value
      .split(',')
      .map(each => each.trim())
      .filter(each => each !== '')
  return undefined
}

/** Claude Code agent front matter: parse once, then read fields as text or as a list. */
export class Frontmatter {
  static readonly parse = parseFrontmatter
  static readonly text = textField
  static readonly list = listField
}

/**
 * Claude Code subagent files (`.claude/agents/*.md`, `~/.claude/agents/*.md`) become agent presets. The front matter is
 * decoded with Effect Schema and mapped onto the preset fields; anything NOTREcode has no equivalent for is reported in
 * `unsupported`, never dropped silently. A preset can only narrow the agent's tools, so `tools` becomes `allow` and
 * `disallowedTools` becomes `deny`; no mapped field can grant more than the agent already has.
 */

/** Claude Code tool names and the NOTREcode operations that do the same. Absent: no equivalent. */
const toolEquivalents: ReadonlyMap<string, string> = new Map([
  ['Read', 'fs.read'],
  ['Write', 'fs.write'],
  ['Edit', 'fs.edit'],
  ['MultiEdit', 'fs.edit'],
  ['Glob', 'fs.glob'],
  ['Grep', 'fs.grep'],
  ['LS', 'fs.glob'],
  ['Bash', 'shell.run'],
  ['BashOutput', 'shell.output'],
  ['KillBash', 'shell.kill'],
  ['KillShell', 'shell.kill'],
  ['Task', 'agent.delegate'],
  ['WebFetch', 'web.fetch'],
  ['WebSearch', 'web.search'],
  ['TodoWrite', 'todos.write'],
])

/** Lower-case letters, digits and `-`, as MCP server names in operation ids need. */
const slug = (text: string, max = 32) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '') || 'server'

/** `mcp__<server>__<tool>` → `mcp.<server>.<tool>`, the operation id an MCP tool is offered under. */
const mcpOperation = (name: string) => {
  const match = /^mcp__(.+?)__(.+)$/.exec(name)
  return match === null ? undefined : `mcp.${slug(match[1] ?? '')}.${match[2] ?? ''}`
}

interface MappedTool {
  readonly operation?: string
  /** The `Bash(...)`-style restriction: mapped to the tool, but the restriction itself has no preset equivalent. */
  readonly specifier?: string
  readonly base: string
}

const mapTool = (raw: string): MappedTool => {
  const name = raw.trim()
  const call = /^([^(]+)\(([\s\S]*)\)$/.exec(name)
  const base = (call?.[1] ?? name).trim()
  const operation = base.startsWith('mcp__') ? mcpOperation(base) : toolEquivalents.get(base)
  return call === null
    ? { base, ...(operation === undefined ? {} : { operation }) }
    : { base, specifier: call[2] ?? '', ...(operation === undefined ? {} : { operation }) }
}

/** Claude Code fields with no preset equivalent and what a person can do instead. */
const extraFields: ReadonlyMap<string, { readonly reason: string; readonly fix: string }> = new Map([
  [
    'skills',
    {
      reason: 'a Claude Code subagent’s preloaded skills have no preset equivalent: NOTREcode attaches a skill to a thread, not to a preset',
      fix: 'Remove skills from this agent and say `/skill <name>` in the thread, or install the skill with skills.add.',
    },
  ],
  [
    'hooks',
    {
      reason: 'per-agent hooks have no preset equivalent: NOTREcode runs hooks from external-hooks or triggers for the installation or project',
      fix: 'Move the hook to `notre hooks` (external-hooks) or a trigger, or remove it from this agent.',
    },
  ],
  [
    'mcpServers',
    {
      reason: 'per-subagent MCP servers have no preset equivalent: NOTREcode configures MCP servers for the installation',
      fix: 'Add the server with `notre mcp add` (or mcp.servers.add), or remove it from this agent.',
    },
  ],
  [
    'memory',
    {
      reason: 'a Claude Code subagent’s own memory directory has no preset equivalent',
      fix: 'Use the preset field `memory: own` in a NOTREcode preset, or remove memory from this agent.',
    },
  ],
  [
    'background',
    {
      reason: 'background subagents are a delegation choice, not a preset field',
      fix: 'Start the agent in the background with agent.delegate, or remove background from this agent.',
    },
  ],
  [
    'isolation',
    {
      reason: 'worktree isolation is a delegation option, not a preset field',
      fix: 'Use agent.delegate with `workspace: isolated`, or remove isolation from this agent.',
    },
  ],
  [
    'effort',
    {
      reason: 'reasoning effort is set on a model route, not on a preset',
      fix: 'Set it with models.route.set, or remove effort from this agent.',
    },
  ],
])

const RawHeader = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.String.check(Schema.isMinLength(1)),
  tools: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  disallowedTools: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  model: Schema.optionalKey(Schema.String),
  permissionMode: Schema.optionalKey(Schema.String),
  maxTurns: Schema.optionalKey(Schema.Union([Schema.Int, Schema.NumberFromString])),
  body: Schema.String.check(Schema.isMinLength(1)),
})
type RawHeader = typeof RawHeader.Type

const decodeHeader = Schema.decodeUnknownEffect(RawHeader)
const textOf = (value: FrontmatterValue | undefined): string => {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.join(', ')
  return String(value)
}
const listOf = (raw: string | ReadonlyArray<string>): ReadonlyArray<string> =>
  typeof raw === 'string' ? (Frontmatter.list({ value: raw }, 'value') ?? []) : raw

const invalid = (file: string, detail: string) =>
  `invalid Claude Code agent file ${file}: ${detail}. Fix the file: the front matter holds name, description, tools, disallowedTools, model, permissionMode and maxTurns, with the role prompt as the Markdown body.`

/**
 * Reads every `.md` file directly under one Claude Code agents folder. One bad file is `skipped` with the file and the
 * fix, never hiding the good files beside it.
 */
const loadClaudeAgents = Effect.fn('claude agents read')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly directory: string
}) {
  const names = (yield* options.fs.readDirectory(options.directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter(
    name => name.endsWith('.md') && !name.startsWith('.'),
  )
  const read = yield* Effect.forEach([...names].sort(), name =>
    Effect.gen(function* () {
      const file = options.path.join(options.directory, name)
      const text = yield* Effect.option(options.fs.readFileString(file))
      if (Option.isNone(text)) return { _tag: 'Skipped' as const, file, reason: `unreadable: check the permissions of ${file}, then run notre presets list` }
      const parsed = Frontmatter.parse(text.value)
      const fields = parsed.fields
      const decoded = yield* Effect.result(
        decodeHeader({
          name: fields['name'],
          description: fields['description'],
          ...(fields['tools'] === undefined ? {} : { tools: fields['tools'] }),
          ...(fields['disallowedTools'] === undefined ? {} : { disallowedTools: fields['disallowedTools'] }),
          ...(fields['model'] === undefined ? {} : { model: fields['model'] }),
          ...(fields['permissionMode'] === undefined ? {} : { permissionMode: fields['permissionMode'] }),
          ...(fields['maxTurns'] === undefined ? {} : { maxTurns: fields['maxTurns'] }),
          body: parsed.body.trim(),
        }),
      )
      if (decoded._tag === 'Failure') return { _tag: 'Skipped' as const, file, reason: invalid(file, decoded.failure.message) }
      const header = decoded.success
      if (header.maxTurns !== undefined && (!Number.isInteger(header.maxTurns) || header.maxTurns < 1 || header.maxTurns > 10_000))
        return { _tag: 'Skipped' as const, file, reason: invalid(file, 'maxTurns must be a whole number between 1 and 10000') }
      const id = Schema.decodeUnknownOption(PresetId)(header.name)
      if (id._tag === 'None')
        return {
          _tag: 'Skipped' as const,
          file,
          reason: invalid(file, `name "${header.name}" is not a preset id: use lowercase letters, digits and hyphens, at most 64 characters`),
        }

      const unsupported: Array<PresetUnsupported> = []
      const report = (field: string, value: string, reason: string, fix: string) => {
        unsupported.push({ field, value, reason, fix })
      }
      const known = new Set(['name', 'description', 'tools', 'disallowedTools', 'model', 'permissionMode', 'maxTurns'])
      for (const key of Object.keys(fields).toSorted()) {
        if (known.has(key)) continue
        const info = extraFields.get(key)
        report(
          key,
          textOf(fields[key]),
          info?.reason ?? `Claude Code field "${key}" has no NOTREcode preset equivalent`,
          info?.fix ?? `Remove ${key} from ${file}, or configure the same thing in the agent's instructions or the plugin that owns it.`,
        )
      }

      const allow: Array<string> = []
      const deny: Array<string> = []
      const mapTools = (raw: string | ReadonlyArray<string>, field: 'tools' | 'disallowedTools') => {
        const list = listOf(raw)
        for (const name of list) {
          const mapped = mapTool(name)
          if (mapped.operation === undefined) {
            report(
              field,
              name,
              `no NOTREcode operation does what Claude Code's ${mapped.base} tool does`,
              `Remove ${name} from ${file}, or assign the operation by hand (notre ops list shows the ids).`,
            )
            continue
          }
          const target = field === 'tools' ? allow : deny
          if (!target.includes(mapped.operation)) target.push(mapped.operation)
          if (mapped.specifier !== undefined)
            report(
              field,
              name,
              `the ${name} restriction cannot be enforced by a preset: the whole ${mapped.operation} tool is ${field === 'tools' ? 'allowed' : 'denied'}`,
              `Keep ${name} and narrow it with a preset call rule, or remove the restriction from ${file}.`,
            )
        }
      }
      if (header.tools !== undefined) mapTools(header.tools, 'tools')
      if (header.disallowedTools !== undefined) mapTools(header.disallowedTools, 'disallowedTools')

      const toolsPresent = header.tools !== undefined || header.disallowedTools !== undefined
      let tools: ToolPolicy | undefined
      if (toolsPresent) {
        tools = {
          ...(header.tools === undefined ? {} : { allow }),
          ...(deny.length === 0 ? {} : { deny }),
        }
      }

      let model: string | undefined
      if (header.model !== undefined) {
        const value = header.model.trim()
        if (value !== '' && value !== 'inherit') {
          if (/^[a-z0-9][a-z0-9_-]*\/.+$/u.test(value)) model = value
          else
            report(
              'model',
              value,
              `"${value}" is a Claude Code model alias, not a NOTREcode provider/model route id`,
              `Use an id from \`notre models list\` in ${file}, or remove model to inherit the agent's model.`,
            )
        }
      }

      let approvals: 'ask' | undefined
      if (header.permissionMode !== undefined) {
        const value = header.permissionMode.trim()
        if (value === 'default') approvals = 'ask'
        else
          report(
            'permissionMode',
            value,
            `a preset can only tighten approvals; NOTREcode has no "${value}" permission mode in a preset`,
            `Use permissionMode: default in ${file} (mapped to approvals: ask) or remove it.`,
          )
      }

      const preset = {
        id: id.value,
        name: header.name,
        description: header.description,
        instructions: header.body,
        ...(model === undefined ? {} : { model }),
        ...(tools === undefined ? {} : { tools }),
        ...(approvals === undefined ? {} : { approvals }),
        ...(header.maxTurns === undefined ? {} : { budget: { maxSteps: header.maxTurns } }),
      } satisfies AgentPreset
      const valid = yield* Effect.result(Schema.decodeUnknownEffect(AgentPreset)(preset))
      if (valid._tag === 'Failure') return { _tag: 'Skipped' as const, file, reason: invalid(file, valid.failure.message) }

      return {
        _tag: 'Loaded' as const,
        file,
        preset: valid.success,
        ...(unsupported.length === 0 ? {} : { unsupported }),
      }
    }),
  )

  return {
    presets: read.flatMap(entry =>
      entry._tag === 'Loaded'
        ? [{ preset: entry.preset, file: entry.file, ...(entry.unsupported === undefined ? {} : { unsupported: entry.unsupported }) }]
        : [],
    ),
    skipped: read.flatMap(entry => (entry._tag === 'Skipped' ? [{ file: entry.file, reason: entry.reason }] : [])),
  }
})

/** Where the file layers live for one call; `project: null` (no project, or not trusted) skips the project layer. */
export interface PresetLocations {
  readonly home: string | null
  readonly project: string | null
  readonly projectTrusted: boolean
  /** Claude Code's home (`~/.claude`, honoring `CLAUDE_CONFIG_DIR`), where `agents/*.md` live; null when unknown. */
  readonly claudeHome?: string | null
}

interface Skipped {
  readonly file: string
  readonly reason: string
}

const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(AgentPreset))

const directoryOf = (path: Path.Path, locations: PresetLocations, where: 'home' | 'project') =>
  where === 'home'
    ? locations.home === null
      ? null
      : path.join(locations.home, 'agents')
    : locations.project === null
      ? null
      : path.join(locations.project, '.notrecode', 'agents')

const claudeDirectoryOf = (path: Path.Path, locations: PresetLocations, where: 'home' | 'project') =>
  where === 'home'
    ? (locations.claudeHome ?? null) === null
      ? null
      : path.join(locations.claudeHome ?? '', 'agents')
    : locations.project === null
      ? null
      : path.join(locations.project, '.claude', 'agents')

const readLayer = Effect.fn('layer read')(function* (options: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly directory: string }) {
  const names = (yield* options.fs.readDirectory(options.directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter(name =>
    name.endsWith('.json'),
  )
  const read = yield* Effect.forEach([...names].sort(), name =>
    Effect.gen(function* () {
      const file = options.path.join(options.directory, name)
      const text = yield* Effect.option(options.fs.readFileString(file))
      if (Option.isNone(text)) return { _tag: 'Skipped' as const, file, reason: 'unreadable: check the file permissions' }
      const decoded = yield* Effect.result(decodeFile(text.value))

      if (decoded._tag === 'Failure')
        return { _tag: 'Skipped' as const, file, reason: `invalid preset: ${decoded.failure.message}. Fix the file, then run notre presets list.` }
      if (`${decoded.success.id}.json` !== name)
        return {
          _tag: 'Skipped' as const,
          file,
          reason: `its id "${decoded.success.id}" does not match the file name: rename the file to ${decoded.success.id}.json`,
        }
      return { _tag: 'Loaded' as const, preset: decoded.success, file }
    }),
  )

  return {
    presets: read.flatMap(entry => (entry._tag === 'Loaded' ? [{ preset: entry.preset, file: entry.file }] : [])),
    skipped: read.flatMap((entry): ReadonlyArray<Skipped> => (entry._tag === 'Skipped' ? [{ file: entry.file, reason: entry.reason }] : [])),
  }
})

/**
 * Every preset by id, the strongest layer winning whole (no field merge: a preset is one role, and half of one from
 * each layer would be a role nobody wrote). A project that is not trusted contributes nothing and says so. The
 * directories it read come back with it, so a caller can tell whether its presets still match.
 */
export const loadCatalog = Effect.fn('catalog load')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly locations: PresetLocations
  readonly config: ReadonlyArray<AgentPreset>
  /** The ids `agentPresets.disabled` hides: they stay listed, marked disabled, and are no longer a choice. */
  readonly disabled: ReadonlyArray<string>
  /** Load Claude Code `.claude/agents/*.md` files as presets. Off by default. */
  readonly claudeAgents?: boolean
}) {
  type LoadedPreset = { readonly preset: AgentPreset; readonly file: string | null; readonly unsupported?: ReadonlyArray<PresetUnsupported> }
  type Layer = { readonly source: PresetSource; readonly presets: ReadonlyArray<LoadedPreset> }
  const files = yield* Effect.forEach(['home', 'project'] as const, where =>
    Effect.gen(function* () {
      const directory = directoryOf(options.path, options.locations, where)
      const claudeDirectory = options.claudeAgents === true ? claudeDirectoryOf(options.path, options.locations, where) : null
      if (where === 'project' && !options.locations.projectTrusted) {
        const skipped: Array<Skipped> = []
        for (const [candidate, what] of [
          [directory, 'presets'],
          [claudeDirectory, 'Claude Code agents'],
        ] as const) {
          if (candidate === null) continue
          const present = yield* options.fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))
          if (present) skipped.push({ file: candidate, reason: `the project is not trusted, so its ${what} do not load: run notre trust grant to load them` })
        }
        return { layer: undefined, skipped, directories: [] }
      }
      const presets: Array<LoadedPreset> = []
      const skipped: Array<Skipped> = []
      const directories: Array<string> = []
      if (directory !== null) {
        const read = yield* readLayer({ fs: options.fs, path: options.path, directory })
        presets.push(...read.presets)
        skipped.push(...read.skipped)
        directories.push(directory)
      }
      if (claudeDirectory !== null) {
        const read = yield* loadClaudeAgents({ fs: options.fs, path: options.path, directory: claudeDirectory })
        for (const entry of read.presets) {
          const earlier = presets.find(candidate => candidate.preset.id === entry.preset.id)
          if (earlier !== undefined) {
            skipped.push({ file: entry.file, reason: `preset ${entry.preset.id} is already defined by ${earlier.file ?? 'another file'}: rename one of them` })
            continue
          }
          presets.push(entry)
        }
        skipped.push(...read.skipped)
        directories.push(claudeDirectory)
      }
      if (presets.length === 0 && skipped.length === 0 && directories.length === 0) return { layer: undefined, skipped, directories }

      return { layer: { source: where, presets } satisfies Layer, skipped, directories }
    }),
  )
  const layers: Array<Layer> = files.flatMap(entry => (entry.layer === undefined ? [] : [entry.layer]))
  const skipped: ReadonlyArray<Skipped> = files.flatMap(entry => entry.skipped)
  layers.push({ source: 'config', presets: options.config.map(preset => ({ preset, file: null })) })
  layers.push({ source: 'builtin', presets: builtinPresets.map(preset => ({ preset, file: null })) })

  /** Call rules with no tool list: checked by the agent loop and the MCP server, never by an external CLI's own tools. */
  const rulesOutsideCli = (preset: AgentPreset): boolean => {
    const tools = preset.tools
    if (tools === undefined || tools === 'inherit') return false

    return (tools.rules?.length ?? 0) > 0 && tools.allow === undefined && (tools.deny?.length ?? 0) === 0
  }
  const byId = new Map<string, PresetEntry>()
  for (const layer of layers)
    for (const { preset, file, unsupported } of layer.presets) {
      const existing = byId.get(preset.id)
      const active = options.disabled.includes(preset.id) ? ('disabled' as const) : ('active' as const)
      if (existing === undefined)
        byId.set(preset.id, {
          ...preset,
          source: layer.source,
          file,
          shadows: [],
          active,
          rulesOutsideCli: rulesOutsideCli(preset),
          ...(unsupported === undefined ? {} : { unsupported }),
        })
      else if (!existing.shadows.includes(layer.source)) byId.set(preset.id, { ...existing, shadows: [...existing.shadows, layer.source] })
    }
  return {
    presets: [...byId.values()].sort((left, right) => left.id.localeCompare(right.id)),
    skipped,
    directories: files.flatMap(entry => entry.directories),
  }
})

/** The file a preset is written to in `where`; `null` when that place does not exist for this call. */
export const fileFor = (options: {
  readonly path: Path.Path
  readonly locations: PresetLocations
  readonly where: 'home' | 'project'
  readonly id: string
}) => {
  const directory = directoryOf(options.path, options.locations, options.where)
  return directory === null ? null : { directory, file: options.path.join(directory, `${options.id}.json`) }
}
