import { type BuiltinPlugin, InstallationConfigFile, runtimeSettings } from '@notrecode/runtime'
import { ApprovalPreset, approvalPresetDefaults } from '@notrecode/runtime-contracts/approvals'
import { TuiLook } from '@notrecode/runtime-contracts/cli-settings'
import { SettingText } from '@notrecode/runtime-contracts/settings'
import { StatusLineSetting, TerminalTitleSetting } from '@notrecode/runtime-contracts/status-line'
import { settingFallbackKey, settingKindKey, settingRequiresKey, settingSourceKey, settingUnitKey } from '@notrecode/runtime/schemas'
import { Schema } from 'effect'
import type { ConfigScope, PluginSettings, SettingInfo } from './contracts.ts'

type JsonSchema = { readonly [key: string]: Schema.Json }

/**
 * How the layers of one setting combine, mirroring `mergeConfig` in `@notrecode/runtime`:
 * `override` (the strongest layer wins), `stricter` (the strictest approval mode wins), `concat` (directories add up),
 * `builtin-config` (a profile changes the fields it names over the installation; a project's `config` object replaces both whole).
 */
/** `installation-first`: the person's own file wins over what a repository suggests (`profile.default`). */
type MergeRule = 'override' | 'stricter' | 'concat' | 'builtin-config' | 'installation-first'

export interface SettingDefinition {
  readonly info: SettingInfo
  readonly merge: MergeRule
  /** The page's views read it, its value only: the plugin declared it in its `pageSettings` (`config.values`). */
  readonly page?: boolean
  /** Only a person changes it: it decides what a person is asked. */
  readonly person: boolean
  /** How an agent asks a person for the change instead, when there is a card for it. */
  readonly personAsk?: string | undefined
  /** Reads the environment variable named in `info.env` into a value; `undefined` leaves the files in charge. */
  readonly fromEnv?: (raw: string) => Schema.Json | undefined
}

export interface SettingsRegistry {
  /** Every plugin with its settings. Reading it, or `settings`, turns every plugin's config Schema into JSON Schema. */
  readonly plugins: ReadonlyArray<PluginSettings>
  readonly settings: ReadonlyArray<SettingDefinition>
  /** One setting by its full key: only the plugin the key names has its Schema turned into JSON Schema. */
  readonly find: (key: string) => SettingDefinition | undefined
  /** The environment variables that set a value; only the runtime's own settings have one. */
  readonly environment: ReadonlyArray<string>
  /** Built-in config Schemas by plugin id, for validating `plugins.builtin.<id>.config`. */
  readonly builtinSchemas: ReadonlyMap<string, Schema.Codec<unknown, unknown>>
  /** Built-ins' checks on a written config value beyond its Schema (`BuiltinPlugin.writeProblems`), by plugin id. */
  readonly builtinWriteProblems: ReadonlyMap<string, NonNullable<BuiltinPlugin['writeProblems']>>
  readonly builtins: ReadonlyArray<{ readonly id: string; readonly enabledByDefault: boolean; readonly people: boolean }>
}

const both: ReadonlyArray<ConfigScope> = ['installation', 'project']
const installationOnly: ReadonlyArray<ConfigScope> = ['installation']

const JsonSchemaRecord = Schema.Record(Schema.String, Schema.Json)

/** The annotation a record names its entries' regions with (`web.regions`): the settings form's cards read it. */
const settingRegionsKey = 'x-regions'

// oxlint-disable-next-line notrecode/no-module-state -- a cache keyed by the Schema itself: a reloaded copy converts again and loses nothing.
const convertedSchemas = new WeakMap<Schema.Top, JsonSchema>()

/**
 * `Schema.toJsonSchemaDocument` output as plain JSON, so it can travel in an operation's output. Converted once per
 * Schema: a config change builds the regisretry over the same Schemas.
 */
const jsonSchemaOf = (schema: Schema.Top): JsonSchema => {
  const known = convertedSchemas.get(schema)
  if (known !== undefined) return known
  const converted = convertSchema(schema)
  convertedSchemas.set(schema, converted)
  return converted
}

