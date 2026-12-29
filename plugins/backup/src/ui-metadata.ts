import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * Settings › Backup: back up the whole installation and restore an archive after a preview
 * (`plugins/backup/src/ui/backup.ts`). The section writes through the plugin's own operations, so turning the `backup`
 * built-in off removes the page with them; the runtime keeps no view of it.
 */
export const backupSection = {
  _tag: 'SettingsSection',
  plugin: 'backup',
  id: 'backup.settings',
  title: 'Backup',
  group: 'harness',
  category: 'data',
  icon: 'install',
  keywords: 'backup restore archive installation database export import snapshot download size table index rows growth disk space',
  description: 'Back up and restore this installation, and see which table takes the space.',
  source: { _tag: 'Island', module: '@notrecode/backup/ui/backup' },
} satisfies UiContribution
