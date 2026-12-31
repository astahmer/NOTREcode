import { defineOperation } from '@notrecode/kernel/operation'
import { PluginSurface } from '@notrecode/runtime-contracts/plugin-surface'
import { PluginTag } from '@notrecode/runtime-contracts/plugin-tag'
import { SettingsCategory } from '@notrecode/runtime-contracts/settings-category'
import { Schema } from 'effect'
import { PluginPlacement } from './schemas.ts'

/**
 * The contracts of `plugins.list`, `plugins.enable` and `plugins.disable`. The core runtime serves a minimal version of
 * the three (`plugin-switch.ts`), so turning the plugin manager off never removes the way back; the plugin-manager
 * built-in replaces them with its full version (requirements, grants, dependents, onboarding).
 */

/**
 * One permission the user accepted: `fs.read:<path>`, `fs.write:<path>`, `process`, `net`, `secret:<ALIAS>`,
 * `operation:<id or prefix.*>`, or `trusted` (run in-process with full access; never requested by a manifest).
 */
export const GrantToken = Schema.String.check(
  Schema.isPattern(/^(?:trusted|process|net|fs\.(?:read|write):.+|secret:[A-Za-z0-9_.-]+|operation:[A-Za-z0-9*][A-Za-z0-9._*-]*)$/, {
    message: 'a grant is trusted, process, net, fs.read:<path>, fs.write:<path>, secret:<ALIAS> or operation:<id>',
  }),
)

export const PluginKind = Schema.Literals(['builtin', 'installed', 'hot'])
export type PluginKind = typeof PluginKind.Type

/**
 * `enabled`: configured on and serving. `settings-only`: configured on but built from config alone, so it loads no plugin
 * code (`web` holds the theme). `not-installed`: configured on, but this build does not ship its package. `disabled`:
 * configured off. `failed`: configured on but not serving (see `diagnostics`). `pending`: configured on, but this process
 * does not load plugin files (`plugins.load: off`).
 */
export const PluginStatus = Schema.Literals(['enabled', 'settings-only', 'not-installed', 'disabled', 'failed', 'pending'])
export type PluginStatus = typeof PluginStatus.Type

export const ConfigScope = Schema.Literals(['installation', 'project'])
export type ConfigScope = typeof ConfigScope.Type

export const Requirement = Schema.Struct({
  kind: Schema.Literals(['plugin', 'operation', 'runtime', 'resource']),
  id: Schema.String,
  /** What the manifest asks for: a version range, `on PATH`, `set`, `512 MB`. */
  wanted: Schema.optionalKey(Schema.String),
  /** What this installation has: the installed version, `missing`, `not set`, `256 MB`. */
  found: Schema.optionalKey(Schema.String),
  /** What to run to satisfy it. */
  fix: Schema.String,
})
export type Requirement = typeof Requirement.Type

export const PluginSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  kind: PluginKind,
  status: PluginStatus,
  version: Schema.NullOr(Schema.String),
  /** Built-in: `builtin`; installed: the source as requested; hot: the plugin file (`installation/greeter.plugin.ts`). */
  source: Schema.String,
  /** Operation ids the plugin serves in this generation (or declares, when it is not loaded). */
  exposes: Schema.Array(Schema.String),
  /** Installed manifest group paths (space-separated) and their one-letter shorthands. */
  cliGroupAliases: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /**
   * Operation ids it may call beyond the ones it serves: what its manifest declares under `capabilities.access.operations`
   * (in-process) plus the `operation:` grants the user recorded (isolated). A plugin's own sandboxed frame is granted them.
   */
  calls: Schema.Array(Schema.String),
  permissions: Schema.Array(Schema.String),
  /** Requirements that are not met right now. */
  missing: Schema.Array(Requirement),
  /** Where the manifest says it runs. Only `local` has a loader today (plans/14 K6). */
  placement: PluginPlacement,
  configurable: Schema.Boolean,
  /** The Settings heading the Plugins page lists it under (`null`: an installed plugin that declares none). */
  area: Schema.NullOr(SettingsCategory),
  /** What it is about, beyond its area (manifest `tags`); empty when it declares none. */
  tags: Schema.Array(PluginTag),
  /** A design-system icon name; `null`: its area's glyph. */
  icon: Schema.NullOr(Schema.String),
  /** How many screenshots its manifest declares. */
  screenshots: Schema.Number,
  /** It cannot be turned off. */
  core: Schema.Boolean,
  /** The surfaces it hosts: each one hides its switch and names the command that turns it off instead. */
  hosts: Schema.Array(PluginSurface),
  /** Pending onboarding steps. */
  onboarding: Schema.Number,
  diagnostics: Schema.Array(Schema.String),
})
export type PluginSummary = typeof PluginSummary.Type

export const GenerationChange = Schema.Struct({
  generation: Schema.Number,
  added: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  changed: Schema.Array(Schema.String),
})
export type GenerationChange = typeof GenerationChange.Type

