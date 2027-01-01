import type { TriggerSpec } from '@notrecode/runtime-contracts/trigger-spec'
import type { ServerConfig } from '@notrecode/mcp/contracts/servers'
import { maxSkillFileBytes, maxSkillFiles } from '@notrecode/skills/contracts'
import { Frontmatter } from '@notrecode/skills/frontmatter'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { packFormat, packSchema, type PackAgent, type PackDocument, type PackMcpServer, type PackPlugin, type PackSkill, type Unmapped } from './contracts.ts'
import { Store } from './store.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * Reads a Claude Code plugin folder (`.claude-plugin/plugin.json`, `commands/`, `agents/`, `skills/`,
 * `hooks/hooks.json`, `.mcp.json`) as a pack schema 2 document. Every part either maps to a notrecode equivalent or is
 * reported in `unmapped` with the reason and what to do instead: nothing is dropped silently.
 *
 * Format reference: `~/.references/claude-code/plugins/README.md` and the plugin folders of claude-plugins-official.
 */

/** The placeholder Claude Code expands to the plugin's folder; notrecode expands it to where the pack keeps the copy. */
const pluginRootVariable = '${CLAUDE_PLUGIN_ROOT}'

const Json = Schema.fromJsonString(Schema.Json)
const JsonRecord = Schema.Record(Schema.String, Schema.Json)
const isRecord = Schema.is(JsonRecord)
const isStringArray = Schema.is(Schema.Array(Schema.String))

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
])

/** Lower-case letters, digits and `-`, as pack, agent and trigger names need. */
const slug = (text: string, max = 64) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '') || 'unnamed'

const serverName = (text: string) => slug(text, 32)

/** `mcp__plugin_<plugin>_<server>__<tool>` and `mcp__<server>__<tool>` → `mcp.<server>.<tool>`. */
const mcpTool = (name: string, plugin: string) => {
  const match = /^mcp__(.+?)__(.+)$/.exec(name)
  if (match === null) return undefined
  const server = (match[1] ?? '').startsWith(`plugin_${plugin}_`) ? (match[1] ?? '').slice(`plugin_${plugin}_`.length) : (match[1] ?? '')
  return `mcp.${serverName(server)}.${match[2] ?? ''}`
}

const toolOperation = (name: string, plugin: string) => toolEquivalents.get(name) ?? mcpTool(name, plugin)

const PluginJson = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  commands: Schema.optionalKey(Schema.Json),
  agents: Schema.optionalKey(Schema.Json),
  skills: Schema.optionalKey(Schema.Json),
  hooks: Schema.optionalKey(Schema.Json),
  mcpServers: Schema.optionalKey(Schema.Json),
})

/** plugin.json keys that describe the plugin (nothing to install) or that are read above. */
const describedKeys = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'category',
  'commands',
  'agents',
  'skills',
  'hooks',
  'mcpServers',
])

const unmappedKeyReasons: ReadonlyMap<string, { readonly reason: string; readonly hint: string }> = new Map([
  [
    'userConfig',
    {
      reason: 'plugin settings prompted at install time have no pack equivalent',
      hint: 'Set the values the plugin reads by hand (environment variables or secret:ALIAS references).',
    },
  ],
  [
    'outputStyles',
    {
      reason: 'a Claude plugin’s output styles are not imported into a pack yet',
      hint: 'Copy its Markdown style files into .claude/output-styles/ (the output-styles plugin reads them) or into a project’s .claude/output-styles/.',
    },
  ],
  [
    'lspServers',
    {
      reason: 'language servers are configured by the code-intel plugin, not by packs',
      hint: 'Configure them: notre plugins configure code-intel.',
    },
  ],
])

