import { Schema } from 'effect'

/**
 * The model a native agent saved or installed with none runs on (owner 2026-12-15: "there shouldn't be an agent without
 * a model"): the installation migration and a pack install give it this one, and a pack diff reads a missing model as it.
 */
export const modellessAgentModel = 'opencode-go/deepseek-v4.1-flash'

/**
 * How a running runtime takes a changed setting. `live`: the next generation (or the next call) uses it, nothing drops.
 * `reconnect`: applied live, but clients or workers attached to the old address reconnect (the server rebinds, the
 * fleet coordinator moves). `restart`: kept until the process restarts; `runtime.info.pendingRestart` names it.
 */
export const SettingApply = Schema.Literals(['live', 'reconnect', 'restart'])
export type SettingApply = typeof SettingApply.Type

export interface RuntimeSetting {
  readonly apply: SettingApply
  /** Why a `restart` setting cannot change in a running process, and what to do about it. */
  readonly restart?: { readonly reason: string; readonly hint: string }
  /** The setting may also be set per thread (`config.set --thread`); `config.resolve { threadId }` reads that layer first. */
  readonly thread?: boolean
}

const live: RuntimeSetting = { apply: 'live' }
const reconnect: RuntimeSetting = { apply: 'reconnect' }

/**
 * Every runtime key and how a running process applies it. Few are `restart`, each with its reason: the storage they
 * name is open for the life of the process, or entry points captured them before the first generation.
 */
interface RuntimeSettingTable {
  readonly [key: string]: RuntimeSetting
}

export const runtimeSettings: RuntimeSettingTable = {
  'plugins.load': {
    apply: 'restart',
    restart: {
      reason: 'the plugin host is created (or never imported) when the process starts',
      hint: 'Restart `notre serve` or the web app; one-shot `notre` commands read it every time.',
    },
  },
  'plugins.directories': live,
  'plugins.imports': {
    apply: 'restart',
    restart: {
      reason: 'the plugin host picks its module loader when it starts, and a Vite server cannot appear mid-run',
      hint: "Restart `notre serve` or the web app; one-shot `notre` commands read it every time. Set it back to 'file' to drop Vite.",
    },
  },
  'plugins.probation': {
    apply: 'restart',
    restart: { reason: 'the plugin host fixes its probation window when it starts', hint: 'Restart the process to change the window or turn probation off.' },
  },
  'plugins.isolationNetwork': {
    apply: 'restart',
    restart: {
      reason: 'the plugin host resolves the network-deny wrapper once, when it starts its first isolated plugin',
      hint: 'Restart `notre serve` or the web app; one-shot `notre` commands read it every time.',
    },
  },
  'approvals.mode': { apply: 'live', thread: true },
  // Read by bare `notre` each time it starts.
  'cli.defaultInterface': live,
  // Read before any `notre` parses its words, so the next command line uses it.
  'cli.barePrompt': live,
  // Read by the thin entry points each time they start: `off` stays in-process, `attach` joins, `auto` starts on demand.
  'cli.sharedServer': live,
  'cli.sharedServerIdleMinutes': {
    apply: 'restart',
    restart: { reason: 'the shared server read it when it started', hint: 'Run `notre server restart`.' },
  },
  'cli.sharedServerProjectIdleMinutes': {
    apply: 'restart',
    restart: { reason: 'the shared server read it when it started', hint: 'Run `notre server restart`.' },
  },
  'cli.sharedServerMaxProjects': {
    apply: 'restart',
    restart: { reason: 'the shared server read it when it started', hint: 'Run `notre server restart`.' },
  },
  // Read by every `notre` invocation before it parses, so the next command line uses the letters it names.
  'cli.aliases': live,
  // Read by each one-shot query before it boots, so the next read uses it.
  'cli.queriesViaDaemon': live,
  // Read by `notre tui` each time it starts.
  'tui.mouse': live,
  // Read by `notre assist` each time it mints a line, so a mirror applies on the next run.
  'assist.releaseBaseUrl': live,
  // The user profile layer (`notre profiles use`): the next generation loads with the newly selected profile.
  'profile.default': live,
  'profile.projects': live,
  participant: {
    apply: 'restart',
    restart: {
      reason: 'entry points stamp the local identity on the calls they make from the moment they start',
      hint: 'Restart `notre serve` or the web app; one-shot `notre` commands use the new identity at once.',
    },
  },
  'trust.default': live,
  'trust.reaskOnChange': live,
  'server.host': reconnect,
  'server.port': reconnect,
  // `notre serve` picks its bind address when it starts: the pair screen's LAN choice restarts it (`web.listenOnLan`).
  'server.lan.enabled': {
    apply: 'restart',
    restart: { reason: '`notre serve` chooses the address it binds when it starts', hint: 'Run `notre serve --restart`.' },
  },
  'server.lan.host': {
    apply: 'restart',
    restart: { reason: '`notre serve` chooses the address it binds when it starts', hint: 'Run `notre serve --restart`.' },
  },
  'server.tokens': live,
  // The first Share writes it: the next generation loads the people built-ins, and nobody reconnects.
  sharing: live,
  'server.expose': live,
  // Read by `notre serve --restart` on each run, so a longer boot wait applies to the next restart.
  'server.restartReadyMs': live,
  dataDir: {
    apply: 'restart',
    restart: {
      reason: 'the SQLite connection, plugin history and thread settings live under it for the life of the process',
      hint: 'Stop the process, move the data directory if you want to keep it, then start again.',
    },
  },
  sqlite: {
    apply: 'restart',
    restart: {
      reason: 'the database file is opened once and shared by every generation',
      hint: 'Stop the process, move the file if you want to keep it, then start again.',
    },
  },
  storage: {
    apply: 'restart',
    restart: {
      reason: 'the database connection is opened once, with its sync mode, and shared by every generation',
      hint: 'Restart `notre serve` or the web app; one-shot `notre` commands use it at once.',
    },
  },
  secrets: live,
  planCacheCapacity: {
    apply: 'restart',
    restart: {
      reason: 'the kernel sizes every generation’s plan cache from the value it was created with',
      hint: 'Restart `notre serve` or the web app; one-shot `notre` commands use it at once.',
    },
  },
}