const convertSchema = (schema: Schema.Top): JsonSchema =>
  Schema.decodeUnknownSync(JsonSchemaRecord)(
    Schema.toJsonSchemaDocument(schema, {
      // The keys the settings form reads: a number's unit, a list's known ids, a record's own regions (`web.regions`), and
      // the kind, requires and fallback a value declares.
      includeAnnotationKey: key =>
        key === settingUnitKey ||
        key === settingSourceKey ||
        key === settingKindKey ||
        key === settingRequiresKey ||
        key === settingFallbackKey ||
        key === settingRegionsKey,
    }).schema,
  )

const isObject = (value: Schema.Json | undefined): value is JsonSchema => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The JSON Schema of a nested key, following `properties`; an `anyOf` (a nullable key) is kept whole. */
const schemaAt = (root: JsonSchema, path: ReadonlyArray<string>): JsonSchema =>
  path.reduce<JsonSchema>((schema, segment) => {
    const properties = schema['properties']
    if (isObject(properties)) {
      const next = properties[segment]
      if (isObject(next)) return next
    }
    const additional = schema['additionalProperties']
    return isObject(additional) ? additional : {}
  }, root)

interface CoreSetting {
  readonly path: ReadonlyArray<string>
  readonly description: string
  readonly default?: Schema.Json
  readonly scopes?: ReadonlyArray<ConfigScope>
  /** A project may set it, but it describes this machine (loading, paths, which profile): a write without a scope stays in the installation. */
  readonly machine?: boolean
  readonly merge?: MergeRule
  readonly secret?: boolean
  readonly env?: { readonly name: string; readonly read: (raw: string) => Schema.Json | undefined }
  /** Replaces the JSON Schema derived from the file Schema (an enum in a meaningful order). */
  readonly jsonSchema?: JsonSchema
}