/** Hook events with no trigger source, and why. */
/** Events the external-hooks plugin runs (`@notrecode/external-hooks`), for hooks a trigger cannot replace. */
const externalHookEvents = new Set(['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'SessionStart'])

const hookReasons: ReadonlyMap<string, string> = new Map([
  [
    'PreToolUse',
    'runs before a tool call and may block or rewrite it: in NOTREcode that is an admit or prepare contribution in a plugin, not a trigger (triggers react after the fact)',
  ],
  ['UserPromptSubmit', 'may block or extend a prompt before the model sees it: in NOTREcode that is a prepare contribution on agent.run in a plugin'],
  ['PermissionRequest', 'answers permission prompts: in NOTREcode approvals are guards (approvals.setMode) or an admit contribution'],
  ['SessionStart', 'no trigger source emits a session start (a notrecode thread has no session lifecycle event)'],
  ['SessionEnd', 'no trigger source emits a session end'],
  ['PreCompact', 'no trigger source emits compaction events'],
  ['PostCompact', 'no trigger source emits compaction events'],
  ['Notification', 'no trigger source emits Claude Code notifications; notrecode notifications go to the inbox'],
  ['SubagentStop', 'no trigger source tells subagent turns apart from other agent turns'],
])

interface ClaudePluginRead {
  readonly document: PackDocument
  readonly unmapped: ReadonlyArray<Unmapped>
  readonly warnings: ReadonlyArray<string>
  /** Some mapped part runs a file from the plugin folder, so the folder is copied to `filesRoot` on install. */
  readonly needsFiles: boolean
}

/** `PackAgent` with writable fields, so an absent field stays absent instead of being set to `undefined`. */
type AgentFields = { -readonly [Key in keyof PackAgent]: PackAgent[Key] }

/** `PackDocument` with writable fields, so an absent field stays absent instead of being set to `undefined`. */
type DocumentFields = { -readonly [Key in keyof PackDocument]: PackDocument[Key] }

/** The origin the document records, with writable fields. */
type PackOrigin = NonNullable<PackDocument['origin']>
type OriginFields = { -readonly [Key in keyof PackOrigin]: PackOrigin[Key] }

const isClaudePlugin = Effect.fn('is claude plugin')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (yield* fs.exists(path.join(root, '.claude-plugin', 'plugin.json'))) return true
  for (const each of ['commands', 'agents', 'skills', path.join('hooks', 'hooks.json'), '.mcp.json']) if (yield* fs.exists(path.join(root, each))) return true

  return false
})

/**
 * Reads the plugin at `root`. `filesRoot` is where the plugin folder will live once installed: `${CLAUDE_PLUGIN_ROOT}`
 * in MCP commands and hook commands expands to it. `version` is the version a marketplace entry names, which wins over
 * the one in plugin.json: the market is where a person picks a version.
 */
