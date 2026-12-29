/* oxlint-disable antislop/no-export-bag -- the floating preview's one request seam: the panel, its view and header, the floating view and the tests share the event names, decoders and dispatch helpers, and a namespace class would only wrap them. */
import { Mount } from '@effect/ui'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import { deviceCockpitPluginId } from '../../domain/device-cockpit-identity.ts'
import { DevicePlatform } from '../../domain/device-values.ts'
import { DeviceFloatingMessage } from './device-floating-message.ts'

export const DEVICE_FLOATING_REQUEST_EVENT = `${deviceCockpitPluginId}/floating-request`
const DEVICE_FLOATING_PANEL_CLAIM_EVENT = `${deviceCockpitPluginId}/floating-panel-claim`

export const DeviceFloatingRequest = Schema.Union([
  Schema.TaggedStruct('float', {
    threadId: Schema.NonEmptyString,
    platform: DevicePlatform,
    deviceId: Schema.NonEmptyString,
    name: Schema.String,
    version: Schema.String,
  }),
  Schema.TaggedStruct('docked', {
    threadId: Schema.NonEmptyString,
    platform: DevicePlatform,
    deviceId: Schema.NonEmptyString,
  }),
])
export type DeviceFloatingRequest = typeof DeviceFloatingRequest.Type

const DeviceFloatingPanelClaim = Schema.Struct({
  threadId: Schema.String,
})
type DeviceFloatingPanelClaim = typeof DeviceFloatingPanelClaim.Type

const decodeRequest = Schema.decodeUnknownOption(DeviceFloatingRequest)
const decodePanelClaim = Schema.decodeUnknownOption(DeviceFloatingPanelClaim)

export const decodeDeviceFloatingRequest = (value: unknown): DeviceFloatingRequest | null => {
  const decoded = decodeRequest(value)
  return Option.isSome(decoded) ? decoded.value : null
}

const decodeFloatingPanelClaim = (value: unknown): DeviceFloatingPanelClaim | null => {
  const decoded = decodePanelClaim(value)
  return Option.isSome(decoded) ? decoded.value : null
}

const defaultTarget = (): EventTarget | null => (typeof window === 'undefined' ? null : window)

export const emitDeviceFloatingRequest = (request: DeviceFloatingRequest, target: EventTarget | null = defaultTarget()): void => {
  if (target === null) {
    return
  }
  target.dispatchEvent(new CustomEvent(DEVICE_FLOATING_REQUEST_EVENT, { detail: request }))
}

export const claimFloatingDevicePanel = (threadId: string, target: EventTarget | null = defaultTarget()): boolean => {
  if (target === null) {
    return false
  }
  const event = new CustomEvent(DEVICE_FLOATING_PANEL_CLAIM_EVENT, {
    detail: { threadId },
    cancelable: true,
  })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

export const listenDeviceFloatingRequests = (
  threadId: string,
  listener: (request: DeviceFloatingRequest) => void,
  target: EventTarget | null = defaultTarget(),
): (() => void) => {
  if (target === null) {
    return () => undefined
  }
  const handler = (event: Event): void => {
    if (!('detail' in event)) {
      return
    }
    const request = decodeDeviceFloatingRequest(event.detail)
    if (request === null || request.threadId !== threadId) {
      return
    }
    listener(request)
  }
  target.addEventListener(DEVICE_FLOATING_REQUEST_EVENT, handler)
  return () => {
    target.removeEventListener(DEVICE_FLOATING_REQUEST_EVENT, handler)
  }
}

const listenDeviceFloatingPanelClaims = (
  threadId: string,
  floating: boolean,
  listener: () => void,
  target: EventTarget | null = defaultTarget(),
): (() => void) => {
  if (target === null) {
    return () => undefined
  }
  const handler = (event: Event): void => {
    if (event.defaultPrevented || !floating || !('detail' in event)) {
      return
    }
    const claim = decodeFloatingPanelClaim(event.detail)
    if (claim === null || claim.threadId !== threadId) {
      return
    }
    event.preventDefault()
    listener()
  }
  target.addEventListener(DEVICE_FLOATING_PANEL_CLAIM_EVENT, handler)
  return () => {
    target.removeEventListener(DEVICE_FLOATING_PANEL_CLAIM_EVENT, handler)
  }
}

export const DeviceFloatingRequestsMount = Mount.makeStream(
  'DeviceFloatingRequests',
  {
    args: {
      threadId: Schema.String,
      floating: Schema.Boolean,
    },
  },
  (_node: HTMLElement, initialArgs, changes) =>
    Stream.callback<DeviceFloatingMessage>(queue =>
      Effect.gen(function* () {
        let args = { ...initialArgs }
        let unlisten: (() => void) | null = null
        const listen = (): void => {
          unlisten?.()
          const stopRequests = listenDeviceFloatingRequests(args.threadId, request => {
            if (request._tag === 'float') {
              Queue.offerUnsafe(
                queue,
                DeviceFloatingMessage.FloatingRequested({
                  threadId: request.threadId,
                  platform: request.platform,
                  deviceId: request.deviceId,
                  name: request.name,
                  version: request.version,
                }),
              )
              return
            }
            Queue.offerUnsafe(queue, DeviceFloatingMessage.DockedRequested({ platform: request.platform, deviceId: request.deviceId }))
          })
          const stopClaim = listenDeviceFloatingPanelClaims(args.threadId, args.floating, () => {
            Queue.offerUnsafe(queue, DeviceFloatingMessage.ClickedOpenInPanel())
          })
          unlisten = () => {
            stopRequests()
            stopClaim()
          }
        }
        yield* changes.pipe(
          Stream.runForEach(next =>
            Effect.sync(() => {
              args = { ...next }
              listen()
            }),
          ),
          Effect.forkScoped,
        )
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            listen()
            return () => {
              unlisten?.()
              unlisten = null
            }
          }),
          cleanup => Effect.sync(cleanup),
        )
        return yield* Effect.never
      }),
    ),
)
