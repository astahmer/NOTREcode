import { PluginKvData } from '@notrecode/storage/plugin-kv-contracts'
import { ConfigStoreFailure, PendingRestart } from '@notrecode/runtime-contracts/services'
import { PluginSurface } from '@notrecode/runtime-contracts/plugin-surface'
import { defineOperation } from '@notrecode/kernel/operation'
import { SettingApply } from '@notrecode/runtime-contracts/config-resolve'
import { Schema } from 'effect'

export { ConfigStoreFailure }

/**
 * Configuration as operations: the settings registry, provenance, diff, search, export and import. The CLI
 * (`notre config …`), the web Settings page, agents and MCP call the same contracts.
 */

/** Where a value may be written. `thread` values live per thread and are read through `config.get { thread }`. */
export const configScopes = ['installation', 'project', 'thread'] as const
export const ConfigScope = Schema.Literals(configScopes)
export type ConfigScope = typeof ConfigScope.Type

/**
 * Where `config.set` / `config.unset` may write: a file scope, or `profile`, the active user profile's own document
 * (what it may carry is what a project may carry).
 */
export const WriteScope = Schema.Literals(['installation', 'profile', 'project', 'thread'])
export type WriteScope = typeof WriteScope.Type

/** Where an effective value came from, weakest first. */
export const ValueSource = Schema.Literals(['default', 'installation', 'profile', 'project', 'thread', 'env'])
export type ValueSource = typeof ValueSource.Type

/**
 * `live`: the running process applies it at once (a new generation, or the next read). `reconnect`: applied at once, but
 * clients or workers on the old address reconnect. `restart`: kept until the process restarts. One-shot `notre` commands
 * always read the current value.
 */
export const ApplyMode = SettingApply
export type ApplyMode = typeof ApplyMode.Type

/** What the running runtime did with a write: the generation it swapped in, what waits for a restart, or why it kept the old settings. */
export const Applied = Schema.Struct({
  /** `null` when nothing that applies live changed. */
  generation: Schema.NullOr(Schema.Number),
  pendingRestart: Schema.Array(PendingRestart),
  /** The write is saved but the runtime kept its previous settings (a missing secret, a port in use): what to fix. */
  failed: Schema.NullOr(Schema.Struct({ message: Schema.String, hint: Schema.String })),
})
export type Applied = typeof Applied.Type

/** A JSON Schema object, as `Schema.toJsonSchemaDocument` produces it. */
const JsonSchemaObject = Schema.Record(Schema.String, Schema.Json)

export const SettingInfo = Schema.Struct({
  /** `server.port` for runtime settings, `<plugin>.<field>` for a plugin's, `<plugin>.enabled` for its switch. */
  key: Schema.String,
  plugin: Schema.String,
  description: Schema.String,
  /** The key path inside the scope's file. */
  path: Schema.Array(Schema.String),
  scopes: Schema.Array(ConfigScope),
  /**
   * Where a write that names no scope lands when no layer sets it yet: `profile` for what travels with a person (models,
   * approvals, plugin switches, a plugin's settings), `installation` for what belongs to this machine (paths, ports,
   * accounts, loading).
   */
  saves: Schema.Literals(['profile', 'installation']),
  apply: ApplyMode,
  /** The value holds credentials as `secret:ALIAS` references only. */
  secret: Schema.Boolean,
  /** False when the plugin computes its default at run time: the effective value is then `null` until a layer sets it. */
  hasDefault: Schema.Boolean,
  default: Schema.Json,
  /** An environment variable that overrides every file. */
  env: Schema.NullOr(Schema.String),
  jsonSchema: JsonSchemaObject,
})
export type SettingInfo = typeof SettingInfo.Type

export const PluginSettings = Schema.Struct({
  id: Schema.String,
  /** What a person reads as the group's heading: the plugin's own name (`Agent presets`), never its id. Absent when one key's answer carries no plugin row to title. */
  title: Schema.optionalKey(Schema.String),
  description: Schema.String,
  settings: Schema.Array(SettingInfo),
  /** It cannot be turned off (`core`), or it hosts a surface: that surface leaves out its `<id>.enabled` switch. */
  core: Schema.optionalKey(Schema.Boolean),
  hosts: Schema.optionalKey(Schema.Array(PluginSurface)),
})
export type PluginSettings = typeof PluginSettings.Type