/** A file the operation wrote, so every channel can show what changed on disk. */
export const FileChange = Schema.Struct({ file: Schema.String, change: Schema.String })
export type FileChange = typeof FileChange.Type

/** What a change leaves behind that the user may want to act on, from the plugin that knows: a message and one command. */
const ChangeFollowUp = Schema.Struct({ plugin: Schema.String, message: Schema.String, next: Schema.String })

export const ChangeResult = Schema.Struct({
  id: Schema.String,
  files: Schema.Array(FileChange),
  generation: GenerationChange,
  /** Added by other plugins' `finalize` on the change, e.g. the processes that keep running once `processes` is disabled. */
  followUps: Schema.optionalKey(Schema.Array(ChangeFollowUp)),
  /** A disable `withDependents`: every plugin it turned off, in the order that turns them back on (requirements first). */
  turnedOff: Schema.optionalKey(Schema.Array(Schema.String)),
  /** An enable: every plugin it turned on with the one asked for (its requirements, transitively), requirements first. */
  turnedOn: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const ConfigIssue = Schema.Struct({ path: Schema.String, message: Schema.String })
export type ConfigIssue = typeof ConfigIssue.Type

export class PluginNotFound extends Schema.TaggedError<PluginNotFound>()('PluginNotFound', {
  id: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class PluginRequirementsMissing extends Schema.TaggedError<PluginRequirementsMissing>()('PluginRequirementsMissing', {
  id: Schema.String,
  missing: Schema.Array(Requirement),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class PluginConfigInvalid extends Schema.TaggedError<PluginConfigInvalid>()('PluginConfigInvalid', {
  id: Schema.String,
  issues: Schema.Array(ConfigIssue),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Fetching, reading or writing a plugin failed (network, git, npm, a bad manifest, a lockfile mismatch, a rejected generation). */
export class PluginOperationFailed extends Schema.TaggedError<PluginOperationFailed>()('PluginOperationFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The plugin asks for permissions the caller did not grant: re-run with `grant` listing them (the CLI asks, or `--yes`). */
export class PluginPermissionsMissing extends Schema.TaggedError<PluginPermissionsMissing>()('PluginPermissionsMissing', {
  id: Schema.String,
  requested: Schema.Array(Schema.String),
  missing: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export const PluginManagerError = Schema.Union([
  PluginNotFound,
  PluginRequirementsMissing,
  PluginConfigInvalid,
  PluginOperationFailed,
  PluginPermissionsMissing,
])
export type PluginManagerError = typeof PluginManagerError.Type

/** Where a switch is saved: a config file, or `profile`, the active user profile's own file (a built-in one is refused). */
export const SwitchScope = Schema.Literals(['installation', 'project', 'profile'])
export type SwitchScope = typeof SwitchScope.Type

const SwitchScopeInput = {
  scope: Schema.optionalKey(SwitchScope).annotate({
    description: "installation (default), project, or profile: the active user profile's own file, so the switch travels with it.",
  }),
}

export const pluginsList = defineOperation({
  id: 'plugins.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'Every plugin: built-in, installed and hot, with status (enabled, settings-only, not-installed, disabled, failed, pending), version, source, the operations it exposes and may call, unmet requirements and diagnostics. `query` filters by id, name or description.',
  input: Schema.Struct({
    query: Schema.optionalKey(Schema.String),
    onboarding: Schema.optionalKey(Schema.Boolean).annotate({
      description: "false skips each enabled plugin's setup checks (every `onboarding` count reads 0): the quicker read a page booting its views takes.",
    }),
  }),
  output: Schema.Array(PluginSummary),
  error: PluginManagerError,
})

export const pluginsEnable = defineOperation({
  id: 'plugins.enable',
  kind: 'mutation',
  asksAs: 'switches a plugin on',
  exposure: ['admin'],
  description:
    'Enable a plugin in the installation (default), project or active profile config and load it live. The plugins it requires that are off are turned on with it (transitively, the result names them in `turnedOn`), unless the person switched one of them off by hand: that one is reported as missing with the command to run. Fails with the missing requirements and how to fix them, or with the permissions to grant. `grant` adds accepted permissions to an installed plugin. Runs only when the user asked.',
  input: Schema.Struct({ id: Schema.String, ...SwitchScopeInput, grant: Schema.optionalKey(Schema.Array(GrantToken)) }),
  output: ChangeResult,
  error: PluginManagerError,
})

export const pluginsDisable = defineOperation({
  id: 'plugins.disable',
  kind: 'mutation',
  asksAs: 'switches a plugin off',
  exposure: ['admin'],
  description:
    'Disable a plugin in the installation (default), project or active profile config and unload it live. A plugin other plugins require is refused unless `withDependents: true` turns them off with it (`plugins.impact` lists them first); the result names every plugin turned off. Runs only when the user asked.',
  input: Schema.Struct({
    id: Schema.String,
    ...SwitchScopeInput,
    withDependents: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Also turn off the plugins that require it (`plugins.impact` lists them). No default: without it such a disable is refused.',
    }),
  }),
  output: ChangeResult,
  error: PluginManagerError,
})
