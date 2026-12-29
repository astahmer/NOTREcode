import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitOpen, deviceCockpitClose, deviceCockpitShutdown } from '../contracts/operations/sessions.ts'

export const sessionViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitOpen.id, reason: 'The Device panel opens a device with it.' },
  { _tag: 'View', operation: deviceCockpitClose.id, reason: 'The Device panel closes a device session with it.' },
  { _tag: 'View', operation: deviceCockpitShutdown.id, reason: 'The Device panel powers a device off with it.' },
]
