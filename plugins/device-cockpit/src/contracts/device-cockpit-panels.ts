import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import type { DevicePlatform } from '../domain/device-values.ts'

export const DEVICE_PANEL_KIND = `${deviceCockpitPluginId}.device`

export const DEVICE_PANEL_TITLE = 'Device'

export const DEVICE_PANEL_PARAMS = ['threadId', 'platform', 'deviceId', 'panelKey'] as const

export const DEVICE_PANEL_MODULE = `@notrecode/${deviceCockpitPluginId}/ui/device-panel`

export interface DevicePanelTarget {
  readonly threadId: string
  readonly platform?: DevicePlatform
  readonly deviceId?: string
}

export interface DevicePanelParams {
  readonly threadId: string
  readonly panelKey: string
  readonly platform?: DevicePlatform
  readonly deviceId?: string
}

const part = (value: string): string => encodeURIComponent(value)

export const devicePanelKey = (target: DevicePanelTarget): string => {
  const platform = part(target.platform ?? 'all')
  const thread = part(target.threadId)
  return target.deviceId === undefined ? `list:${thread}:${platform}` : `device:${thread}:${platform}:${part(target.deviceId)}`
}

export const buildDevicePanelParams = (target: DevicePanelTarget): DevicePanelParams => ({
  threadId: target.threadId,
  panelKey: devicePanelKey(target),
  ...(target.platform === undefined ? null : { platform: target.platform }),
  ...(target.deviceId === undefined ? null : { deviceId: target.deviceId }),
})
