import type { UiDeclaration } from '@notrecode/runtime-contracts/ui'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'

export const settingsContributions: ReadonlyArray<UiDeclaration> = [
  {
    _tag: 'SettingsSection',
    plugin: deviceCockpitPluginId,
    id: `${deviceCockpitPluginId}.devices`,
    title: 'Devices',
    group: 'plugins',
    category: 'models',
    icon: 'monitor',
    keywords: 'devices ios simulator android emulator phone hub agent access project floating preview',
    description: 'Simulators, emulators and devices beside a thread.',
    source: {
      _tag: 'Island',
      module: `@notrecode/${deviceCockpitPluginId}/ui/settings`,
    },
  },
]