const readClaudePlugin = (options: { readonly root: string; readonly filesRoot: (pack: string) => string; readonly version?: string | undefined }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = options.root
    const unmapped: Array<Unmapped> = []
    const warnings: Array<string> = []
    let needsFiles = false
    const relative = (file: string) => path.relative(root, file).split(path.sep).join('/')

    const readJson = (file: string) =>
      Effect.flatMap(fs.readFileString(file), text =>
        Schema.decodeUnknownEffect(Json)(text).pipe(
          Effect.mapError(error => Store.failed(`${file} is not valid JSON: ${error.message}`, 'Fix the file, or remove it from the plugin.')),
        ),
      )

    /** The JSON files among `where` that exist, with the path shown in reports. */
    const readJsonFiles = (where: ReadonlyArray<string>) =>
      Effect.map(
        Effect.forEach(where, location =>
          Effect.flatMap(fs.exists(location), found =>
            found ? Effect.map(readJson(location), value => [{ part: relative(location), value }]) : Effect.succeed([]),
          ),
        ),
        found => found.flat(),
      )

    const manifestFile = path.join(root, '.claude-plugin', 'plugin.json')
    const manifestJson: Schema.Json = (yield* fs.exists(manifestFile)) ? yield* readJson(manifestFile) : {}
    const manifest = yield* Schema.decodeUnknownEffect(PluginJson)(manifestJson).pipe(
      Effect.mapError(error => Store.failed(`${manifestFile} is not a Claude Code plugin manifest: ${error.message}`, 'Fix .claude-plugin/plugin.json.')),
    )
    const pluginName = manifest.name ?? path.basename(root)
    const name = slug(pluginName)
    const filesRoot = options.filesRoot(name)
    const expandRoot = (text: string) => {
      if (!text.includes(pluginRootVariable)) return text
      needsFiles = true
      return text.split(pluginRootVariable).join(filesRoot)
    }

    if (isRecord(manifestJson))
      for (const key of Object.keys(manifestJson)
        .filter(key => !describedKeys.has(key))
        .sort()) {
        const known = unmappedKeyReasons.get(key)
        unmapped.push({
          part: `.claude-plugin/plugin.json ${key}`,
          reason: known?.reason ?? 'not a part notrecode packs know',
          hint: known?.hint ?? 'Check what it does in the plugin README and set up an equivalent by hand.',
        })
      }

    /** The paths a manifest field names (a string, a list), else the conventional location. */
    const locations = (value: Schema.Json | undefined, fallback: string) =>
      typeof value === 'string' ? [path.resolve(root, value)] : isStringArray(value) ? value.map(each => path.resolve(root, each)) : [path.join(root, fallback)]

    /** Every `.md` file under the locations, parsed, in name order. */
    const readMarkdown = (where: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const files = (yield* Effect.forEach(where, markdownFiles)).flat()
        return yield* Effect.forEach(files, file => Effect.map(fs.readFileString(file.file), text => ({ ...file, parsed: Frontmatter.parse(text) })), {
          concurrency: 8,
        })
      })

    const markdownFiles = (location: string) =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(location))) return []
        if ((yield* fs.stat(location)).type === 'File') return location.endsWith('.md') ? [{ file: location, name: path.basename(location, '.md') }] : []
        const entries = (yield* fs.readDirectory(location, { recursive: true })).map(each => each.split(path.sep).join('/')).sort()

        return entries
          .filter(entry => entry.endsWith('.md'))
          .map(entry => ({ file: path.join(location, entry), name: entry.slice(0, -3).split('/').join(':') }))
      })

    // Commands → prompts in the prompt library.
    const prompts: Array<{ readonly title: string; readonly text: string }> = []
    const commandLocations = isRecord(manifest.commands) ? [] : locations(manifest.commands, 'commands')
    const commandFiles = yield* readMarkdown(commandLocations)
    for (const command of commandFiles) {
      const parsed = command.parsed
      const description = Frontmatter.text(parsed.fields, 'description')
      const body = parsed.body.trim()
      if (body === '') {
        unmapped.push({ part: relative(command.file), reason: 'the command has no body', hint: 'Nothing to save as a prompt.' })
        continue
      }
      prompts.push({ title: `/${command.name}${description === undefined ? '' : ` — ${description}`}`.slice(0, 100).trim(), text: body.slice(0, 20_000) })
      for (const key of ['allowed-tools', 'model'])
        if (parsed.fields[key] !== undefined)
          unmapped.push({
            part: `${relative(command.file)} ${key}`,
            reason: key === 'model' ? 'a saved prompt runs with the agent you send it to' : 'a saved prompt carries no tool permissions',
            hint: 'Send the prompt to an agent with that model and those tools (the pack can define one).',
          })
    }
    if (isRecord(manifest.commands))
      unmapped.push({ part: '.claude-plugin/plugin.json commands', reason: 'inline command objects are not read', hint: 'Move the commands to commands/*.md.' })

    // Agents → named agents of the agent loop.
    const agents: Array<PackAgent> = []
    for (const file of yield* readMarkdown(locations(manifest.agents, 'agents'))) {
      const parsed = file.parsed
      const id = slug(Frontmatter.text(parsed.fields, 'name') ?? file.name)
      const tools = Frontmatter.list(parsed.fields, 'tools')
      const mapped = tools?.map(tool => ({ tool, operation: toolOperation(tool, name) }))
      const missing = (mapped ?? []).filter(each => each.operation === undefined).map(each => each.tool)
      if (missing.length > 0)
        unmapped.push({
          part: `${relative(file.file)} tools: ${missing.join(', ')}`,
          reason: 'no notrecode operation does what these tools do',
          hint: `Add operations to the agent's tools by hand (notre agents show ${id}; tools.search finds candidates).`,
        })
      const model = Frontmatter.text(parsed.fields, 'model')
      const modelId = model !== undefined && /^[a-z0-9][a-z0-9_-]*\/.+$/.test(model) ? model : undefined
      if (model !== undefined && modelId === undefined && model !== 'inherit')
        unmapped.push({
          part: `${relative(file.file)} model: ${model}`,
          reason: 'a Claude Code model alias, not a provider/model id; the agent uses the default model',
          hint: `Set one in plugins.builtin.agent-loop.config.agents (id ${id}), e.g. "anthropic/claude-sonnet-5-6".`,
        })
      const description = Frontmatter.text(parsed.fields, 'description')
      const operations = [...new Set((mapped ?? []).flatMap(each => (each.operation === undefined ? [] : [each.operation])))]
      const agent: AgentFields = { id, systemPrompt: parsed.body.trim() }
      if (description !== undefined) agent.description = description
      if (modelId !== undefined) agent.model = modelId
      if (tools !== undefined) agent.tools = operations
      agents.push(agent)
    }

    // Skills → skill folders.
    const skillFolders = (yield* Effect.forEach(locations(manifest.skills, 'skills'), location =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(location)) || (yield* fs.stat(location)).type !== 'Directory') return []
        if (yield* fs.exists(path.join(location, 'SKILL.md'))) return [location]
        const children = (yield* fs.readDirectory(location)).sort().map(each => path.join(location, each))
        const present = yield* Effect.forEach(children, child => Effect.map(fs.exists(path.join(child, 'SKILL.md')), found => (found ? [child] : [])))

        return present.flat()
      }),
    )).flat()
    const skillReads = yield* Effect.forEach(skillFolders, folder =>
      Effect.gen(function* () {
        const parsed = Frontmatter.parse(yield* fs.readFileString(path.join(folder, 'SKILL.md')))
        const listed = yield* Store.listFiles(folder)
        const contents = yield* Effect.forEach(listed, file => Effect.map(fs.readFile(path.join(folder, file)), bytes => ({ file, bytes })), { concurrency: 8 })

        return { folder, parsed, contents }
      }),
    )
    const skills: Array<PackSkill> = skillReads.map(read => {
      const files: Record<string, string> = {}
      for (const { file, bytes } of read.contents) {
        const binary = bytes.includes(0)
        if (binary || bytes.length > maxSkillFileBytes || Object.keys(files).length >= maxSkillFiles) {
          unmapped.push({
            part: `${relative(path.join(read.folder, file))}`,
            reason: binary
              ? 'a binary file; skills carry text files'
              : bytes.length > maxSkillFileBytes
                ? 'larger than a skill file may be (256 KiB)'
                : `past ${maxSkillFiles} files`,
            hint: 'Copy it next to the installed skill by hand if the skill needs it.',
          })
          continue
        }
        files[file] = new TextDecoder().decode(bytes)
      }
      return { name: slug(Frontmatter.text(read.parsed.fields, 'name') ?? path.basename(read.folder)), files }
    })

    // .mcp.json → MCP servers, with credentials as secret references.
    const mcpServers: Array<PackMcpServer> = []
    const mcpSources: Array<{ readonly part: string; readonly value: Schema.Json }> = []
    if (isRecord(manifest.mcpServers)) mcpSources.push({ part: '.claude-plugin/plugin.json mcpServers', value: manifest.mcpServers })
    else mcpSources.push(...(yield* readJsonFiles(locations(manifest.mcpServers, '.mcp.json'))))
    for (const source of mcpSources) {
      const record = isRecord(source.value) && isRecord(source.value['mcpServers']) ? source.value['mcpServers'] : source.value
      if (!isRecord(record)) continue
      for (const [rawName, raw] of Object.entries(record)) {
        const mapped = mapMcpServer({ name: serverName(rawName), raw, part: `${source.part} ${rawName}`, expandRoot })
        unmapped.push(...mapped.unmapped)
        if (mapped.server !== undefined) mcpServers.push(mapped.server)
      }
    }

    // hooks/hooks.json → triggers, where a trigger source sees the same event; the hooks a trigger cannot replace (before a
    // tool call, a prompt, a session start, every tool) run unmodified through the external-hooks plugin, once a person approves each.
    const triggers: Array<TriggerSpec> = []
    const externalHooks: Record<string, Array<{ readonly matcher?: string; readonly hooks: ReadonlyArray<Schema.Json> }>> = {}
    const toExternal = (event: string, matcher: string, command: string, timeout: unknown) => {
      const expanded = expandRoot(command)
      const handler = typeof timeout === 'number' ? { type: 'command', command: expanded, timeout } : { type: 'command', command: expanded }
      const group = matcher === '' ? { hooks: [handler] } : { matcher, hooks: [handler] }
      externalHooks[event] = [...(externalHooks[event] ?? []), group]
    }
    const hookSources: Array<{ readonly part: string; readonly value: Schema.Json }> = []
    if (isRecord(manifest.hooks)) hookSources.push({ part: '.claude-plugin/plugin.json hooks', value: manifest.hooks })
    else hookSources.push(...(yield* readJsonFiles(locations(manifest.hooks, path.join('hooks', 'hooks.json')))))
    for (const source of hookSources) {
      const events = isRecord(source.value) ? source.value['hooks'] : undefined
      if (!isRecord(events)) {
        unmapped.push({
          part: source.part,
          reason: 'not the Claude Code hooks format (no "hooks" object of events): its handlers are code loaded by the host',
          hint: 'Port it as a notrecode plugin (contribute(op).admit / around / observe), or read its README for what it guards.',
        })
        continue
      }
      for (const [event, groups] of Object.entries(events)) {
        const handlers = (Array.isArray(groups) ? groups : []).flatMap(group => {
          if (!isRecord(group)) return []
          const matcher = typeof group['matcher'] === 'string' ? group['matcher'] : ''
          const hooks = Array.isArray(group['hooks']) ? group['hooks'] : []
          return hooks.flatMap(hook => (isRecord(hook) ? [{ matcher, hook }] : []))
        })
        handlers.forEach((handler, index) => {
          const part = `${source.part} ${event}${handler.matcher === '' ? '' : ` (${handler.matcher})`}`
          const command = handler.hook['command']
          if (handler.hook['type'] !== 'command' || typeof command !== 'string') {
            unmapped.push({
              part,
              reason: `a "${String(handler.hook['type'])}" hook asks a model or runs inside Claude Code; triggers run commands and operations`,
              hint: 'Recreate it as a trigger whose action wakes an agent (notre wake …).',
            })
            return
          }
          const timeout = handler.hook['timeout']
          const action = {
            _tag: 'Invoke' as const,
            operation: 'shell.run',
            input: typeof timeout === 'number' ? { command: expandRoot(command), timeoutMs: Math.round(timeout * 1000) } : { command: expandRoot(command) },
          }
          const named = (suffix: string) => `${pluginName} ${event} hook ${index + 1}${suffix}`.slice(0, 120)
          if (event === 'Stop') {
            triggers.push({ name: named(''), source: { type: 'run', config: { kind: 'agent.turn' } }, action, enabled: false })
            return
          }
          if (event === 'PostToolUse') {
            const tools = handler.matcher.split('|').map(each => each.trim())
            if (handler.matcher === '' || handler.matcher === '*' || tools.some(tool => /[^\w]/.test(tool))) {
              toExternal(event, handler.matcher, command, timeout)
              return
            }
            for (const tool of tools) {
              const operation = toolOperation(tool, name)
              if (operation === undefined) {
                unmapped.push({
                  part: `${part} ${tool}`,
                  reason: 'no notrecode operation does what this tool does',
                  hint: 'Pick the operation to watch by hand.',
                })
                continue
              }
              triggers.push({
                name: named(` ${operation}`),
                source: { type: 'operation', config: { operation, outcome: 'succeeded' } },
                action,
                enabled: false,
              })
            }
            return
          }
          if (externalHookEvents.has(event)) {
            toExternal(event, handler.matcher, command, timeout)
            return
          }
          unmapped.push({
            part,
            reason: hookReasons.get(event) ?? 'no trigger source emits this event',
            hint: 'Port it as a notrecode plugin contribution, or a trigger on the closest source (notre triggers sources lists them).',
          })
        })
      }
    }
    if (triggers.length > 0)
      warnings.push(
        `${TextKit.plural({ count: triggers.length, one: 'hook' })} became disabled triggers running shell.run without Claude Code's JSON input on stdin: review each (notre triggers show <id>), then enable it (notre triggers enable <id>).`,
      )

    const extras = yield* Effect.forEach(['.lsp.json', 'output-styles'], extra =>
      Effect.map(fs.exists(path.join(root, extra)), found => (found ? [extra] : [])),
    )
    for (const extra of extras.flat())
      unmapped.push({
        part: extra,
        reason:
          extra === '.lsp.json'
            ? 'language servers are configured by the code-intel plugin, not by packs'
            : 'a Claude plugin’s output styles are not imported into a pack yet',
        hint:
          extra === '.lsp.json'
            ? 'Configure them: notre plugins configure code-intel.'
            : 'Copy its Markdown style files into .claude/output-styles/ (the output-styles plugin reads them) or into a project’s .claude/output-styles/.',
      })

    const readmeFile = path.join(root, 'README.md')
    const readme = (yield* fs.exists(readmeFile)) ? (yield* fs.readFileString(readmeFile)).slice(0, 64 * 1024) : undefined

    const externalCount = Object.values(externalHooks).reduce((count, groups) => count + groups.length, 0)
    if (externalCount > 0)
      warnings.push(
        `${TextKit.plural({ count: externalCount, one: 'hook' })} run unmodified through the external-hooks plugin, each once a person approves it: notre hooks list, then notre hooks approve <id>.`,
      )
    const plugins: Array<PackPlugin> = [
      ...(prompts.length > 0 ? [{ id: 'prompt-stash' }] : []),
      ...(externalCount > 0 ? [{ id: 'external-hooks', config: { hooks: externalHooks } }] : []),
    ]
    const version = options.version ?? manifest.version
    const origin: OriginFields = { kind: 'claude-code', name: pluginName }
    if (version !== undefined) origin.version = version
    const document: DocumentFields = {
      format: packFormat,
      schema: packSchema,
      name,
      description: manifest.description ?? `Claude Code plugin ${pluginName}`,
      plugins,
      agents,
      skills,
      triggers,
      mcpServers,
      prompts,
      origin,
    }
    if (version !== undefined) document.version = version
    if (readme !== undefined) document.readme = readme
    const result: ClaudePluginRead = { document, unmapped, warnings, needsFiles }
    return result
  }).pipe(Store.orFail('Check that the folder is a readable Claude Code plugin (.claude-plugin/plugin.json, commands/, agents/, skills/, hooks/, .mcp.json).'))

