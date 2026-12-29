/* oxlint-disable antislop/no-export-bag -- the 3D layout and orbit math helpers are imported by the device renderer, the workspace views and their tests; a namespace class would only add a level between them. */
import type { DeviceOrientation, DevicePlatform } from './device-values.ts'

type DeviceBodyShape = 'ios-phone' | 'ios-tablet' | 'android-phone' | 'android-tablet'

export interface DeviceBodySpec {
  readonly shape: DeviceBodyShape
  readonly bezel: number
  readonly bodyRadius: number
  readonly screenRadius: number
  readonly depth: number
  readonly backColor: readonly [number, number, number]
  readonly aspect: number
}

const bodySpecs = {
  'ios-phone': {
    shape: 'ios-phone',
    bezel: 0.055,
    bodyRadius: 0.15,
    screenRadius: 0.105,
    depth: 0.085,
    backColor: [0x42 / 255, 0x4b / 255, 0x5d / 255],
    aspect: 9 / 19.5,
  },
  'ios-tablet': {
    shape: 'ios-tablet',
    bezel: 0.065,
    bodyRadius: 0.105,
    screenRadius: 0.045,
    depth: 0.055,
    backColor: [0x9c / 255, 0xa5 / 255, 0xaf / 255],
    aspect: 3 / 4,
  },
  'android-phone': {
    shape: 'android-phone',
    bezel: 0.035,
    bodyRadius: 0.115,
    screenRadius: 0.08,
    depth: 0.085,
    backColor: [0x34 / 255, 0x44 / 255, 0x49 / 255],
    aspect: 9 / 20,
  },
  'android-tablet': {
    shape: 'android-tablet',
    bezel: 0.065,
    bodyRadius: 0.105,
    screenRadius: 0.045,
    depth: 0.055,
    backColor: [0x69 / 255, 0x7b / 255, 0x80 / 255],
    aspect: 3 / 4,
  },
} satisfies Readonly<Record<DeviceBodyShape, DeviceBodySpec>>

const isTabletDevice = (deviceName: string): boolean => /ipad|tablet/iu.test(deviceName)

export const deviceBodySpec = (platform: DevicePlatform, deviceName: string): DeviceBodySpec => {
  const tablet = isTabletDevice(deviceName)
  if (platform === 'ios') {
    return tablet ? bodySpecs['ios-tablet'] : bodySpecs['ios-phone']
  }
  return tablet ? bodySpecs['android-tablet'] : bodySpecs['android-phone']
}

const DEVICE_SCREEN_LONG_SIDE = 2.2
export const DEVICE_CAMERA_FOV_DEGREES = 32
export const ORBIT_MAX_YAW = Math.PI / 3

export interface ScreenGeometry {
  readonly width: number
  readonly height: number
  readonly bodyWidth: number
  readonly bodyHeight: number
  readonly depth: number
  readonly bezel: number
  readonly bodyRadius: number
  readonly screenRadius: number
}

export const screenAspectFromSize = (width: number, height: number): number | null =>
  Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? width / height : null

export const screenGeometry = (spec: DeviceBodySpec, orientation: DeviceOrientation, aspect: number | null = null): ScreenGeometry => {
  const rotated = orientation === 'landscape_left' || orientation === 'landscape_right'
  const sourceAspect = aspect !== null && Number.isFinite(aspect) && aspect > 0 ? aspect : spec.aspect
  const shownAspect = rotated ? 1 / sourceAspect : sourceAspect
  const width = shownAspect >= 1 ? DEVICE_SCREEN_LONG_SIDE : DEVICE_SCREEN_LONG_SIDE * shownAspect
  const height = shownAspect >= 1 ? DEVICE_SCREEN_LONG_SIDE / shownAspect : DEVICE_SCREEN_LONG_SIDE
  return {
    width,
    height,
    bodyWidth: width + spec.bezel * 2,
    bodyHeight: height + spec.bezel * 2,
    depth: spec.depth,
    bezel: spec.bezel,
    bodyRadius: spec.bodyRadius,
    screenRadius: spec.screenRadius,
  }
}

export const frameDistance = (
  bodyWidth: number,
  bodyHeight: number,
  depth: number,
  canvasAspect: number,
  fovDeg: number = DEVICE_CAMERA_FOV_DEGREES,
  margin: number = 1.08,
): number => {
  const halfHeight = Math.tan((fovDeg * Math.PI) / 360)
  const halfWidth = halfHeight * Math.max(0.01, canvasAspect)
  const fromHeight = (bodyHeight * margin * 0.5) / halfHeight
  const fromWidth = (bodyWidth * margin * 0.5) / halfWidth
  return Math.max(fromHeight, fromWidth) + depth * 0.5 + 0.05
}

export interface OrbitState {
  readonly yaw: number
  readonly velocity: number
}

export const restOrbit: OrbitState = { yaw: 0, velocity: 0 }

export const clampOrbitYaw = (yaw: number): number => Math.max(-ORBIT_MAX_YAW, Math.min(ORBIT_MAX_YAW, yaw))

export const orbitYawFromDrag = (startYaw: number, deltaX: number, canvasWidth: number): number =>
  clampOrbitYaw(startYaw + (deltaX / Math.max(1, canvasWidth)) * Math.PI * 1.4)

export const orbitYawFromWheel = (yaw: number, deltaY: number): number => clampOrbitYaw(yaw + deltaY * 0.004)

const ORBIT_STIFFNESS = 220
const ORBIT_DAMPING = 24

