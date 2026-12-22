import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Settings › Health: background failures with their fix, and the doctor's checks. Listed while health is on. */
export const healthSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'health',
  id: 'health',
  title: 'Health',
  group: 'harness',
  category: 'advanced',
  icon: 'check',
  keywords: 'failures errors doctor diagnose fix broken background',
  description: 'What works, what does not, and how to fix it.',
  source: { _tag: 'Island', module: '@notrecode/health/ui/health' },
} satisfies UiContribution