const credentialKey = /token|key|secret|password|passwd|auth|credential|cookie|session/i

/** `${VAR}` / `${VAR:-default}` → `secret:VAR`; a literal stays unless its name looks like a credential. */
const mapValues = (options: { readonly values: Schema.Json | undefined; readonly part: string; readonly unmapped: Array<Unmapped> }) => {
  if (!isRecord(options.values)) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(options.values)) {
    if (typeof value !== 'string') continue
    const reference = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}$/.exec(value)
    if (reference !== null) {
      out[key] = `secret:${reference[1] ?? key}`
      continue
    }
    if (value.includes('${')) {
      options.unmapped.push({
        part: `${options.part} ${key}`,
        reason: 'a value with an embedded ${VAR}: notrecode resolves whole secret:ALIAS values only',
        hint: `Put the whole value in a secret (NOTRECODE_SECRET_${key.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}) and set ${key} to secret:${key.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}.`,
      })
      continue
    }
    if (credentialKey.test(key)) {
      options.unmapped.push({
        part: `${options.part} ${key}`,
        reason: 'a literal credential: packs carry secret references only, so it was not imported',
        hint: `Store it as a secret and reference it: ${key}=secret:<ALIAS> (notre mcp add).`,
      })
      continue
    }
    out[key] = value
  }
  return out
}