/** The runtime's own settings (`packages/runtime/README.md`, Configuration). How each applies comes from `runtimeSettings`. */
const coreSettings: ReadonlyArray<CoreSetting> = [
  {
    path: ['plugins', 'load'],
    description: 'Hot plugin loading: watch the plugin folders, load them once, or never.',
    default: 'watch',
    scopes: both,
    machine: true,
  },
  {
    path: ['plugins', 'directories'],
    description: "Extra plugin folders, relative to the file's base. The installation's and the project's add up.",
    default: [],
    scopes: both,
    machine: true,
    merge: 'concat',
  },
  {
    path: ['plugins', 'imports'],
    description:
      'What one plugin version is made of: its own file (`file`, the default) or the file together with everything it imports (`closure`), which reloads a plugin when a helper file it imports changes. `closure` loads plugin files through Vite, so it needs a NOTREcode checkout.',
    default: 'file',
    scopes: both,
    machine: true,
    jsonSchema: { type: 'string', enum: ['file', 'closure'] },
  },
  {
    path: ['plugins', 'probation'],
    description: 'A new plugin version that throws this many defects within the window is reverted automatically; null turns probation off.',
    default: { windowSeconds: 120, maxDefects: 3 },
  },
  {
    path: ['approvals', 'mode'],
    description:
      'When agents ask before acting: ask, auto-edit, auto-review (decide.ask reviews each call ask would park), or full-access. The stricter of all layers wins, so a project cannot loosen it.',
    default: 'ask',
    // Strictest first; `full-auto` is the old name of `full-access`, kept last.
    jsonSchema: { type: 'string', enum: ['ask', 'auto-edit', 'auto-review', 'full-access', 'full-auto'] },
    scopes: both,
    merge: 'stricter',
  },
  {
    path: ['approvals', 'cycle'],
    description:
      'The ordered modes and steps Shift+Tab and `/permissions` cycle through: `ask`, `auto-edit`, `auto-review`, `plan`, `full-access`. `auto-review` joins only while `approvals.autoReview.enabled` is true, and `plan` only while agent-plan contributes it. Default: ask, auto-edit, auto-review, plan.',
    default: ['ask', 'auto-edit', 'auto-review', 'plan'],
    jsonSchema: { type: 'array', items: { type: 'string' } },
    scopes: installationOnly,
  },
  {
    path: ['approvals', 'cycleFullAccess'],
    description: 'When `full-access` joins the cycle: `started-with` (default) only if the session started in it, `always`, or `never`.',
    default: 'started-with',
    jsonSchema: { type: 'string', enum: ['started-with', 'always', 'never'] },
    scopes: installationOnly,
  },
  {
    path: ['approvals', 'autoReview', 'enabled'],
    description:
      'Let `auto-review` review calls through `decide.ask` instead of asking a person: a pass runs the call, a fail records the denial in the thread and refuses it. Off by default; `auto-review` joins the cycle only while this is on.',
    default: false,
    jsonSchema: { type: 'boolean' },
    scopes: installationOnly,
  },
  {
    path: ['approvals', 'presets'],
    description:
      'Named permission presets as data: each has an id, a label, a description, a Codex sandbox mode (read-only, workspace-write, danger-full-access), an approval policy (untrusted, on-request, never) and the NOTREcode approval mode it applies (ask, auto-edit, auto-review, full-access). `/permissions` lists them and `approvals.setPreset` switches to one. Default: Read Only, Auto and Full Access.',
    default: [...approvalPresetDefaults],
    jsonSchema: jsonSchemaOf(Schema.Array(ApprovalPreset)),
    scopes: installationOnly,
  },
  {
    path: ['approvals', 'onlyReads'],
    description:
      'The thread only reads: its agent answers from what it can read, and every change it tries is refused, whatever the permission request mode. Its subagents and side chats, at any depth, only read as long as it does, also those already running; a command already running finishes, and a Claude or Codex turn already running keeps its own tools until it ends; the thread says so and offers to stop it. A fork of the thread only reads too. Only a person changes it.',
    default: false,
    jsonSchema: { type: 'boolean' },
    // A thread's own: an installation or a project where nothing can write is what `approvals.mode ask` is for.
    scopes: [],
  },
  {
    path: ['profile', 'default'],
    description:
      'The profile laid over the installation (`notre profiles list`): minimal, full, team or a named one. `--profile` and NOTRECODE_PROFILE win for one invocation; a repository may only suggest one.',
    scopes: both,
    machine: true,
    merge: 'installation-first',
    env: { name: 'NOTRECODE_PROFILE', read: raw => (raw === '' ? undefined : raw) },
  },
  {
    path: ['profile', 'projects'],
    description: 'The profile this installation uses in a given project: absolute project path → profile name (`notre profiles use <name> --this-project`).',
    default: {},
  },
  {
    path: ['participant'],
    description: 'The identity local calls run as: who threads, messages and notes are attributed to.',
    default: { id: 'local', kind: 'human' },
  },
  {
    path: ['trust', 'default'],
    description: "Whether a project's .notrecode/ loads before a human grants trust: ask (default) or trusted.",
    default: 'ask',
    env: { name: 'NOTRECODE_TRUST_ALL', read: raw => (raw === '1' || raw === 'true' ? 'trusted' : undefined) },
  },
  { path: ['trust', 'reaskOnChange'], description: 'Ask again when the trusted project changed its config, hooks or plugin files.', default: true },
  {
    path: ['cli', 'defaultInterface'],
    description: 'What bare `notre` opens on a terminal: the line REPL (repl) or the full-screen terminal UI (tui). `notre repl` and `notre tui` open either.',
    default: 'repl',
  },
  {
    path: ['cli', 'barePrompt'],
    description:
      'What words after `notre` mean when they name no command: explicit (default) refuses them as an unknown command, with the forms that do start a turn (`notre -p "<prompt>"`, `notre chat "<prompt>"`, `notre repl`); chat opens the REPL with the prompt as its first message. Bare `notre` opens the REPL/TUI either way.',
    default: 'explicit',
    jsonSchema: { type: 'string', enum: ['explicit', 'chat'] },
  },
  {
    path: ['cli', 'aliases'],
    description:
      'Letters typed in place of a command word: {"s": "inbox"} makes `notre s` run `notre inbox`, {"threads.l": "threads list"} reaches a verb inside a group as `notre t l`, and a value may be an operation id ({"i": "inbox.list"}), which is how a letter two plugins claimed is settled. A key that does not fit its command is refused with the spelling that would; `notre guide commands` lists the effective table.',
    default: {},
  },
  {
    path: ['tui', 'mouse'],
    description:
      'Mouse in `notre tui`: clicks and the wheel (on) or none (off). With it on, shift+drag selects text in most terminals. `--mouse` / `--no-mouse` override it.',
    default: true,
  },
  {
    path: ['tui', 'statusLine'],
    description:
      'The TUI and REPL status line: ordered item ids (model, effort, approval, folder, branch, context-used, tokens, thread-name, status, place, mode, pairing, notice, or a plugin status item id) and an optional shell command run with the session JSON on stdin whose first line is the line. Unset shows the default items and every plugin status item.',
    jsonSchema: jsonSchemaOf(StatusLineSetting),
  },
  {
    path: ['tui', 'terminalTitle'],
    description:
      'The TUI terminal title (OSC 0): ordered item ids (activity, thread-name, project-name, current-dir, model, git-branch, status). Unset or an empty list leaves the terminal title alone (off by default).',
    jsonSchema: jsonSchemaOf(TerminalTitleSetting),
  },
  {
    path: ['tui', 'look'],
    description:
      'How `notre tui` draws: frame (panes in boxes, or one column with the composer between two rules), startPane (auto or transcript), prompt (the composer prompt in the column frame), placeholder (what the empty composer shows), speakers (name labels, or the prompt and an answer mark), answerMark (● by default), toolRows (one row per call, or finished calls folded into "Ran 2 shell commands"), toolMark and foldMark (what a running call and a folded summary start with), approval (letter keys, or a panel with a numbered menu), menu (the panel rows, answers and last line as words), status (a filled bar, a dim footer, or two rows: the status line values then the hint), modeLabels (footer words per approval mode), hint (the footer words after the mode, in place of the key hints), tools (per tool id: the name, approval title, verb, nouns and running word those rows and summaries use) and welcome (a welcome block at the top of the transcript, with its own mark and title). Unset is the boxed panes look; a pack such as NOTREcodex sets it.',
    jsonSchema: jsonSchemaOf(TuiLook),
  },
  {
    path: ['tui', 'composer', 'vim'],
    description:
      'Vim mode in the `notre tui` composer: normal, insert and replace editing with motions, operators, text objects and registers. Off by default; `/vim` in the composer toggles it.',
    default: false,
  },
  {
    path: ['assist', 'releaseBaseUrl'],
    description:
      'Where `notre assist` downloads the binary and reads SHA256SUMS for its one-liner: the public mirror for this version, because GitHub Release assets need a token while the repository is private. `--release-url` wins; unset uses this version’s mirror.',
  },
  { path: ['server', 'host'], description: 'The address `notre serve` binds.', default: '127.0.0.1' },
  { path: ['server', 'port'], description: 'The port `notre serve` binds; 0 picks a free one.', default: 7340 },
  {
    path: ['server', 'lan', 'enabled'],
    description: 'Listen on the local network, so a phone on the same Wi-Fi reaches this server. server.host, when set, wins.',
    default: false,
  },
  { path: ['server', 'lan', 'host'], description: 'The address `notre serve` binds while LAN listening is on.', default: '0.0.0.0' },
  {
    path: ['server', 'tokens'],
    description: 'Who may connect: each token is a secret:ALIAS reference with the participant it authenticates.',
    default: [],
    secret: true,
  },
  {
    path: ['server', 'expose'],
    description: 'Operations clients may call; @default stands for the built-in client list; @admin adds plugin install, enable, configure and revert.',
    default: ['@default'],
  },
  {
    path: ['server', 'restartReadyMs'],
    description: 'How long `notre serve` waits for the next server of a takeover before it reports that the old one keeps serving, in milliseconds.',
    default: 120_000,
  },
  {
    path: ['server', 'busyWaitMs'],
    description: 'How long a command waits for a `notre serve` or `notre daemon` that is too busy to answer before it stops with an error, in milliseconds.',
    default: 120_000,
  },
  { path: ['dataDir'], description: 'Where data lives, relative to the installation home.', default: 'data' },
  { path: ['sqlite'], description: 'The SQLite file, relative to dataDir.', default: 'notrecode.sqlite' },
  {
    path: ['planCacheCapacity'],
    description: 'Keyed plans (scoped or matched contributions) each kernel generation keeps before the least recently used is dropped.',
    default: 1024,
  },
  {
    path: ['secrets'],
    description: 'secret:ALIAS → the environment variable holding it (default NOTRECODE_SECRET_<ALIAS>). Names only, never values.',
    default: {},
  },
]

