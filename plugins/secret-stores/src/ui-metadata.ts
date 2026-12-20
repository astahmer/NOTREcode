import { secretReferenceFormat } from '@notrecode/runtime-contracts/secret-reference'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Secrets panel: the browser over `secrets.list`, with reveal, copy, store and remove beside each alias. One panel
 * at most: its machine, folder and scope pickers are the whole state, and a second copy would only show the same keys.
 */
export const secretsPanel = {
  _tag: 'PanelKind',
  plugin: 'secret-stores',
  id: 'secrets',
  title: 'Secrets',
  description: 'Every secret:ALIAS this machine or a paired server holds: reveal, copy, store or remove one.',
  keywords: 'api keys env variables credentials',
  icon: 'key',
  multiple: false,
  pageColumn: 'lane',
  // Opened while the bubbles chose a project, it reads that project's config layer (views-and-projects VP21); its own
  // project picker still changes it.
  params: ['project'],
  project: 'opens',
  source: { _tag: 'Island', module: '@notrecode/secret-stores/ui/secrets' },
} satisfies UiContribution

/** Settings › Secrets ↗: a link to the panel (Settings holds configuration only); the store order stays a settings page. */
export const secretsSettingsLink = {
  _tag: 'SettingsSection',
  plugin: 'secret-stores',
  id: 'secrets.settings',
  title: 'Secrets',
  group: 'harness',
  category: 'models',
  rank: 5,
  keywords: 'api keys env variables credentials',
  icon: 'key',
  opens: 'secrets',
} satisfies UiContribution

/**
 * Every `secret:ALIAS` field of any plugin's settings (Schema format `secret-ref`) draws with this picker: Set or Missing,
 * pick an alias, or store a new one. With `secrets.list` not served the field falls back to the form's own control for
 * the format (a plain `secret:` box).
 */
export const secretReferenceControl = {
  _tag: 'SettingControl',
  plugin: 'secret-stores',
  id: 'secrets.reference',
  kind: secretReferenceFormat,
  title: 'Secret',
  requires: ['secrets.list'],
  source: { _tag: 'Island', module: '@notrecode/secret-stores/ui/secret-picker' },
} satisfies UiContribution