/** What one entry of `.mcp.json` mapped to, and the parts that could not be carried over. */
interface McpServerMapping {
  readonly server: PackMcpServer | undefined
  readonly unmapped: ReadonlyArray<Unmapped>
}

type Transport = ServerConfig['transport']
type StdioTransport = Extract<Transport, { readonly _tag: 'Stdio' }>
type HttpTransport = Extract<Transport, { readonly _tag: 'Http' }>

/** A stdio transport with writable fields, so `args`, `env` and `cwd` are set only when present. */
type StdioFields = { -readonly [Key in keyof StdioTransport]: StdioTransport[Key] }

/** An HTTP transport with writable fields, so `headers` is set only when present. */
type HttpFields = { -readonly [Key in keyof HttpTransport]: HttpTransport[Key] }

const mapMcpServer = (options: {
  readonly name: string
  readonly raw: Schema.Json
  readonly part: string
  readonly expandRoot: (text: string) => string
}): McpServerMapping => {
  const unmapped: Array<Unmapped> = []
  const raw = options.raw
  if (!isRecord(raw)) return { server: undefined, unmapped: [{ part: options.part, reason: 'not a server object', hint: 'Fix .mcp.json.' }] }
  const type = typeof raw['type'] === 'string' ? raw['type'] : typeof raw['url'] === 'string' ? 'http' : 'stdio'
  if (type === 'sse' || type === 'ws')
    return {
      server: undefined,
      unmapped: [
        {
          part: options.part,
          reason: `the ${type} transport: notrecode connects over stdio or streamable HTTP`,
          hint: 'If the server also serves streamable HTTP, add it with notre mcp add <name> --url <url>.',
        },
      ],
    }
  const transport: StdioTransport | HttpTransport | undefined = (() => {
    if (type === 'http' && typeof raw['url'] === 'string') {
      const headers = mapValues({ values: raw['headers'], part: options.part, unmapped })
      const http: HttpFields = { _tag: 'Http', url: raw['url'] }
      if (headers !== undefined) http.headers = headers
      return http
    }
    if (typeof raw['command'] !== 'string') return undefined
    const args = isStringArray(raw['args']) ? raw['args'].map(options.expandRoot) : undefined
    const env = mapValues({ values: raw['env'], part: options.part, unmapped })
    const cwd = typeof raw['cwd'] === 'string' ? options.expandRoot(raw['cwd']) : undefined
    const stdio: StdioFields = { _tag: 'Stdio', command: options.expandRoot(raw['command']) }
    if (args !== undefined) stdio.args = args
    if (env !== undefined) stdio.env = env
    if (cwd !== undefined) stdio.cwd = cwd
    return stdio
  })()
  if (transport === undefined)
    return { server: undefined, unmapped: [...unmapped, { part: options.part, reason: 'neither a command nor a URL', hint: 'Fix .mcp.json.' }] }
  return { server: { name: options.name, transport }, unmapped }
}