const coreDefinition =
  (fileSchema: JsonSchema) =>
  (setting: CoreSetting): SettingDefinition => {
    const key = setting.path.join('.')
    const runtime = runtimeSettings[key]
    const scopes = setting.scopes ?? installationOnly
    return {
      info: {
        key,
        plugin: 'runtime',
        description: setting.description,
        path: setting.path,
        scopes: runtime?.thread === true ? [...scopes, 'thread'] : scopes,
        saves: setting.machine === true || !scopes.includes('project') ? 'installation' : 'profile',
        apply: runtime?.apply ?? 'restart',
        // A descriptor may hold credentials (`server.tokens`); the alias mapping is the fallback, never the only rule.
        secret: setting.secret ?? setting.path.join('.') === 'secrets',
        hasDefault: setting.default !== undefined,
        default: setting.default ?? null,
        env: setting.env?.name ?? null,
        jsonSchema: setting.jsonSchema ?? schemaAt(fileSchema, setting.path),
      },
      merge: setting.merge ?? 'override',
      person: runtime?.person === true,
      ...(setting.env === undefined ? {} : { fromEnv: setting.env.read }),
    }
  }

/** A built-in field's note: the description and default its Schema does not carry. */
interface FieldNote {
  readonly description: string
  readonly default?: Schema.Json
}

