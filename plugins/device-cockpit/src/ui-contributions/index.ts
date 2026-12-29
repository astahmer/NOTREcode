import type { UiDeclaration } from '@notrecode/runtime-contracts/ui'
import { controlsContributions } from './controls.ts'
import { deviceAgentToolViews } from './agent-tools.ts'
import { deviceHeaderContributions } from './device-header.ts'
import { deviceListenerContributions } from './device-listener.ts'
import { devicePanelContributions } from './device-panel.ts'
import { floatingWindowContributions } from './floating-window.ts'
import { liveScreenContributions } from './live-screen.ts'
import { settingsContributions } from './settings.ts'
import { setupContributions } from './setup.ts'

export const deviceCockpitUiContributions: ReadonlyArray<UiDeclaration> = [
  ...devicePanelContributions,
  ...deviceAgentToolViews,
  ...deviceHeaderContributions,
  ...deviceListenerContributions,
  ...liveScreenContributions,
  ...controlsContributions,
  ...setupContributions,
  ...settingsContributions,
  ...floatingWindowContributions,
]
