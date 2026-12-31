import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Settings › Profiles: the active profile, where it comes from, and the others to switch to. */
export const profileSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'config',
  id: 'profile',
  title: 'Profiles',
  group: 'harness',
  category: 'models',
  rank: 7,
  icon: 'layers',
  // The palette ranks a subsequence of label then keywords: "switch profile" needs a profile word after "switch".
  keywords: 'config configuration switch profile profiles preset layout theme',
  description: 'The active profile, where it comes from, and the others to switch to.',
  source: { _tag: 'Island', module: '@notrecode/config/ui/profiles' },
} satisfies UiContribution

/** Settings › Export and import: the whole setup to a file or a share string, and an export back in with a preview. */
export const portableSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'config',
  id: 'portable',
  title: 'Export and import',
  group: 'harness',
  category: 'models',
  rank: 8,
  icon: 'download',
  keywords: 'export import share backup move setup profile download upload json',
  description: 'Export the whole setup (settings, plugins, layouts, skills, packs) to a file or a share string, and import one with a preview.',
  source: { _tag: 'Island', module: '@notrecode/config/ui/portable' },
} satisfies UiContribution

/**
 * Settings › Keybindings: the active keymap's actions with their keys, and Record, Unassign and Reset per action, written
 * to the person's own `web.keymapBindings` (VS Code's Keyboard Shortcuts editor, t3code's Keybindings settings).
 */
export const keybindingsSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'config',
  id: 'keybindings',
  title: 'Keybindings',
  group: 'harness',
  category: 'general',
  rank: 0,
  icon: 'command',
  keywords: 'keys keyboard shortcuts keymap rebind record hotkeys chord unassign reset',
  description: 'Every action of the active keymap with its keys: record a new chord, unassign one, or reset it to the default.',
  source: { _tag: 'Island', module: '@notrecode/config/ui/keybindings' },
} satisfies UiContribution

/**
 * The History panel: every remembered settings change, who made it, before and after, and Revert as a new change. A log
 * a person reads and acts on, so a rail panel (`opensIn: 'main'`) rather than a Settings section; Settings keeps
 * Profiles and Export and import.
 */
export const historyPanel = {
  _tag: 'PanelKind',
  plugin: 'config',
  id: 'history',
  title: 'History',
  icon: 'history',
  multiple: false,
  rail: true,
  opensIn: 'main',
  keywords: 'history changes undo revert restore log audit settings changed who when before after',
  description: 'Every settings change and who made it, with Revert.',
  source: { _tag: 'Island', module: '@notrecode/config/ui/history' },
} satisfies UiContribution

/**
 * Turn on Fleet from the palette while it is off (Tailscale's and Coder's admin pages start "add your first machine" from
 * one switch): `fleet.enabled` switches the fleet built-in, which the server profile hosts. Once on, the fleet plugin adds
 * its Fleet panel, whose empty state is the first step: Add a machine. A person's call: `config.set` refuses a caller
 * that may not change this installation's settings.
 */
export const fleetSwitchCommand = {
  _tag: 'PageCommand',
  plugin: 'config',
  id: 'page.config.fleeton',
  title: 'Enable Fleet',
  description:
    'Enables the fleet coordinator (`fleet.enabled`): this server then coordinates the machines that run threads, tests and commands, listed in the Fleet panel. Run only when the person asked.',
  input: { type: 'object', properties: {} },
  authority: 'human',
  run: { _tag: 'Operation', operation: 'config.set', input: { key: 'fleet.enabled', value: true } },
  rows: {
    operation: 'config.get',
    input: { key: 'fleet.enabled' },
    list: 'settings',
    unless: 'value',
    keywords: 'fleet machines workers hosts coordinator',
    label: ['Enable Fleet'],
    runWith: {},
  },
} satisfies UiContribution