/**
 * Descriptions and defaults of built-in fields whose Schemas carry them only as code comments. A plugin's own
 * `description` / `default` annotations win; this table fills the gap for the built-ins that predate the registry.
 */
const builtinFieldNotes = {
  'fleet.listen': { description: 'Where the fleet coordinator listens for workers.', default: { host: '127.0.0.1', port: 0 } },
  'fleet.leaseTtlMs': { description: 'A worker silent this long loses its lease and its shard is rescheduled.', default: 10_000 },
  'fleet.heartbeatMs': { description: 'How often workers heartbeat; keep it well under the lease.', default: 1_000 },
  'fleet.commandTimeoutMs': { description: 'The limit of a fleet.run or fleet.exec command that names none, in ms.', default: 120_000 },
  'fleet.testCommand': {
    description:
      'How tests.run starts each test file: argv with a "{file}" element, no shell, e.g. ["pnpm","exec","vitest","run","{file}"]. Unset runs node <file>.',
  },
  'fleet.minFreeDiskMb': { description: 'A worker reporting less free disk than this many MB takes no new work.', default: 8192 },
  'federation.publicUrl': { description: 'The URL other installations reach this installation at; derived from server.host and server.port when unset.' },
  'federation.peerTimeoutMs': {
    description:
      'How long one request to another installation may take before it fails as unreachable, in milliseconds. Another installation that accepts the connection and never answers costs one deadline instead of holding the call; a call that declares its own budget (workers.remote.run) keeps it.',
    default: 10_000,
  },
  'runs.pollIntervalMillis': { description: 'How often a parked run checks for its permission request or stop, in milliseconds.' },
  'runs.retention': { description: 'Prune finished runs daily: older than olderThanDays (30), keeping the keepLatest newest. Unset: nothing is deleted.' },
  'runs.storageWarning': { description: 'Warn in the inbox once a week when the run journal passes maxRuns (10 000) or maxHeldMegabytes (512).' },
  'inbox.directory': { description: 'Participants @name mentions resolve to before they post in a thread.' },
  'inbox.categories': {
    description:
      'Notification categories: which rows go to desktop, push and the in-app badge, and which sound plays (null = silent). First match wins; an entry with a default id replaces it.',
  },
  'inbox.webPush': {
    description: 'Web Push to browsers and installed phones: vapidKey is a secret:ALIAS holding the private VAPID JWK; subject is mailto: or https:.',
  },
  'mcp.connectTimeoutSeconds': { description: 'How long connecting to an MCP server may take.' },
  'mcp.retainEvents': { description: 'Events kept for events.watch.' },
  'mcp.defaultExposures': { description: "Expose NOTREcode's own reads, threads.create, messages.send and the live lists as MCP tools and resources." },
  'mcp.http': { description: 'The Streamable HTTP MCP endpoint on the server profile, authenticated by server.tokens. Off by default.' },
  'budgets.operations': { description: 'Operations the spend budgets guard.' },
  'budgets.budgets': { description: 'Spend limits per participant or thread, in micro-dollars over an optional window.' },
  'models.accounts': { description: 'Provider accounts; each apiKey is a secret:ALIAS reference.' },
  'models.fallbacks': { description: 'Fallback chains: each starts with the model callers ask for; retryable failures move to the next.' },
  'models.prices': { description: "Overrides a provider's default price for a model id." },
  'models.attemptsPerModel': { description: 'Tries per model before falling back; 1 falls back on the first retryable failure.' },
  'models.catalog': { description: 'Where models.catalog.refresh reads context windows and prices (models.dev JSON).' },
  'models.retry': {
    description:
      'Retry a rate-limited or overloaded call: waits retry-after (else exponential), never longer than maxDelayMillis. On by default (2 retries); retries: 0 turns it off.',
  },
  'agent-loop.agents': { description: 'Agent presets: model, system prompt, tools, permission request mode, steps.' },
  'agent-loop.maxSteps': { description: 'Model calls per run before the loop stops; unset: no cap; use budgets to limit spend. Agents may set their own.' },
  'agent-loop.compaction': { description: 'Automatic compaction before a prompt outgrows the context window.' },
  'agent-loop.memory': { description: 'The memory digest included in every system prompt.' },
  'checkpoints.eachTurn': { description: 'Take a checkpoint at every agent turn start.', default: true },
  'code-intel.fileMutations': { description: "Decorate tools-core's file mutations: format, then diagnostics.", default: true },
  'code-intel.formatting': { description: 'Format-on-write: detection, timeout and extra formatters.' },
  'code-intel.diagnostics': { description: 'Language-server diagnostics after an edit: wait, limits and files per mutation.' },
  'code-intel.servers': { description: 'Language servers; an entry with the same language replaces the default.' },
  'code-intel.symbolsLanguage': { description: 'Language whose server answers code.symbols.', default: 'typescript' },
  // `web-auth` declares `publicUrl` as `Schema.optionalKey(WebUrl)`, where WebUrl is a filtered String: `makeFilter` replaces
  // every annotation on the node it wraps, so the field's own `.annotate` never reaches the JSON Schema.
  'web-auth.publicUrl': {
    description: 'The origin a browser reaches this server at, when the bound address is not it (a VPS, a reverse proxy, a tailnet name).',
  },
  // `ai-accounts` checks `timeZone` with a `makeFilter` of its own, so its description is lost the same way.
  'ai-accounts.timeZone': {
    description:
      'The time zone the days in a sign-in notification are written in, for example `Europe/Paris`. Default: the time zone of the machine that serves.',
  },
} satisfies Readonly<Record<string, FieldNote>>

