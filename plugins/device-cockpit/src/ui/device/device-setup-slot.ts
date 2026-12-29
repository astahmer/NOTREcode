import type { Html } from '@effect/ui/html'
import { DeviceSetupDialog } from './device-setup.ts'
import type { DeviceSetupProps } from './device-setup.ts'

export type { DeviceSetupProps } from './device-setup.ts'

export const DeviceSetup = <M>(h: Html.H<M>, props: DeviceSetupProps) => DeviceSetupDialog(h, { key: 'device-setup', props })
