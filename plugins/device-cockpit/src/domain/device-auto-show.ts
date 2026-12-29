import type { DevicePlatform } from './device-values.ts'

export interface DeviceAutoShowIdentity {
  readonly platform: DevicePlatform
  readonly deviceId: string
  readonly openedAs?: string
}

export interface DeviceAutoShowSession extends DeviceAutoShowIdentity {
  readonly openedBy: 'person' | 'agent'
  readonly openedAt: number
}

export interface DeviceAutoShowMemory {
  readonly baseline: boolean
  readonly known: ReadonlyArray<string>
  readonly dismissed: ReadonlyArray<string>
}

export type DeviceAutoShowEvent<S extends DeviceAutoShowSession = DeviceAutoShowSession> =
  | { readonly _tag: 'State'; readonly sessions: ReadonlyArray<S> }
  | { readonly _tag: 'PersonClosed'; readonly key: string }

export interface DeviceAutoShowStep<S extends DeviceAutoShowSession = DeviceAutoShowSession> {
  readonly memory: DeviceAutoShowMemory
  readonly show: ReadonlyArray<S>
}

export const emptyDeviceAutoShowMemory: DeviceAutoShowMemory = {
  baseline: false,
  known: [],
  dismissed: [],
}

export const deviceAutoShowKey = (identity: DeviceAutoShowIdentity): string => `${identity.platform}:${identity.openedAs ?? identity.deviceId}`

const deviceAutoShowKnownKey = (session: DeviceAutoShowSession): string => `${deviceAutoShowKey(session)}:${session.openedAt}`

export const stepDeviceAutoShow = <S extends DeviceAutoShowSession>(memory: DeviceAutoShowMemory, event: DeviceAutoShowEvent<S>): DeviceAutoShowStep<S> => {
  if (event._tag === 'PersonClosed') {
    return {
      memory: memory.dismissed.includes(event.key) ? memory : { ...memory, dismissed: [...memory.dismissed, event.key] },
      show: [],
    }
  }
  const sessions = event.sessions
  const knownKeys = sessions.map(deviceAutoShowKnownKey)
  if (!memory.baseline) {
    return { memory: { ...memory, baseline: true, known: knownKeys }, show: [] }
  }
  const known = new Set(memory.known)
  const personKeys = new Set(sessions.filter(session => session.openedBy === 'person').map(deviceAutoShowKey))
  const dismissed = memory.dismissed.filter(key => !personKeys.has(key))
  const dismissedKeys = new Set(dismissed)
  const show = sessions.filter(session => {
    const key = deviceAutoShowKey(session)
    return session.openedBy === 'agent' && !known.has(deviceAutoShowKnownKey(session)) && !dismissedKeys.has(key)
  })
  return { memory: { ...memory, known: knownKeys, dismissed }, show }
}