/** The description a built-in field's Schema cannot carry, by full setting key; a covered key, or none. */
const noteIn = (notes: Readonly<Record<string, FieldNote>>, key: string): FieldNote | undefined => notes[key]

/** Settings whose value holds credentials, so export and import treat them as references only. */
const secretFields = new Set(['models.accounts'])

const plainString = (value: Schema.Json | undefined) => (typeof value === 'string' ? value : undefined)

/**
 * A field's own description. A refined Schema whose check carries annotations (a `format`) emits the field's
 * `.annotate({ description })` inside that check's `allOf` entry instead of beside `type`.
 */
const describedBy = (fieldSchema: JsonSchema): string | undefined => {
  const own = plainString(fieldSchema['description'])
  if (own !== undefined) return own
  const checks = fieldSchema['allOf']
  if (!Array.isArray(checks)) return undefined
  return checks.map(check => (isObject(check) ? plainString(check['description']) : undefined)).find(text => text !== undefined)
}

/** `<id>.enabled`, then one setting per top-level field of the built-in's config Schema (or one `<id>.config` when it has none). */
const builtinDefinitions = (entry: BuiltinPlugin): ReadonlyArray<SettingDefinition> => {
  const person = (field: string) => (entry.personSettings ?? []).includes(field)
  const enabled: SettingDefinition = {
    info: {
      key: `${entry.id}.enabled`,
      plugin: entry.id,
      description: `Load the ${entry.id} plugin. ${entry.description}`,
      path: ['plugins', 'builtin', entry.id, 'enabled'],
      scopes: both,
      saves: 'profile',
      apply: 'live',
      secret: false,
      hasDefault: true,
      default: entry.enabledByDefault,
      env: null,
      jsonSchema: { type: 'boolean' },
    },
    merge: 'override',
    person: person('enabled'),
  }
  if (entry.configSchema === undefined) return [enabled]
  const schema = jsonSchemaOf(entry.configSchema)
  const properties = schema['properties']
  const fields = isObject(properties) ? Object.entries(properties).filter((pair): pair is [string, JsonSchema] => isObject(pair[1])) : []
  if (fields.length === 0 && schema['type'] === 'object' && schema['additionalProperties'] === undefined) return [enabled]
  if (fields.length === 0)
    return [
      enabled,
      {
        info: {
          key: `${entry.id}.config`,
          plugin: entry.id,
          description: `The ${entry.id} plugin's settings.`,
          path: ['plugins', 'builtin', entry.id, 'config'],
          scopes: both,
          saves: 'profile',
          apply: 'live',
          secret: false,
          hasDefault: false,
          default: null,
          env: null,
          jsonSchema: schema,
        },
        merge: 'override',
        person: person('config'),
      },
    ]
  return [
    enabled,
    ...fields.map(([field, fieldSchema]): SettingDefinition => {
      const key = `${entry.id}.${field}`
      const note = noteIn(builtinFieldNotes, key)
      const annotatedDefault = fieldSchema['default']
      const defaultValue = annotatedDefault ?? note?.default
      return {
        info: {
          key,
          plugin: entry.id,
          description: describedBy(fieldSchema) ?? note?.description ?? `${entry.id} ${field}.`,
          path: ['plugins', 'builtin', entry.id, 'config', field],
          scopes: (entry.threadOnlySettings ?? []).includes(field) ? ['thread'] : (entry.threadSettings ?? []).includes(field) ? [...both, 'thread'] : both,
          saves: (entry.machineSettings ?? []).includes(field) ? 'installation' : 'profile',
          // The runtime rebuilds the built-in with its new config in the next generation.
          apply: 'live',
          secret: secretFields.has(key),
          hasDefault: defaultValue !== undefined,
          default: defaultValue ?? null,
          env: null,
          jsonSchema: fieldSchema,
        },
        merge: 'builtin-config',
        ...((entry.pageSettings ?? []).includes(field) ? { page: true } : {}),
        person: person(field),
        personAsk: entry.personAsks?.[field],
      }
    }),
  ]
}