export const stepOrbitSpring = (state: OrbitState, dtSeconds: number, dragging: boolean): OrbitState => {
  if (dragging) {
    return { yaw: clampOrbitYaw(state.yaw), velocity: 0 }
  }
  const dt = Math.min(0.05, Math.max(0, dtSeconds))
  const accel = -ORBIT_STIFFNESS * state.yaw - ORBIT_DAMPING * state.velocity
  const velocity = state.velocity + accel * dt
  const yaw = clampOrbitYaw(state.yaw + velocity * dt)
  if (Math.abs(yaw) < 0.0005 && Math.abs(velocity) < 0.005) {
    return restOrbit
  }
  return { yaw, velocity }
}

export interface ScreenRaycastInput {
  readonly ndcX: number
  readonly ndcY: number
  readonly yaw: number
  readonly canvasAspect: number
  readonly distance: number
  readonly width: number
  readonly height: number
  readonly depth: number
  readonly fovDeg?: number
}

export interface ScreenPoint {
  readonly x: number
  readonly y: number
}

interface Vec3 {
  readonly x: number
  readonly y: number
  readonly z: number
}

const rotateYInverse = (vector: Vec3, yaw: number): Vec3 => {
  const cos = Math.cos(yaw)
  const sin = Math.sin(yaw)
  return { x: vector.x * cos - vector.z * sin, y: vector.y, z: vector.x * sin + vector.z * cos }
}

const rotateY = (vector: Vec3, yaw: number): Vec3 => {
  const cos = Math.cos(yaw)
  const sin = Math.sin(yaw)
  return { x: vector.x * cos + vector.z * sin, y: vector.y, z: -vector.x * sin + vector.z * cos }
}

const normalize = (vector: Vec3): Vec3 => {
  const length = Math.hypot(vector.x, vector.y, vector.z)
  return length === 0 ? vector : { x: vector.x / length, y: vector.y / length, z: vector.z / length }
}

export const screenPointAt = (input: ScreenRaycastInput): ScreenPoint | null => {
  const halfHeight = Math.tan(((input.fovDeg ?? DEVICE_CAMERA_FOV_DEGREES) * Math.PI) / 360)
  const halfWidth = halfHeight * Math.max(0.01, input.canvasAspect)
  const directionCamera = normalize({ x: input.ndcX * halfWidth, y: input.ndcY * halfHeight, z: -1 })
  const originLocal = rotateYInverse({ x: 0, y: 0, z: input.distance }, input.yaw)
  const directionLocal = rotateYInverse(directionCamera, input.yaw)
  const planeZ = input.depth * 0.5 + 0.002
  if (Math.abs(directionLocal.z) < 1e-6) {
    return null
  }
  const t = (planeZ - originLocal.z) / directionLocal.z
  if (t <= 0) {
    return null
  }
  const x = originLocal.x + t * directionLocal.x
  const y = originLocal.y + t * directionLocal.y
  if (Math.abs(x) > input.width * 0.5 || Math.abs(y) > input.height * 0.5) {
    return null
  }
  return { x: (x + input.width * 0.5) / input.width, y: (input.height * 0.5 - y) / input.height }
}

export const projectScreenPoint = (point: ScreenPoint, input: ScreenRaycastInput): ScreenPoint => {
  const local: Vec3 = {
    x: (point.x - 0.5) * input.width,
    y: (0.5 - point.y) * input.height,
    z: input.depth * 0.5 + 0.002,
  }
  const world = rotateY(local, input.yaw)
  const halfHeight = Math.tan(((input.fovDeg ?? DEVICE_CAMERA_FOV_DEGREES) * Math.PI) / 360)
  const halfWidth = halfHeight * Math.max(0.01, input.canvasAspect)
  const depth = input.distance - world.z
  return { x: world.x / (depth * halfWidth), y: world.y / (depth * halfHeight) }
}

export type ThreeDViewMode = 'flat' | '3d'

export const initialViewMode = (isDuo: boolean): ThreeDViewMode => (isDuo ? '3d' : 'flat')

export interface ThreeDAvailabilityInput {
  readonly streaming: boolean
  readonly hasH264: boolean
  readonly webglAvailable: boolean
  readonly accessibilityOverlay: boolean
}

export const threeDUnavailableReason = (input: ThreeDAvailabilityInput): string | null => {
  if (input.accessibilityOverlay) {
    return 'Turn off accessibility frames to use 3D'
  }
  if (!input.webglAvailable) {
    return '3D is unavailable on this browser'
  }
  if (!input.hasH264) {
    return '3D requires the H.264 stream'
  }
  return null
}

export const threeDEnabled = (input: ThreeDAvailabilityInput): boolean => input.streaming && threeDUnavailableReason(input) === null

export const flatEnabled = (input: Pick<ThreeDAvailabilityInput, 'streaming'>): boolean => input.streaming

export const rotationsToPortrait = (orientation: DeviceOrientation): number => {
  switch (orientation) {
    case 'portrait':
      return 0
    case 'landscape_left':
      return 3
    case 'portrait_upside_down':
      return 2
    case 'landscape_right':
      return 1
  }
}

export const pictureOrientationFor = (platform: DevicePlatform, orientation: DeviceOrientation, hasPicture: boolean): DeviceOrientation =>
  platform === 'android' && hasPicture ? 'portrait' : orientation

export const textureUvForOrientation = (orientation: DeviceOrientation, u: number, v: number): ScreenPoint => {
  switch (orientation) {
    case 'portrait':
      return { x: u, y: v }
    case 'landscape_left':
      return { x: v, y: 1 - u }
    case 'portrait_upside_down':
      return { x: 1 - u, y: 1 - v }
    case 'landscape_right':
      return { x: 1 - v, y: u }
  }
}