/** A marketplace entry's source, as the plugin manager's source syntax (`github:owner/repo#ref`, a git URL) or a folder. */
const MarketplaceEntry = Schema.Struct({
  name: Schema.String,
  source: Schema.Json,
  description: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
})

const Marketplace = Schema.Struct({
  name: Schema.String,
  plugins: Schema.Array(MarketplaceEntry),
  metadata: Schema.optionalKey(Schema.Struct({ pluginRoot: Schema.optionalKey(Schema.String) })),
})
type Marketplace = typeof Marketplace.Type

/** Where a marketplace entry's plugin lives: a folder relative to the marketplace root, or a git/npm source to fetch. */
type EntryLocation =
  | { readonly kind: 'folder'; readonly folder: string }
  | { readonly kind: 'fetch'; readonly source: string; readonly path: string | undefined }

const entrySource = (options: {
  readonly marketplace: Marketplace
  readonly entry: typeof MarketplaceEntry.Type
  readonly root: string
  readonly join: (...parts: ReadonlyArray<string>) => string
}): Option.Option<EntryLocation> => {
  const source = options.entry.source
  if (typeof source === 'string') {
    const base = source.startsWith('./') || source.startsWith('../') ? '' : (options.marketplace.metadata?.pluginRoot ?? '')
    return Option.some<EntryLocation>({ kind: 'folder', folder: options.join(options.root, base, source) })
  }
  if (!isRecord(source)) return Option.none()
  const ref = typeof source['ref'] === 'string' ? `#${source['ref']}` : ''
  const subpath = typeof source['path'] === 'string' ? source['path'] : undefined
  const kind = source['source']
  if (kind === 'github' && typeof source['repo'] === 'string')
    return Option.some<EntryLocation>({ kind: 'fetch', source: `github:${source['repo']}${ref}`, path: subpath })
  if ((kind === 'url' || kind === 'git' || kind === 'git-subdir') && typeof source['url'] === 'string')
    return Option.some<EntryLocation>({ kind: 'fetch', source: `git+${source['url']}${ref}`, path: subpath })
  if (kind === 'npm' && typeof source['package'] === 'string')
    return Option.some<EntryLocation>({ kind: 'fetch', source: `npm:${source['package']}`, path: undefined })
  return Option.none()
}

/** Claude Code plugins and marketplaces read as packs. */
export class ClaudeCode {
  static readonly slug = slug
  static readonly isPlugin = isClaudePlugin
  static readonly read = readClaudePlugin
  static readonly Marketplace = Marketplace
  static readonly entrySource = entrySource
}