const describePlugin = (id: string, builtins: ReadonlyArray<BuiltinPlugin>) =>
  id === 'runtime'
    ? 'NOTREcode itself: plugins, permission requests, identity, trust, server, storage and secret names.'
    : (builtins.find(entry => entry.id === id)?.description ?? id)

/** A group's heading: the name the plugin's own manifest gives, else its id in prose (`agent-loop` → `Agent loop`). */
const titlePlugin = (id: string, builtins: ReadonlyArray<BuiltinPlugin>): string => {
  const named = builtins.find(entry => entry.id === id)?.manifest?.name
  if (named !== undefined) return named
  const prose = id.replace(/[._-]+/gu, ' ')
  return `${prose.charAt(0).toUpperCase()}${prose.slice(1)}`
}

/** A plugin's group with what a surface reads before it draws its switch: it cannot be turned off, or it hosts that surface. */
const withLock = (plugin: PluginSettings, manifest: BuiltinPlugin['manifest']): PluginSettings => {
  const core = manifest?.core === true ? { ...plugin, core: true } : plugin
  return manifest?.hosts === undefined || manifest.hosts.length === 0 ? core : { ...core, hosts: manifest.hosts }
}

const coreKeys = new Set(coreSettings.map(setting => setting.path.join('.')))

/** Computes a value at its first read and keeps it. */
const once = <A>(make: () => A): (() => A) => {
  let made: { readonly value: A } | undefined
  return () => (made ??= { value: make() }).value
}

/**
 * The settings registry: the runtime's settings plus every built-in's switch and config fields. A key is registered
 * once; a second plugin claiming the same key is dropped (the first in list order keeps it), so one bad entry cannot
 * hide the rest.
 */
