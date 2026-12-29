import type { UiDeclaration } from '@notrecode/runtime-contracts/ui'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'

export const deviceListenerContributions: ReadonlyArray<UiDeclaration> = [
  {
    _tag: 'SlotItem',
    plugin: deviceCockpitPluginId,
    slot: 'thread.header.actions',
    id: `${deviceCockpitPluginId}.listener`,
    title: 'Device panel listener',
    pinned: true,
    source: {
      _tag: 'Island',
      module: `@notrecode/${deviceCockpitPluginId}/ui/device-listener`,
    },
  },
]
