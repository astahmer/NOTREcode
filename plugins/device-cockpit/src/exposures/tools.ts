import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitToolsCancel, deviceCockpitToolsInstall, deviceCockpitToolsPlan } from '../contracts/operations/tools.ts'

export const toolsViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitToolsPlan.id, reason: 'The setup screen shows the tool plan with it.' },
  { _tag: 'View', operation: deviceCockpitToolsInstall.id, reason: 'The setup screen installs a tool after the person confirms with it.' },
  { _tag: 'View', operation: deviceCockpitToolsCancel.id, reason: 'The setup screen cancels an install with it.' },
]