const makeRegistry = (options: { readonly builtins: ReadonlyArray<BuiltinPlugin> }): SettingsRegistry => {
  const core = once(() => new Map(coreSettings.map(coreDefinition(jsonSchemaOf(InstallationConfigFile))).map(each => [each.info.key, each] as const)))
  const carried = options.builtins.map(entry => ({ prefix: `${entry.id}.`, definitions: once(() => builtinDefinitions(entry)) }))
  const settings = once(() => {
    const byKey = new Map(core())
    for (const definition of carried.flatMap(entry => entry.definitions())) if (!byKey.has(definition.info.key)) byKey.set(definition.info.key, definition)
    return [...byKey.values()]
  })
  const plugins = once(() =>
    [...new Set(settings().map(definition => definition.info.plugin))].map(id =>
      withLock(
        {
          id,
          title: titlePlugin(id, options.builtins),
          description: describePlugin(id, options.builtins),
          settings: settings()
            .filter(definition => definition.info.plugin === id)
            .map(definition => definition.info),
        },
        options.builtins.find(entry => entry.id === id)?.manifest,
      ),
    ),
  )
  return {
    get settings() {
      return settings()
    },
    get plugins() {
      return plugins()
    },
    find: key => {
      if (coreKeys.has(key)) return core().get(key)
      for (const entry of carried) {
        if (!key.startsWith(entry.prefix)) continue
        const found = entry.definitions().find(definition => definition.info.key === key)
        if (found !== undefined) return found
      }
      return undefined
    },
    environment: coreSettings.flatMap(setting => (setting.env === undefined ? [] : [setting.env.name])),
    builtinSchemas: new Map(options.builtins.flatMap(entry => (entry.configSchema === undefined ? [] : [[entry.id, entry.configSchema] as const]))),
    builtinWriteProblems: new Map(options.builtins.flatMap(entry => (entry.writeProblems === undefined ? [] : [[entry.id, entry.writeProblems] as const]))),
    builtins: options.builtins.map(entry => ({ id: entry.id, enabledByDefault: entry.enabledByDefault, people: entry.people === true })),
  }
}

/** Every word must match the key, plugin or description; key matches rank first. `0` means no match. */
const searchScore = (info: Pick<SettingInfo, 'key' | 'plugin' | 'description'>, words: ReadonlyArray<string>): number => {
  const key = SettingText.fold(info.key)
  const text = SettingText.fold(`${info.plugin} ${info.description}`)
  let score = 0
  for (const word of words) {
    const folded = SettingText.fold(word)
    if (key === folded) score += 10
    else if (key.includes(folded)) score += 4
    else if (text.includes(folded)) score += 1
    else return 0
  }
  return score
}

/**
 * Keys close to a mistyped one, nearest first: the object setting the key is a field of (`fleet.listen` for
 * `fleet.listen.host`, read whole), the same last segment, then the same prefix, then a key that merely contains the last
 * segment (`imports` contains `port`, which is not what `sever.port` meant).
 */
const suggestKeys = (registry: SettingsRegistry, key: string): ReadonlyArray<string> =>
  SettingText.suggestKeys(
    registry.settings.map(definition => definition.info.key),
    key,
  )

/**
 * The entry `plugins.builtin.<id>` of a plugin this build does not have: what a removed plugin leaves in a file. It has no
 * Schema and no default; `config unset` takes the whole entry out of the scope it names, and a write refuses to add one.
 */
const leftoverBuiltin = (registry: SettingsRegistry, key: string): SettingDefinition | undefined => {
  const [head, group, id, ...rest] = key.split('.')
  if (head !== 'plugins' || group !== 'builtin' || id === undefined || rest.length > 0) return undefined
  if (registry.builtins.some(entry => entry.id === id)) return undefined
  return {
    info: {
      key,
      plugin: id,
      description: `The leftover entry for ${id}, a plugin this build does not have.`,
      path: ['plugins', 'builtin', id],
      scopes: both,
      saves: 'installation',
      apply: 'restart',
      secret: false,
      hasDefault: false,
      default: null,
      env: null,
      jsonSchema: {},
    },
    merge: 'override',
    person: false,
  }
}

/** Builds the registry and answers questions about it: ranking for search, suggestions for a mistyped key. */
export class SettingsCatalog {
  static readonly make = makeRegistry
  static readonly score = searchScore
  static readonly suggest = suggestKeys
  static readonly leftover = leftoverBuiltin
}
