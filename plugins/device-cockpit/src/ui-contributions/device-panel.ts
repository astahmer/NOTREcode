import type { UiDeclaration } from '@notrecode/runtime-contracts/ui'
import { DEVICE_PANEL_KIND, DEVICE_PANEL_MODULE, DEVICE_PANEL_PARAMS, DEVICE_PANEL_TITLE } from '../contracts/device-cockpit-panels.ts'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'

export const devicePanelContributions: ReadonlyArray<UiDeclaration> = [
  {
    _tag: 'PanelKind',
    plugin: deviceCockpitPluginId,
    id: DEVICE_PANEL_KIND,
    title: DEVICE_PANEL_TITLE,
    description: 'Watch an iOS Simulator or Android Emulator beside a thread.',
    icon: 'monitor',
    multiple: true,
    params: DEVICE_PANEL_PARAMS,
    instanceKey: 'panelKey',
    opensIn: 'beside',
    keywords: 'device devices ios simulator android emulator phone mobile',
    source: {
      _tag: 'Island',
      module: DEVICE_PANEL_MODULE,
    },
  },
]