/**
 * The annotation key a number setting names its unit with (`%`, `ms`, `px`): the settings form draws it inside the
 * field's end. JSON Schema has no unit keyword, so the registry keeps this one `x-` key when it generates a setting's
 * schema (`Schema.toJsonSchemaDocument`'s `includeAnnotationKey`).
 */
export const settingUnitKey = 'x-unit'

/**
 * The annotation key a setting names the known ids it may hold with (golden rule 16): a query whose answer lists them.
 * A list of strings with one is a list a person picks from the known ids and drags into order; an object with one is a
 * table of every known id, ordered by its `order` list, with a toggle per row for each of its `flags` lists (the status
 * bar's chips: order, pinned, hidden). A list nobody declares a source for stays free text.
 */
export const settingSourceKey = 'x-source'

/**
 * The annotation key a text setting carries what it holds, when it holds the id of something the installation lists
 * (`x-kind: 'model'`) instead of free text: `models.list` names the models, `accounts.list` the accounts, and a
 * `secret:ALIAS` reference the aliases (`secrets.list`). The form looks up the control a plugin contributed for that
 * word in the `setting.control:<kind>` slot. A name that reads like a model id or a credential and carries no annotation
 * fails the tree guard (`apps/web/test/setting-kinds.test.ts`).
 */
export const settingKindKey = 'x-kind'

/**
 * What a setting's value names beyond itself: a word a control declares, never a fixed list. The shell's IdPicker is the
 * default control for `model`, `account` and `secret`; any plugin may contribute one for those or for a kind it invents
 * (`theme`, `cron`), and a kind nobody draws falls back to the control for the field's shape.
 */
export const SettingKind = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/))
export type SettingKind = typeof SettingKind.Type

/**
 * The annotation key a setting carries the capabilities the id it names must have (`x-requires: ['vision']`), beside the
 * `x-kind` that says what kind of id it is. A control that picks the id offers those first and marks the others (`can't
 * read images`), and an unset value reads the id the installation would really run (`models.recommend`), never a blind
 * one. JSON Schema has no such keyword, so the registry keeps this `x-` key when it generates a setting's schema.
 */
export const settingRequiresKey = 'x-requires'

/**
 * The annotation key a setting names the control its field falls back to with (`x-fallback: 'cron-text'`), when the kind it
 * declares (`x-kind`) has no control that can draw (its source plugin is off): a word the `setting.control:<kind>` slot
 * knows. It overrides the fallback the kind's own `SettingControl` declares; with neither, the field draws the control for
 * its shape. JSON Schema has no such keyword, so the registry keeps this `x-` key when it generates a setting's schema.
 */
export const settingFallbackKey = 'x-fallback'

/** What a named id must be able to do (`x-requires`): a model that reads images, when `vision`. */
export const SettingRequirement = Schema.Literals(['vision'])
export type SettingRequirement = typeof SettingRequirement.Type

export const SettingSource = Schema.Struct({
  operation: Schema.NonEmptyString,
  input: Schema.optionalKey(Schema.Json),
  /** Where the list sits in the answer, as dotted keys (`operations`); absent: the answer is the list. */
  path: Schema.optionalKey(Schema.String),
  /** An item's id inside it, as dotted keys (`account.id`); absent: `id`, or the item itself when it is text. */
  id: Schema.optionalKey(Schema.String),
  /** The name a person reads, as dotted keys (`account.displayName`); absent: the id. */
  label: Schema.optionalKey(Schema.String),
  /** An object only: the list field holding the ids in the order the person set. */
  order: Schema.optionalKey(Schema.String),
  /** An object only: the list fields each naming the ids a row's toggle turns on (`pinned`, `hidden`). */
  flags: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type SettingSource = typeof SettingSource.Type

/** The runtime key a path in the effective config belongs to: `server.port` for `['server', 'port']`, `secrets` for `['secrets', 'X']`. */
export const runtimeSettingOf = (path: ReadonlyArray<string>): string | undefined => {
  for (let length = path.length; length > 0; length--) {
    const key = path.slice(0, length).join('.')
    if (key in runtimeSettings) return key
  }
  return undefined
}