export const LayerValue = Schema.Struct({
  source: ValueSource,
  /** False for a project layer the runtime does not load (the project is not trusted). */
  active: Schema.Boolean,
  value: Schema.Json,
  /** The file (or store key) this layer lives in; `null` for defaults and the environment. */
  location: Schema.NullOr(Schema.String),
})
export type LayerValue = typeof LayerValue.Type

export const EffectiveSetting = Schema.Struct({
  key: Schema.String,
  plugin: Schema.String,
  value: Schema.Json,
  source: ValueSource,
  default: Schema.Json,
  hasDefault: Schema.Boolean,
  /** A file layer or the environment sets it (a value equal to the default still counts, as in VS Code). */
  modified: Schema.Boolean,
  /** Every layer that sets it, weakest first. */
  layers: Schema.Array(LayerValue),
  apply: ApplyMode,
  scopes: Schema.Array(ConfigScope),
  secret: Schema.Boolean,
  description: Schema.String,
  /** A merge rule worth knowing: the stricter approval wins, directories concatenate, a profile changes only the fields it names, a project replaces a plugin's whole config. */
  note: Schema.NullOr(Schema.String),
})
export type EffectiveSetting = typeof EffectiveSetting.Type

const Where = {
  /** Default: the runtime's project. `null` reads no project layer. */
  project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Adds the thread layer for this thread. */
  thread: Schema.optionalKey(Schema.String),
}

