import { Schema } from 'effect'
import type { LiveInputEvent } from '../../domain/device-input.ts'
import type { LiveKeyInput } from '../../domain/device-live-keyboard.ts'
import type { DeviceOrientation } from '../../domain/device-values.ts'

const FunctionSchema = <A extends (...args: Array<never>) => void>() => Schema.declare((value: unknown): value is A => typeof value === 'function')
export interface DeviceInputControl {
  readonly sendTouch: (events: ReadonlyArray<LiveInputEvent>) => void
  readonly sendButton: (button: 'home' | 'back' | 'recents' | 'power') => void
  readonly rotate: () => void
  readonly reconnect: () => void
  readonly keyDown?: (event: LiveKeyInput) => { readonly preventDefault: boolean }
  readonly keyUp?: (event: LiveKeyInput) => { readonly preventDefault: boolean }
  readonly paste?: (text: string) => void
  readonly blur?: () => void
  readonly windowBlur?: () => void
}

export const InputControlSchema = Schema.declare(
  (value: unknown): value is DeviceInputControl | null =>
    value === null ||
    (typeof value === 'object' &&
      value !== null &&
      'sendTouch' in value &&
      typeof value.sendTouch === 'function' &&
      'sendButton' in value &&
      typeof value.sendButton === 'function' &&
      'rotate' in value &&
      typeof value.rotate === 'function' &&
      'reconnect' in value &&
      typeof value.reconnect === 'function'),
)
export interface PictureSource {
  readonly canvas: HTMLCanvasElement
  readonly stream: 'h264' | 'jpeg'
  readonly orientation: DeviceOrientation
}

const orientations = new Set<string>(['portrait', 'landscape_left', 'portrait_upside_down', 'landscape_right'])

const isPictureSource = (value: unknown): value is PictureSource =>
  typeof value === 'object' &&
  value !== null &&
  'canvas' in value &&
  typeof value.canvas === 'object' &&
  value.canvas !== null &&
  'stream' in value &&
  (value.stream === 'h264' || value.stream === 'jpeg') &&
  'orientation' in value &&
  typeof value.orientation === 'string' &&
  orientations.has(value.orientation)

export const PictureSourceSchema = Schema.declare(isPictureSource)

export const DeviceWorkspacePropsSchema = Schema.Struct({
  threadId: Schema.String,
  deviceId: Schema.String,
  platform: Schema.Literals(['ios', 'android']),
  deviceName: Schema.String,
  deviceDescription: Schema.optionalKey(Schema.String),
  visible: Schema.optionalKey(Schema.Boolean),
  webglAvailable: Schema.optionalKey(Schema.Boolean),
  control: Schema.optionalKey(InputControlSchema),
  pictureSource: Schema.optionalKey(Schema.NullOr(PictureSourceSchema)),
  onFloat: Schema.optionalKey(FunctionSchema<() => void>()),
})
export type DeviceWorkspaceProps = typeof DeviceWorkspacePropsSchema.Type
