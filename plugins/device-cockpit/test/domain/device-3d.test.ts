import { describe, expect, it } from '@effect/vitest'
import {
  DEVICE_CAMERA_FOV_DEGREES,
  ORBIT_MAX_YAW,
  clampOrbitYaw,
  deviceBodySpec,
  flatEnabled,
  frameDistance,
  initialViewMode,
  orbitYawFromDrag,
  orbitYawFromWheel,
  pictureOrientationFor,
  projectScreenPoint,
  restOrbit,
  rotationsToPortrait,
  screenAspectFromSize,
  screenGeometry,
  screenPointAt,
  stepOrbitSpring,
  textureUvForOrientation,
  threeDEnabled,
  threeDUnavailableReason,
} from '../../src/domain/device-3d.ts'

describe('3D device rules', () => {
  it('picks the proportional body specs and fixed back colours', () => {
    expect(deviceBodySpec('ios', 'Fake iPhone 17')).toMatchObject({
      shape: 'ios-phone',
      bezel: 0.055,
      bodyRadius: 0.15,
      screenRadius: 0.105,
      depth: 0.085,
    })
    expect(deviceBodySpec('ios', 'Fake iPad mini')).toMatchObject({ shape: 'ios-tablet', bezel: 0.065, bodyRadius: 0.105, screenRadius: 0.045, depth: 0.055 })
    expect(deviceBodySpec('android', 'Fake Pixel AVD')).toMatchObject({
      shape: 'android-phone',
      bezel: 0.035,
      bodyRadius: 0.115,
      screenRadius: 0.08,
      depth: 0.085,
    })
    expect(deviceBodySpec('android', 'Fake Tablet')).toMatchObject({ shape: 'android-tablet' })
    expect(deviceBodySpec('ios', 'Fake iPhone 17').backColor.map(channel => Math.round(channel * 255))).toEqual([0x42, 0x4b, 0x5d])
    expect(deviceBodySpec('ios', 'Fake iPad mini').backColor.map(channel => Math.round(channel * 255))).toEqual([0x9c, 0xa5, 0xaf])
    expect(deviceBodySpec('android', 'Fake Pixel AVD').backColor.map(channel => Math.round(channel * 255))).toEqual([0x34, 0x44, 0x49])
    expect(deviceBodySpec('android', 'Fake Tablet').backColor.map(channel => Math.round(channel * 255))).toEqual([0x69, 0x7b, 0x80])
  })

  it('keeps the long side 2.2 units, swaps landscape sides and adds the bezel on every side', () => {
    const phone = deviceBodySpec('ios', 'Fake iPhone 17')
    const portrait = screenGeometry(phone, 'portrait')
    expect(portrait.height).toBeCloseTo(2.2, 6)
    expect(portrait.width).toBeCloseTo(2.2 * (9 / 19.5), 6)
    expect(portrait.bodyWidth).toBeCloseTo(portrait.width + 0.11, 6)
    expect(portrait.bodyHeight).toBeCloseTo(portrait.height + 0.11, 6)
    const landscape = screenGeometry(phone, 'landscape_right')
    expect(landscape.width).toBeCloseTo(2.2, 6)
    expect(landscape.height).toBeCloseTo(2.2 * (9 / 19.5), 6)
    expect(landscape.bodyWidth).toBeCloseTo(landscape.width + 0.11, 6)
    expect(landscape.bodyHeight).toBeCloseTo(landscape.height + 0.11, 6)
    expect(DEVICE_CAMERA_FOV_DEGREES).toBe(32)
    expect(frameDistance(1.2, 2.4, 0.085, 0.6)).toBeGreaterThan(2.4 / (2 * Math.tan((32 * Math.PI) / 360)))
    expect(frameDistance(1.2, 2.4, 0.085, 0.2)).toBeGreaterThan(frameDistance(1.2, 2.4, 0.085, 3))
  })

  it('sizes the short screen side from the picture canvas while keeping the long side at 2.2 units', () => {
    const phone = deviceBodySpec('ios', 'Fake iPhone 17')
    const defaultPortrait = screenGeometry(phone, 'portrait')
    const sizes = [
      { width: 1180, height: 2556, label: 'phone' },
      { width: 1668, height: 2388, label: 'tablet' },
      { width: 2000, height: 2100, label: 'nearly square' },
    ]
    for (const size of sizes) {
      const aspect = screenAspectFromSize(size.width, size.height)
      expect(aspect).toBeCloseTo(Math.min(size.width, size.height) / Math.max(size.width, size.height), 6)
      const portrait = screenGeometry(phone, 'portrait', aspect)
      expect(portrait.height).toBeCloseTo(2.2, 6)
      expect(portrait.width).toBeCloseTo(2.2 * (aspect ?? 0), 6)
      expect(portrait.bodyWidth).toBeCloseTo(portrait.width + 0.11, 6)
      const landscape = screenGeometry(phone, 'landscape_left', aspect)
      expect(landscape.width).toBeCloseTo(2.2, 6)
      expect(landscape.height).toBeCloseTo(2.2 * (aspect ?? 0), 6)
    }
    expect(screenGeometry(phone, 'portrait', screenAspectFromSize(2000, 2100)).width).toBeCloseTo(2.2 * (2000 / 2100), 6)
    expect(screenAspectFromSize(0, 100)).toBeNull()
    expect(screenAspectFromSize(100, Number.NaN)).toBeNull()
    expect(screenAspectFromSize(-10, 20)).toBeNull()
    expect(screenGeometry(phone, 'portrait', null).width).toBeCloseTo(defaultPortrait.width, 6)
    expect(screenGeometry(phone, 'portrait', undefined).width).toBeCloseTo(defaultPortrait.width, 6)
  })

  it('keeps the picture turn when the canvas is landscape or the picture is wider than tall', () => {
    const phone = deviceBodySpec('ios', 'Fake iPhone 17')
    const portraitPhone = screenGeometry(phone, 'portrait', screenAspectFromSize(300, 650))
    expect(portraitPhone.height).toBeCloseTo(2.2, 6)
    expect(portraitPhone.width).toBeCloseTo(2.2 * (300 / 650), 6)
    expect(portraitPhone.width / portraitPhone.height).toBeCloseTo(300 / 650, 6)

    const landscapePhone = screenGeometry(phone, 'landscape_left', screenAspectFromSize(300, 650))
    expect(landscapePhone.width).toBeCloseTo(2.2, 6)
    expect(landscapePhone.height).toBeCloseTo(2.2 * (300 / 650), 6)
    expect(landscapePhone.width / landscapePhone.height).toBeCloseTo(650 / 300, 6)

    const wide = screenAspectFromSize(1600, 1000)
    expect(wide).toBeCloseTo(1.6, 6)
    const widePortrait = screenGeometry(phone, 'portrait', wide)
    expect(widePortrait.width).toBeCloseTo(2.2, 6)
    expect(widePortrait.height).toBeCloseTo(2.2 / 1.6, 6)
    expect(widePortrait.width / widePortrait.height).toBeCloseTo(1.6, 6)

    const wideLandscape = screenGeometry(phone, 'landscape_right', wide)
    expect(wideLandscape.height).toBeCloseTo(2.2, 6)
    expect(wideLandscape.width).toBeCloseTo(2.2 * 0.625, 6)
    expect(wideLandscape.width / wideLandscape.height).toBeCloseTo(0.625, 6)
  })

  it('keeps raycast taps aligned with the picture-sized screen geometry', () => {
    const phone = deviceBodySpec('ios', 'Fake iPhone 17')
    const geometry = screenGeometry(phone, 'portrait', screenAspectFromSize(2000, 2100))
    const base = {
      canvasAspect: 1,
      distance: frameDistance(geometry.bodyWidth, geometry.bodyHeight, geometry.depth, 1),
      width: geometry.width,
      height: geometry.height,
      depth: geometry.depth,
    }
    for (const point of [
      { x: 0.5, y: 0.5 },
      { x: 0.1, y: 0.8 },
      { x: 0.9, y: 0.2 },
    ]) {
      const ndc = projectScreenPoint(point, { ...base, ndcX: 0, ndcY: 0, yaw: 0.3 })
      expect(screenPointAt({ ...base, ndcX: ndc.x, ndcY: ndc.y, yaw: 0.3 })).toMatchObject({
        x: expect.closeTo(point.x, 4),
        y: expect.closeTo(point.y, 4),
      })
    }
  })

  it('keeps Android pictures upright while iOS pictures follow the reported turn', () => {
    const android = deviceBodySpec('android', 'Fake Pixel AVD')
    const rawLandscapeAspect = screenAspectFromSize(1280, 576)
    const orientation = pictureOrientationFor('android', 'landscape_left', true)
    expect(orientation).toBe('portrait')
    const geometry = screenGeometry(android, orientation, rawLandscapeAspect)
    expect(geometry.width).toBeCloseTo(2.2, 6)
    expect(geometry.width / geometry.height).toBeCloseTo(1280 / 576, 6)
    expect(textureUvForOrientation(orientation, 0.2, 0.3)).toEqual({ x: 0.2, y: 0.3 })
    expect(pictureOrientationFor('android', 'landscape_left', false)).toBe('landscape_left')
    expect(pictureOrientationFor('ios', 'landscape_left', true)).toBe('landscape_left')
    expect(pictureOrientationFor('android', 'portrait', true)).toBe('portrait')
  })

  it('limits orbit yaw to sixty degrees and springs back to the front', () => {
    expect(clampOrbitYaw(5)).toBeCloseTo(ORBIT_MAX_YAW, 6)
    expect(clampOrbitYaw(-5)).toBeCloseTo(-ORBIT_MAX_YAW, 6)
    expect(orbitYawFromDrag(0, 100, 400)).toBeGreaterThan(0)
    expect(orbitYawFromDrag(ORBIT_MAX_YAW, 100, 400)).toBeCloseTo(ORBIT_MAX_YAW, 6)
    expect(orbitYawFromWheel(0, -1000)).toBeCloseTo(-ORBIT_MAX_YAW, 6)
    expect(stepOrbitSpring({ yaw: 0.4, velocity: 0 }, 0.016, true)).toEqual({ yaw: 0.4, velocity: 0 })
    let state = { yaw: 0.5, velocity: 0 }
    for (let index = 0; index < 400; index += 1) {
      state = stepOrbitSpring(state, 1 / 60, false)
    }
    expect(state).toEqual(restOrbit)
  })

  it('raycasts a screen point through the camera, including orbit yaw, and misses outside it', () => {
    const phone = deviceBodySpec('ios', 'Fake iPhone 17')
    const geometry = screenGeometry(phone, 'portrait')
    const base = {
      canvasAspect: 1,
      distance: frameDistance(geometry.bodyWidth, geometry.bodyHeight, geometry.depth, 1),
      width: geometry.width,
      height: geometry.height,
      depth: geometry.depth,
    }
    expect(screenPointAt({ ...base, ndcX: 0, ndcY: 0, yaw: 0 })).toEqual({ x: 0.5, y: 0.5 })
    const centerNdc = projectScreenPoint({ x: 0.5, y: 0.5 }, { ...base, ndcX: 0, ndcY: 0, yaw: 0.9 })
    expect(screenPointAt({ ...base, ndcX: centerNdc.x, ndcY: centerNdc.y, yaw: 0.9 })).toMatchObject({ x: expect.closeTo(0.5, 4), y: expect.closeTo(0.5, 4) })
    for (const point of [
      { x: 0.5, y: 0.5 },
      { x: 0.25, y: 0.3 },
      { x: 0.8, y: 0.7 },
    ]) {
      const ndc = projectScreenPoint(point, { ...base, ndcX: 0, ndcY: 0, yaw: 0.4 })
      expect(screenPointAt({ ...base, ndcX: ndc.x, ndcY: ndc.y, yaw: 0.4 })).toMatchObject({ x: expect.closeTo(point.x, 4), y: expect.closeTo(point.y, 4) })
    }
    expect(screenPointAt({ ...base, ndcX: 2, ndcY: 2, yaw: 0 })).toBeNull()
  })

  it('decides the 3D switch, its exact reasons and the default for the Duo', () => {
    expect(initialViewMode(false)).toBe('flat')
    expect(initialViewMode(true)).toBe('3d')
    expect(threeDUnavailableReason({ streaming: true, hasH264: true, webglAvailable: true, accessibilityOverlay: false })).toBeNull()
    expect(threeDUnavailableReason({ streaming: true, hasH264: true, webglAvailable: true, accessibilityOverlay: true })).toBe(
      'Turn off accessibility frames to use 3D',
    )
    expect(threeDUnavailableReason({ streaming: true, hasH264: true, webglAvailable: false, accessibilityOverlay: false })).toBe(
      '3D is unavailable on this browser',
    )
    expect(threeDUnavailableReason({ streaming: true, hasH264: false, webglAvailable: true, accessibilityOverlay: false })).toBe('3D requires the H.264 stream')
    expect(threeDEnabled({ streaming: false, hasH264: true, webglAvailable: true, accessibilityOverlay: false })).toBe(false)
    expect(threeDEnabled({ streaming: true, hasH264: true, webglAvailable: true, accessibilityOverlay: false })).toBe(true)
    expect(flatEnabled({ streaming: false })).toBe(false)
    expect(flatEnabled({ streaming: true })).toBe(true)
    expect(rotationsToPortrait('portrait')).toBe(0)
    expect(rotationsToPortrait('landscape_left')).toBe(3)
    expect(rotationsToPortrait('portrait_upside_down')).toBe(2)
    expect(rotationsToPortrait('landscape_right')).toBe(1)
    expect(textureUvForOrientation('portrait', 0.2, 0.3)).toEqual({ x: 0.2, y: 0.3 })
    expect(textureUvForOrientation('portrait_upside_down', 0.2, 0.3)).toEqual({ x: 0.8, y: 0.7 })
    expect(textureUvForOrientation('landscape_left', 0.2, 0.3)).toEqual({ x: 0.3, y: 0.8 })
    expect(textureUvForOrientation('landscape_right', 0.2, 0.3)).toEqual({ x: 0.7, y: 0.2 })
  })
})
