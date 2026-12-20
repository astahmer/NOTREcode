import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { HistoryEntry } from '@notrecode/plugin-host/contracts'
import { ChangeResult, PluginStatus, PluginSummary as FullSummary } from '@notrecode/runtime/plugin-switch-contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Result, Schema, Struct } from 'effect'

/** As much of `PluginSummary` as a row reads; `core` and `hosts` may be left out by a host that predates them. */
const PluginSummary = Schema.Struct({
  ...Struct.pick(FullSummary.fields, ['id', 'name', 'kind', 'status', 'version', 'source', 'exposes', 'missing', 'diagnostics']),
  core: Schema.optionalKey(FullSummary.fields.core),
  hosts: Schema.optionalKey(FullSummary.fields.hosts),
})

/** What a disable leaves for the person to do, from the plugin that knows (`ChangeResult.followUps`). */
const Disabled = Schema.Struct(Struct.pick(ChangeResult.fields, ['followUps']))

/** The follow-ups of a disable as one line, like the CLI's `… Next: …`; empty when nothing was left behind. */
const followUpsText = (output: Schema.Json): string =>
  (ScreenSpecs.decode(Disabled, output).followUps ?? []).map(followUp => `${followUp.message} · next: ${followUp.next}`).join(' · ')

/** One config file's word on a plugin, as `plugins.info` answers it (`ScopeSettings` in this plugin's contracts). */
const ScopeSettings = Schema.Struct({ enabled: Schema.NullOr(Schema.Boolean), config: Schema.NullOr(Schema.Json) })

/**
 * As much of `plugins.info` as the detail reads. The summary fields come from the runtime's contract; the rest is spelled
 * here, because this plugin's contracts module loads the triggers contracts and every terminal test would load them too.
 */
const PluginDetail = Schema.Struct({
  ...Struct.pick(FullSummary.fields, ['description', 'status', 'kind', 'version', 'source', 'exposes', 'missing', 'diagnostics']),
  config: Schema.NullOr(Schema.Json),
  requires: Schema.Array(Schema.String),
  settings: Schema.Struct({ installation: ScopeSettings, project: Schema.NullOr(ScopeSettings) }),
  steps: Schema.Array(Schema.Struct({ title: Schema.String, status: Schema.String, hint: Schema.String })),
})

/** One `plugins.history` entry: an attempt to serve a set of plugin files, and what it holds. */
const Version = Schema.Struct(Struct.pick(HistoryEntry.fields, ['id', 'status', 'files', 'reason']))

const PluginRow = Schema.Struct({ id: Schema.String, locked: Schema.optionalKey(Schema.Boolean) })
const VersionRow = Schema.Struct({ to: Schema.Number })

const pluginOf = (row: ScreenRow) => ScreenSpecs.decode(PluginRow, row.data)
const versionOf = (row: ScreenRow) => ScreenSpecs.decode(VersionRow, row.data)

/** Whether a row names a plugin (the keys that act on one plugin's settings) or one of its file versions. */
const isPluginRow = (row: ScreenRow) => Result.isSuccess(Schema.decodeUnknownResult(PluginRow)(row.data))
const isVersionRow = (row: ScreenRow) => Result.isSuccess(Schema.decodeUnknownResult(VersionRow)(row.data))

/** A plugin at a glance: serving, settings only, configured off, broken, or waiting for a host that loads plugin files. */
const glyphs = {
  enabled: '●',
  'settings-only': '·',
  'not-installed': '○',
  disabled: '○',
  failed: '✗',
  pending: '◌',
} satisfies Record<PluginStatus, string>

/** A version as the history records it: the one serving, one that served before it, one that never loaded, one reverted away from. */
const versionGlyphs = {
  active: '●',
  good: '·',
  rejected: '✗',
  reverted: '↺',
} satisfies Record<Schema.Schema.Type<typeof Version>['status'], string>

/** The versions this history holds, oldest first, without the entries that hold no file (a boot with no plugin files). */
const versionsOf = (output: Schema.Json | undefined): ReadonlyArray<Schema.Schema.Type<typeof Version>> =>
  output === undefined ? [] : ScreenSpecs.decode(Schema.Array(Version), output).filter(entry => Object.keys(entry.files).length > 0)

const filesText = (files: Readonly<Record<string, string>>) => {
  const names = Object.keys(files)
  return names.length === 1 ? (names[0] ?? '') : `${names.length} files`
}

