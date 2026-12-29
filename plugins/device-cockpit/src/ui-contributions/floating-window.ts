import type { UiDeclaration } from '@notrecode/runtime-contracts/ui'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'

export const floatingWindowContributions: ReadonlyArray<UiDeclaration> = [
  {
    _tag: 'SlotItem',
    plugin: deviceCockpitPluginId,
    slot: 'thread.body',
    id: `${deviceCockpitPluginId}.floating`,
    title: 'Floating device preview',
    after: ['core:timeline'],
    rank: 450,
    source: {
      _tag: 'Island',
      module: `@notrecode/${deviceCockpitPluginId}/ui/device-floating`,
    },
  },
]