export class ConfigKeyUnknown extends Schema.TaggedError<ConfigKeyUnknown>()('ConfigKeyUnknown', {
  key: Schema.String,
  suggestions: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ConfigScopeRefused extends Schema.TaggedError<ConfigScopeRefused>()('ConfigScopeRefused', {
  key: Schema.String,
  scope: WriteScope,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The value, or the file it would produce, does not decode against the setting's Schema. */
export class ConfigValueInvalid extends Schema.TaggedError<ConfigValueInvalid>()('ConfigValueInvalid', {
  key: Schema.NullOr(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ConfigImportInvalid extends Schema.TaggedError<ConfigImportInvalid>()('ConfigImportInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `apply: true` without `confirm: true`: an import rewrites config files, so it is never applied by default. */
export class ConfigConfirmationRequired extends Schema.TaggedError<ConfigConfirmationRequired>()('ConfigConfirmationRequired', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const ReadErrors = Schema.Union([ConfigKeyUnknown, ConfigStoreFailure, ConfigValueInvalid])
const WriteErrors = Schema.Union([ConfigKeyUnknown, ConfigScopeRefused, ConfigValueInvalid, ConfigStoreFailure])

export const configSchema = defineOperation({
  id: 'config.schema',
  kind: 'query',
  exposure: ['default'],
  description:
    'The settings registry: every plugin with its settings (key, description, JSON Schema, default, layers, live, reconnect or restart, secret). Filter by plugin or key.',
  input: Schema.Struct({ plugin: Schema.optionalKey(Schema.String), key: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ plugins: Schema.Array(PluginSettings) }),
  error: ConfigKeyUnknown,
})

export const configGet = defineOperation({
  id: 'config.get',
  kind: 'query',
  exposure: ['default'],
  description:
    'Effective values with where each came from (default, installation, project, thread or env) and every layer that sets it. Without key: every setting, or one plugin with `plugin`; `keys` reads several settings at once, one answer per key in that order.',
  input: Schema.Struct({
    key: Schema.optionalKey(Schema.String),
    keys: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({ description: 'Several setting keys read in one call; the answer lists one setting per key, in this order.' }),
    ),
    plugin: Schema.optionalKey(Schema.String),
    ...Where,
  }),
  output: Schema.Struct({ settings: Schema.Array(EffectiveSetting) }),
  error: ReadErrors,
})

/**
 * What a page's views draw, value only: the settings each plugin declared for the page (`pageSettings`). A page reads
 * this once and keeps it until a `config.changes` event; `config.get` stays for the settings page and the CLI, which
 * show where each value came from.
 */
export const configValues = defineOperation({
  id: 'config.values',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The values a page draws, and nothing else: every setting the plugins declared for the page, as `{ key: value }`. Without `thread`: the installation’s values, with the project’s layer as `config.get` applies it; with `thread`: only the declared settings a thread may set, with that thread’s value. A switched-off plugin’s keys are absent, never an error.',
  input: Schema.Struct({ ...Where }),
  output: Schema.Struct({ values: Schema.Record(Schema.String, Schema.Json) }),
  error: Schema.Union([ConfigStoreFailure, ConfigValueInvalid]),
})

export const SetResult = Schema.Struct({
  key: Schema.String,
  scope: WriteScope,
  location: Schema.String,
  previous: Schema.NullOr(Schema.Json),
  value: Schema.NullOr(Schema.Json),
  apply: ApplyMode,
  /** True when a running process (`notre serve`, the web app) keeps the old value until it restarts. */
  restartRequired: Schema.Boolean,
  effective: EffectiveSetting,
  note: Schema.NullOr(Schema.String),
  /** How the running runtime applied it; `null` for a thread value (read per call) or without a live runtime. */
  live: Schema.NullOr(Applied),
})
export type SetResult = typeof SetResult.Type

const ScopeInput = {
  /** Default `installation`. */
  scope: Schema.optionalKey(ConfigScope),
  ...Where,
}

const WriteInput = {
  scope: Schema.optionalKey(WriteScope).annotate({
    description:
      'installation, profile (the active profile), project, or thread (with `thread`). Default: the layer that already sets the key, else the setting’s `saves` (your own active profile, or the installation).',
  }),
  ...Where,
}

export const configSet = defineOperation({
  id: 'config.set',
  kind: 'mutation',
  asksAs: 'changes a setting',
  exposure: ['admin'],
  // One whole value at one key: a write a dropped connection cut is sent again once it is back (the status bar, panel names).
  idempotent: true,
  description:
    'Write one setting at a layer (default: where it wins, the layer that already sets it, else the active profile for what travels with a person and the installation for machine settings), validated against its Schema before anything is written; a value a stronger layer masks comes back with a note naming that layer, and one written for a project with a note naming the person’s settings of that plugin it hides there. Runs only when the person asked to change settings. The running NOTREcode server applies it at once (a new generation) unless the setting is restart-only; the result says which.',
  input: Schema.Struct({ key: Schema.String, value: Schema.Json, ...WriteInput }),
  output: SetResult,
  error: WriteErrors,
})

export const configUnset = defineOperation({
  id: 'config.unset',
  kind: 'mutation',
  asksAs: 'resets a setting',
  exposure: ['admin'],
  description: 'Remove one setting from a layer so it inherits again (reset to default). Runs only when the person asked.',
  input: Schema.Struct({ key: Schema.String, ...WriteInput }),
  output: SetResult,
  error: WriteErrors,
})

/** How a change was made: a set or unset, a revert or undo of an earlier change, an import, or a whole-file write. */
const changeVias = ['set', 'unset', 'revert', 'undo', 'import', 'write'] as const
export const ChangeVia = Schema.Literals(changeVias)

/**
 * One remembered settings change: Settings › History lists them and `config.revert` puts one back as a new change.
 * Values only, never secrets: a secret setting holds a `secret:ALIAS` reference.
 */
export const HistoryEntry = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  scope: WriteScope,
  /** The written file, as the store names it: a revert puts the value back only while that file is still the target. */
  location: Schema.String,
  /** The profile a profile-scoped change wrote. */
  profile: Schema.optional(Schema.String),
  /** The value before the change; absent when the key was not set there. */
  before: Schema.optional(Schema.Json),
  /** The value the change left; absent for an unset. */
  after: Schema.optional(Schema.Json),
  /** The thread a thread-scoped change named. */
  thread: Schema.optional(Schema.String),
  at: Schema.Number,
  /** Who made it: the caller's own kind (`human`, `agent`, `mcp`, `automation`…) and id, never the person it acted for. */
  by: Schema.Struct({ kind: Schema.String, id: Schema.String }),
  /** The person or service a caller that is not acting for itself made it for. */
  onBehalfOf: Schema.optional(Schema.Struct({ kind: Schema.String, id: Schema.String })),
  via: ChangeVia,
  /** The change a revert or undo put back. */
  revertOf: Schema.optional(Schema.String),
})
export type HistoryEntry = typeof HistoryEntry.Type

/** A change as `config.history` lists it: the entry, and the later change that reverted it, if one did. */
export const HistoryRow = Schema.Struct({
  ...HistoryEntry.fields,
  revertedBy: Schema.NullOr(Schema.String),
  /** Whether Revert can put the old value back: the file still holds the value this change left. */
  revertable: Schema.Boolean,
  /** The value there now, when it moved on since this change (so Revert would overwrite it); absent otherwise. */
  current: Schema.optional(Schema.Json),
})
export type HistoryRow = typeof HistoryRow.Type

export const configHistory = defineOperation({
  id: 'config.history',
  kind: 'query',
  exposure: ['default'],
  description:
    'The settings changes this installation remembers, newest first: each with its key, layer (installation, profile, project or thread), the value before and after, who made it and how (set, unset, revert, undo, import, write), and the change that reverted it. Filter by key, layer or profile.',
  input: Schema.Struct({
    key: Schema.optionalKey(Schema.String).annotate({ description: 'Only the changes whose setting key contains this text.' }),
    scope: Schema.optionalKey(WriteScope).annotate({ description: 'Only the changes written to this layer.' }),
    profile: Schema.optionalKey(Schema.String).annotate({ description: 'Only the changes written to this profile.' }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Array(HistoryRow),
  error: WriteErrors,
})

export const RevertResult = Schema.Struct({ reverted: SetResult, hint: Schema.String })
export type RevertResult = typeof RevertResult.Type

export const configRevert = defineOperation({
  id: 'config.revert',
  kind: 'mutation',
  asksAs: 'undoes a change of the settings',
  exposure: ['admin'],
  description:
    'Revert the value one remembered change replaced (its id from config.history), as a new change in the same file; the history keeps both. A value changed again since is left alone and named. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.String.annotate({ description: 'The change to revert, as config.history lists it.' }) }),
  output: RevertResult,
  error: WriteErrors,
})

export const UndoResult = Schema.Struct({
  /** The write that put the previous value back; `null` when there was nothing to undo. */
  undone: Schema.NullOr(SetResult),
  hint: Schema.String,
})
export type UndoResult = typeof UndoResult.Type

export const configUndo = defineOperation({
  id: 'config.undo',
  kind: 'mutation',
  asksAs: 'undoes a change of the settings',
  exposure: ['admin'],
  description:
    'Reverts the value the last config.set or config.unset replaced, in the file that write changed (the last one in `scope` when given). A value changed by hand since is left alone and named. Runs only when the person asked.',
  input: Schema.Struct({
    scope: Schema.optionalKey(WriteScope).annotate({ description: 'Undo the last change in this layer only: installation, profile, project or thread.' }),
  }),
  output: UndoResult,
  error: WriteErrors,
})

export const DiffEntry = Schema.Struct({
  key: Schema.String,
  value: Schema.Json,
  default: Schema.Json,
  hasDefault: Schema.Boolean,
  source: ValueSource,
  layers: Schema.Array(LayerValue),
  apply: ApplyMode,
})
export type DiffEntry = typeof DiffEntry.Type

export const DiffGroup = Schema.Struct({ plugin: Schema.String, settings: Schema.Array(DiffEntry) })

export const configDiff = defineOperation({
  id: 'config.diff',
  kind: 'query',
  exposure: ['default'],
  description: 'Everything that differs from the defaults (every setting a file or the environment sets), grouped by plugin, with its source.',
  input: Schema.Struct({ plugins: Schema.optionalKey(Schema.Array(Schema.String)), ...Where }),
  output: Schema.Struct({
    groups: Schema.Array(DiffGroup),
    count: Schema.Int,
  }),
  error: ReadErrors,
})

export const SearchHit = Schema.Struct({ setting: EffectiveSetting, score: Schema.Number })

export const configSearch = defineOperation({
  id: 'config.search',
  kind: 'query',
  exposure: ['default'],
  description:
    'Find settings by key, plugin or description: every word must match (case and accents ignored). `@modified` in the query, or `modified: true`, keeps only non-defaults.',
  input: Schema.Struct({
    query: Schema.String,
    modified: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
    ...Where,
  }),
  output: Schema.Struct({ hits: Schema.Array(SearchHit), total: Schema.Int }),
  error: ReadErrors,
})

/** One exported value: the layer that set it and the value, never a secret (only `secret:ALIAS` references). */
export const ExportedSetting = Schema.Struct({ key: Schema.String, scope: ConfigScope, value: Schema.Json })
export type ExportedSetting = typeof ExportedSetting.Type

export const ExportedPlugins = Schema.Struct({
  /** Built-ins whose switch differs from its default (every built-in with `full: true`): what the importing side needs to change. */
  builtin: Schema.Array(Schema.Struct({ id: Schema.String, enabled: Schema.Boolean, enabledByDefault: Schema.Boolean })),
  /** Plugin directories the configuration loads hot plugins from. */
  directories: Schema.Array(Schema.String),
  /** `plugins.list`'s rows when a plugin manager serves it: installed and hot plugins only (built-ins too with `full: true`). */
  installed: Schema.NullOr(Schema.Json),
})
export type ExportedPlugins = typeof ExportedPlugins.Type

/** The parts of a setup beyond settings, each owned by the plugin that stores it and carrying its own version. */
export const SectionName = Schema.Literals(['layouts', 'themes', 'packs', 'skills', 'compositions'])
export type SectionName = typeof SectionName.Type

/** Named panel layout presets (docklayout), with the exporting device's own arrangement as one more preset. */
export const LayoutsSection = Schema.Struct({
  version: Schema.Literal(1),
  presets: Schema.Array(Schema.Struct({ name: Schema.String, document: Schema.Json })),
})
export type LayoutsSection = typeof LayoutsSection.Type

/** Installed packs by name and the source each was installed from (`null`: saved on that side, no source to install from). */
export const PacksSection = Schema.Struct({
  version: Schema.Literal(1),
  packs: Schema.Array(Schema.Struct({ name: Schema.String, source: Schema.NullOr(Schema.String) })),
})
export type PacksSection = typeof PacksSection.Type

/** Skills the user installed (not a pack's, not a project's), each folder's files as text. */
export const SkillsSection = Schema.Struct({
  version: Schema.Literal(1),
  skills: Schema.Array(Schema.Struct({ name: Schema.String, files: Schema.Record(Schema.String, Schema.String) })),
})
export type SkillsSection = typeof SkillsSection.Type

/** The installation's active stored composition (compositions): an import proposes it, a person approves it. */
export const CompositionsSection = Schema.Struct({
  version: Schema.Literal(1),
  document: Schema.NullOr(Schema.Json),
})
export type CompositionsSection = typeof CompositionsSection.Type

export const ExportedSections = Schema.Struct({
  layouts: Schema.optionalKey(LayoutsSection),
  packs: Schema.optionalKey(PacksSection),
  skills: Schema.optionalKey(SkillsSection),
  compositions: Schema.optionalKey(CompositionsSection),
})
export type ExportedSections = typeof ExportedSections.Type

/** A section that was asked for and left out: its owner is off, or it is not stored as data yet. */
export const SkippedSection = Schema.Struct({ section: SectionName, reason: Schema.String })
export type SkippedSection = typeof SkippedSection.Type

/**
 * One item of a section an import writes through its owner: a preset saved, a pack installed, a skill added, a
 * composition proposed for a person to approve.
 */
export const SectionChange = Schema.Struct({
  section: SectionName,
  item: Schema.String,
  action: Schema.Literals(['set', 'install', 'propose', 'unchanged', 'skipped']),
  hint: Schema.NullOr(Schema.String),
})
export type SectionChange = typeof SectionChange.Type

export const configExportFormat = 'notrecode.config'
export const configExportVersion = 1

/** The shareable document. Versioned: an importer refuses a `version` it does not know, with the upgrade hint. */
export const ConfigExport = Schema.Struct({
  pluginData: Schema.optionalKey(PluginKvData),
  format: Schema.Literal(configExportFormat),
  version: Schema.Literal(configExportVersion),
  exportedAt: Schema.String,
  selection: Schema.Struct({ plugins: Schema.NullOr(Schema.Array(Schema.String)), keys: Schema.NullOr(Schema.Array(Schema.String)) }),
  settings: Schema.Array(ExportedSetting),
  plugins: Schema.NullOr(ExportedPlugins),
  /** The sections asked for beyond settings (`config.export` `sections`); absent when none was. */
  sections: Schema.optionalKey(ExportedSections),
  /** The `secret:ALIAS` references the settings use: the importing side provides their values (`NOTRECODE_SECRET_<ALIAS>`). */
  secrets: Schema.Array(Schema.String),
})
export type ConfigExport = typeof ConfigExport.Type

export const ExportResult = Schema.Struct({
  document: ConfigExport,
  /** `notre1.<base64url gzip>` when the document is small enough to paste (`config.shareMaxBytes`), else `null`. */
  share: Schema.NullOr(Schema.String),
  bytes: Schema.Int,
  /** Values that looked like a credential and were replaced by a `secret:` placeholder instead of being exported. */
  redacted: Schema.Array(Schema.String),
  /** Sections asked for and left out, with why. */
  skipped: Schema.Array(SkippedSection),
  /**
   * Absolute paths outside this home, left out: they name nothing on another machine. A path inside the home travels as
   * `<home>/…` and an import puts the importing home in its place.
   */
  machinePaths: Schema.Array(Schema.String),
})
export type ExportResult = typeof ExportResult.Type

export const configExport = defineOperation({
  id: 'config.export',
  kind: 'query',
  exposure: ['admin'],
  description:
    'A versioned, shareable document of what differs from the defaults: all of it, some plugins or some keys. Secrets are never exported, only their secret:ALIAS references. Also a short share string for small profiles.',
  input: Schema.Struct({
    plugins: Schema.optionalKey(Schema.Array(Schema.String)),
    keys: Schema.optionalKey(Schema.Array(Schema.String)),
    /** Which file layers to export. Default: installation and project. */
    scopes: Schema.optionalKey(Schema.Array(Schema.Literals(['installation', 'project']))),
    /** Default true: the built-in switches, plugin directories and the plugin manager's installed list. */
    includePlugins: Schema.optionalKey(Schema.Boolean),
    /** Default false: only switches that differ from their default and non-built-in plugins, so share strings stay short. `true` lists every built-in and every `plugins.list` row. */
    full: Schema.optionalKey(Schema.Boolean),
    sections: Schema.optionalKey(Schema.Array(SectionName)).annotate({
      description:
        'Parts beyond settings to add, each read through the plugin that owns it: layouts (presets), packs, skills, compositions, themes. Default: none.',
    }),
    device: Schema.optionalKey(Schema.String).annotate({
      description: 'With the layouts section: this device’s own layout travels as the "Current layout" preset (another device’s never does).',
    }),
    project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  output: ExportResult,
  error: ReadErrors,
})

export const ImportChange = Schema.Struct({
  key: Schema.String,
  plugin: Schema.String,
  scope: ConfigScope,
  action: Schema.Literals(['set', 'unset', 'unchanged']),
  from: Schema.NullOr(Schema.Json),
  to: Schema.NullOr(Schema.Json),
  apply: ApplyMode,
})
export type ImportChange = typeof ImportChange.Type

export const UnknownPlugin = Schema.Struct({ id: Schema.String, keys: Schema.Array(Schema.String), hint: Schema.String })

/**
 * A plugin `install` brings in from the document's own source: before the apply `integrity` is `null`; once installed
 * it is the content hash the plugin manager recorded.
 */
export const PluginInstall = Schema.Struct({
  id: Schema.String,
  source: Schema.String,
  version: Schema.NullOr(Schema.String),
  integrity: Schema.NullOr(Schema.String),
})
export type PluginInstall = typeof PluginInstall.Type

/** Permissions the document's side granted an installed plugin that this side has not: a person grants them, an import never does. */
export const PendingGrant = Schema.Struct({ id: Schema.String, permissions: Schema.Array(Schema.String), hint: Schema.String })

export const ImportResult = Schema.Struct({
  pluginKeys: Schema.optionalKey(Schema.Int),
  applied: Schema.Boolean,
  mode: Schema.Literals(['merge', 'replace']),
  changes: Schema.Array(ImportChange),
  /** Plugins the document configures or lists as installed that this installation does not have, with how to install them. */
  unknownPlugins: Schema.Array(UnknownPlugin),
  /** With `install`: the missing plugins installed (or, in a preview, to install) before their settings apply. */
  installs: Schema.Array(PluginInstall),
  pendingGrants: Schema.Array(PendingGrant),
  /** The document's sections, item by item, as their owners would apply them. */
  sections: Schema.Array(SectionChange),
  /** Referenced secrets this installation cannot resolve yet. */
  missingSecrets: Schema.Array(Schema.String),
  restartRequired: Schema.Boolean,
  hint: Schema.String,
  live: Schema.NullOr(Applied),
})
export type ImportResult = typeof ImportResult.Type

export const configImport = defineOperation({
  id: 'config.import',
  kind: 'mutation',
  asksAs: { does: 'imports settings', onlyWith: ['apply'] },
  exposure: ['admin'],
  description:
    'Preview, then apply, a config export (document or share string). Without apply it changes nothing and returns what differs. `apply: true` needs `confirm: true` and runs only when the person asked. `merge` keeps local settings the document does not name; `replace` unsets them within the selected plugins.',
  input: Schema.Struct({
    document: Schema.optionalKey(Schema.Json),
    share: Schema.optionalKey(Schema.String),
    plugins: Schema.optionalKey(Schema.Array(Schema.String)),
    sections: Schema.optionalKey(Schema.Array(SectionName)).annotate({
      description: 'Which of the document’s sections to import (layouts, packs, skills, compositions). Default: every section it carries.',
    }),
    mode: Schema.optionalKey(Schema.Literals(['merge', 'replace'])),
    install: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'Also install the plugins the document lists that this installation lacks, from the source the document names, then apply their settings in the same run. Permissions are never granted by an import.',
    }),
    apply: Schema.optionalKey(Schema.Boolean),
    confirm: Schema.optionalKey(Schema.Boolean),
    project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  output: ImportResult,
  error: Schema.Union([ConfigImportInvalid, ConfigConfirmationRequired, ConfigValueInvalid, ConfigStoreFailure, ConfigScopeRefused]),
})

export const WriteResult = Schema.Struct({
  scope: ConfigScope,
  location: Schema.String,
  changes: Schema.Array(ImportChange),
  restartRequired: Schema.Boolean,
  live: Schema.NullOr(Applied),
})
export type WriteResult = typeof WriteResult.Type

export const configWrite = defineOperation({
  id: 'config.write',
  kind: 'mutation',
  description:
    'Replace a whole layer file with a document after validating every key (the editor flow of `notre config edit`). Nothing is written when it is invalid. Runs only when the person asked.',
  input: Schema.Struct({ document: Schema.Json, dryRun: Schema.optionalKey(Schema.Boolean), ...ScopeInput }),
  output: WriteResult,
  error: WriteErrors,
})

export const configLocation = defineOperation({
  id: 'config.location',
  kind: 'query',
  description: "Where a layer's settings are stored (a file path for the file store) and its current raw document.",
  input: Schema.Struct({ ...ScopeInput }),
  output: Schema.Struct({ scope: ConfigScope, location: Schema.String, document: Schema.Json }),
  error: Schema.Union([ConfigStoreFailure, ConfigScopeRefused]),
})

export const ConfigChange = Schema.Struct({ key: Schema.String, scope: WriteScope, value: Schema.NullOr(Schema.Json) })
export type ConfigChange = typeof ConfigChange.Type

export const configChanges = defineOperation({
  id: 'config.changes',
  kind: 'subscription',
  exposure: ['ui'],
  description: 'Every setting this process writes (set, unset, import, write), as it is written: what a live reader or a live-applying plugin follows.',
  input: Schema.Struct({}),
  output: ConfigChange,
})

export const operations = [
  configSchema,
  configGet,
  configValues,
  configSet,
  configUnset,
  configUndo,
  configHistory,
  configRevert,
  configDiff,
  configSearch,
  configExport,
  configImport,
  configWrite,
  configLocation,
  configChanges,
]