const rows = (output: Schema.Json, also?: Schema.Json): ReadonlyArray<ScreenRow> => {
  const versions = versionsOf(also)
  const plugins = ScreenSpecs.decode(Schema.Array(PluginSummary), output).map(plugin => ({
    key: plugin.id,
    label: `${glyphs[plugin.status]} ${plugin.name}`,
    detail: `${plugin.kind} · ${plugin.version ?? 'no version'} · ${TextKit.plural({ count: plugin.exposes.length, one: 'op' })}${
      plugin.status === 'settings-only' || plugin.status === 'not-installed' ? ` · ${statusText(plugin.status)}` : ''
    }${plugin.missing.length === 0 ? '' : ` · ${plugin.missing.length} missing`}${
      plugin.status === 'failed' ? ` · ${plugin.diagnostics[0] ?? 'not serving'}` : ''
    }`,
    section: plugin.status,
    // The terminal offers no Disable for a core plugin or one that hosts it (owner r26 #6): `notre plugins disable` still does.
    data: { id: plugin.id, locked: plugin.core === true || plugin.hosts?.includes('tui') === true },
  }))
  // Newest first: the version a person goes back to is under the one serving now.
  const history = [...versions].reverse().map(entry => ({
    key: `version:${entry.id}`,
    label: `${versionGlyphs[entry.status]} #${entry.id} ${entry.status}`,
    detail: `${filesText(entry.files)}${entry.reason === undefined ? '' : ` · ${entry.reason}`}`,
    section: 'versions',
    data: { to: entry.id },
  }))
  return [...plugins, ...history]
}

/** A status as a person reads it: `settings-only` is a neutral state, not a hyphenated identifier. */
const statusText = (status: PluginStatus) => status.replace('-', ' ')

/** What a scope's settings say: unset (the plugin's defaults), on, or off, with its own config. */
const scopeText = (scope: { readonly enabled: boolean | null; readonly config: Schema.Json }) => {
  const state = scope.enabled === null ? 'inherits' : scope.enabled ? 'on' : 'off'
  return `${state}${scope.config === null ? '' : ' with a config'}`
}

/** One plugin in full: what it serves, what it requires, its config and the onboarding steps it still wants. */
const infoText = (output: Schema.Json): string => {
  const detail = ScreenSpecs.decode(PluginDetail, output)
  const exposes = detail.exposes.length === 0 ? 'no operation' : `${detail.exposes.length} operations`
  return [
    detail.description,
    '',
    `${statusText(detail.status)} · ${detail.kind} · ${detail.version ?? 'no version'}`,
    `source: ${detail.source}`,
    `serves: ${exposes}${detail.exposes.length === 0 ? '' : ` (${detail.exposes.slice(0, 5).join(', ')}${detail.exposes.length > 5 ? ', …' : ''})`}`,
    `config: ${detail.config === null ? 'the defaults' : JSON.stringify(detail.config)}`,
    ...(detail.requires.length === 0 ? [] : [`requires: ${detail.requires.join(', ')}`]),
    ...detail.missing.map(
      requirement => `missing ${requirement.kind} ${requirement.id}${requirement.wanted === undefined ? '' : ` (${requirement.wanted})`} → ${requirement.fix}`,
    ),
    `settings: installation ${scopeText(detail.settings.installation)}${
      detail.settings.project === null ? '' : ` · project ${scopeText(detail.settings.project)}`
    }`,
    ...(detail.steps.length === 0 ? [] : ['onboarding:', ...detail.steps.map(step => ` ${step.status} ${step.title} — ${step.hint}`)]),
    ...detail.diagnostics,
  ].join('\n')
}

/**
 * Every plugin grouped by whether it serves, then the plugin file versions the history holds (Tab moves between the
 * groups): `i` its detail, `e` / `x` to switch it on or off, `c` its config form, `r` to serve a version again.
 */
const pluginsScreen: ScreenSpec = {
  id: 'plugins',
  title: 'Plugins',
  slash: 'plugins',
  load: { operation: 'plugins.list', input: () => ({}) },
  also: {
    operation: 'plugins.history',
    input: () => ({}),
    // Only a host that loaded a plugin file holds versions, and only it answers `plugins.history`: a connection that
    // loads no plugin file (the SDK's default) would otherwise fail the whole screen.
    when: output => ScreenSpecs.decode(Schema.Array(PluginSummary), output).some(plugin => plugin.kind === 'hot'),
  },
  rows,
  actions: [
    {
      key: 'i',
      label: 'Info',
      operation: 'plugins.info',
      input: row => ({ id: pluginOf(row).id }),
      confirm: false,
      after: 'result',
      format: infoText,
      appliesTo: isPluginRow,
    },
    {
      key: 'e',
      label: 'Enable',
      operation: 'plugins.enable',
      input: row => ({ id: pluginOf(row).id }),
      confirm: true,
      after: 'reload',
      appliesTo: isPluginRow,
    },
    {
      key: 'x',
      label: 'Disable',
      operation: 'plugins.disable',
      input: row => ({ id: pluginOf(row).id }),
      confirm: true,
      after: 'reload',
      format: followUpsText,
      appliesTo: row => isPluginRow(row) && pluginOf(row).locked !== true,
    },
    {
      // The form opens on this row's id, holding `config: null` (the defaults): the person edits it and presses Enter.
      key: 'c',
      label: 'Config',
      operation: 'plugins.configure',
      input: row => ({ id: pluginOf(row).id, config: null }),
      confirm: false,
      after: 'form',
      appliesTo: isPluginRow,
    },
    {
      // The row is one version of the plugin files: serving it again writes that version back to disk first.
      key: 'r',
      label: 'Revert',
      operation: 'plugins.revert',
      input: row => ({ to: versionOf(row).to, restoreFiles: true }),
      confirm: true,
      after: 'reload',
      appliesTo: isVersionRow,
    },
  ],
}

export default pluginsScreen
