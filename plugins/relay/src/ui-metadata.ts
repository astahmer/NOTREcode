import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * Settings › Devices: the phones and laptops paired with this installation, and the owner's one choice — naming one of
 * them their own, so it acts with the owner's standing (secrets, approval modes, profiles), or taking that back. Listed
 * while relay is on; the island says the choice is the owner's, so a paired phone's page offers no button for it.
 */
export const devicesSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'relay',
  id: 'devices',
  title: 'Devices',
  group: 'harness',
  category: 'people',
  icon: 'monitor',
  keywords: 'devices paired phone laptop owner trust revoke pairing',
  description: 'The phones and laptops paired with this installation, and which one is yours.',
  rank: 5,
  source: { _tag: 'Island', module: '@notrecode/relay/ui/devices' },
} satisfies UiContribution
