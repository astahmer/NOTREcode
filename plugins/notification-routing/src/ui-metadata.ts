import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * Settings › Notification rules: quiet hours and which kinds reach which channel, an Effect UI island (`./ui/settings.ts`)
 * over the routing operations. General, beside the web-push device switch: it is the person's own interruption policy,
 * not one plugin's configuration. Disabling the router removes the section with the operations it writes through.
 */
export const notificationRulesSection = {
  _tag: 'SettingsSection',
  plugin: 'notification-routing',
  id: 'notification-routing.settings',
  title: 'Notification rules',
  group: 'plugins',
  category: 'general',
  rank: 2,
  icon: 'bell',
  keywords: 'notifications quiet hours focus do not disturb dnd schedule mute channels desktop push',
  source: { _tag: 'Island', module: '@notrecode/notification-routing/ui/settings' },
} satisfies UiContribution
