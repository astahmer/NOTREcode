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

/** Settings › History: every remembered settings change, who made it, before and after, and Revert as a new change. */
export const historySettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'config',
  id: 'history',
  title: 'History',
  group: 'harness',
  category: 'models',
  rank: 9,
  icon: 'history',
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
  title: 'Turn on Fleet',
  description:
    'Turns on the fleet coordinator (`fleet.enabled`): this server then hosts the machines that run threads, tests and commands, listed in the Fleet panel. Run only when the user asked.',
  input: { type: 'object', properties: {} },
  authority: 'human',
  run: { _tag: 'Operation', operation: 'config.set', input: { key: 'fleet.enabled', value: true } },
  rows: {
    operation: 'config.get',
    input: { key: 'fleet.enabled' },
    list: 'settings',
    unless: 'value',
    keywords: 'fleet machines workers hosts coordinator',
    label: ['Turn on Fleet'],
    runWith: {},
  },
} satisfies UiContribution
