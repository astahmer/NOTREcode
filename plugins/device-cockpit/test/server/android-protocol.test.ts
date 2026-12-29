import { readFileSync } from '../support/node-sync.ts'
import { describe, expect, it } from '@effect/vitest'
import {
  ANDROID_ORIENTATION_ORDER,
  adjustOrientationForNaturalLandscape,
  androidVersionFromRelease,
  foldSensorUnsupported,
  gravityForOrientation,
  lockRotationForOrientation,
  nextAndroidOrientation,
  orientationForRotation,
  orientationFromDimensions,
  parseAdbDevices,
  parseAndroidAccessibility,
  parseAvdName,
  parseDeviceStatePosture,
  parseDisplayRotation,
  parseFoldStatus,
  parseForegroundPackage,
  parseGetprop,
  parseHingeAngle,
  parseNetworkEnabled,
  parseNightMode,
  parseReduceMotion,
  parseSemuFrame,
  parseTextSize,
  parseWmSize,
  physicalNameFromProps,
  postureFromHingeAngle,
  scanAnnexB,
  versionFromProps,
} from '../../src/server/android-protocol.ts'
import { findPngStart, parsePng } from '../../src/server/png.ts'

const screenshotPng = new Uint8Array(readFileSync(new URL('../support/fixtures/screenshot.png', import.meta.url)))
const h264Fixture = new Uint8Array(readFileSync(new URL('../support/fixtures/live-test-pattern.h264', import.meta.url)))

describe('Android protocol helpers', () => {
  it('maps orientations from the natural display size to rotation numbers, gravity and back', () => {
    expect(ANDROID_ORIENTATION_ORDER).toEqual(['portrait', 'landscape_left', 'portrait_upside_down', 'landscape_right'])
    expect(adjustOrientationForNaturalLandscape('portrait', false)).toBe('portrait')
    expect(adjustOrientationForNaturalLandscape('portrait', true)).toBe('landscape_right')
    expect(adjustOrientationForNaturalLandscape('landscape_left', true)).toBe('portrait')
    expect(adjustOrientationForNaturalLandscape('portrait_upside_down', true)).toBe('landscape_left')
    expect(adjustOrientationForNaturalLandscape('landscape_right', true)).toBe('portrait_upside_down')
    expect(lockRotationForOrientation('portrait')).toBe(0)
    expect(lockRotationForOrientation('landscape_left')).toBe(1)
    expect(lockRotationForOrientation('portrait_upside_down')).toBe(2)
    expect(lockRotationForOrientation('landscape_right')).toBe(3)
    expect(gravityForOrientation('portrait')).toBe('0:9.81:0')
    expect(gravityForOrientation('landscape_left')).toBe('9.81:0:0')
    expect(gravityForOrientation('portrait_upside_down')).toBe('0:-9.81:0')
    expect(gravityForOrientation('landscape_right')).toBe('-9.81:0:0')
    for (const naturalLandscape of [false, true]) {
      for (const requested of ANDROID_ORIENTATION_ORDER) {
        const adjusted = adjustOrientationForNaturalLandscape(requested, naturalLandscape)
        const rotation = lockRotationForOrientation(adjusted)
        expect(orientationForRotation(rotation, naturalLandscape)).toBe(requested)
      }
    }
    expect(nextAndroidOrientation('portrait')).toBe('landscape_left')
    expect(nextAndroidOrientation('landscape_left')).toBe('portrait_upside_down')
    expect(nextAndroidOrientation('portrait_upside_down')).toBe('landscape_right')
    expect(nextAndroidOrientation('landscape_right')).toBe('portrait')
    expect(orientationFromDimensions(1080, 2400)).toBe('portrait')
    expect(orientationFromDimensions(2400, 1080)).toBe('landscape_left')
  })

  it('parses Android command output for detail and discovery', () => {
    expect(parseWmSize('Physical size: 1080x2400\nOverride size: 2400x1080')).toEqual({ width: 2400, height: 1080 })
    expect(parseWmSize('nothing')).toBeNull()
    expect(parseDisplayRotation('mCurrentRotation=ROTATION_1')).toBe(1)
    expect(parseDisplayRotation('mRotation=ROTATION_90')).toBe(1)
    expect(parseDisplayRotation('mDisplayRotation=ROTATION_180')).toBe(2)
    expect(parseDisplayRotation('nothing')).toBeNull()
    expect(
      parseForegroundPackage('  mCurrentFocus=Window{123 u0 com.fake.app/com.fake.app.MainActivity}\n  mFocusedApp=ActivityRecord{1 u0 com.other/.Main}'),
    ).toBe('com.fake.app')
    expect(parseForegroundPackage('  mFocusedApp=ActivityRecord{1 u0 com.other/.Main}')).toBe('com.other')
    expect(parseForegroundPackage('  mCurrentFocus=Window{123 u0 com.fake.app((null))/com.fake.app.MainActivity}')).toBe('com.fake.app')
    expect(parseForegroundPackage('nothing')).toBeNull()
    expect(parseNightMode('Night mode: yes')).toBe('dark')
    expect(parseNightMode('Night mode: no')).toBe('light')
    expect(parseNightMode('yes')).toBe('dark')
    expect(parseNightMode('auto')).toBeNull()
    expect(parseTextSize('0.85')).toBe('small')
    expect(parseTextSize('1.0')).toBe('default')
    expect(parseTextSize('1.15')).toBe('large')
    expect(parseTextSize('1.25')).toBe('extra-large')
    expect(parseTextSize('null')).toBeNull()
    expect(parseReduceMotion('0')).toBe(true)
    expect(parseReduceMotion('1.0')).toBe(false)
    expect(parseReduceMotion('null')).toBeNull()
    expect(parseNetworkEnabled('1')).toBe(true)
    expect(parseNetworkEnabled('0')).toBe(false)
    expect(parseNetworkEnabled('2')).toBeNull()
    const props = parseGetprop(
      '[ro.kernel.qemu]: [1]\n[ro.build.version.release]: [15]\n[ro.product.manufacturer]: [FakeCo]\n[ro.product.model]: [Pixel Fake]\n',
    )
    expect(props['ro.kernel.qemu']).toBe('1')
    expect(androidVersionFromRelease('15')).toBe('Android 15.0')
    expect(androidVersionFromRelease('15.2')).toBe('Android 15.2')
    expect(versionFromProps(props)).toBe('Android 15.0')
    expect(physicalNameFromProps(props, 'SERIAL-1')).toBe('FakeCo Pixel Fake')
    expect(physicalNameFromProps({ 'ro.product.model': 'Pixel Fake' }, 'SERIAL-1')).toBe('Pixel Fake')
    expect(physicalNameFromProps({}, 'SERIAL-1')).toBe('SERIAL-1')
    expect(parseAvdName('Fake Pixel AVD\nOK\n')).toBe('Fake Pixel AVD')
    expect(parseAvdName('OK\nKO: unknown\n')).toBeNull()
    expect(parseAdbDevices('List of devices attached\nemulator-5554 device product:sdk\nSERIAL-1 offline\n')).toEqual([
      { serial: 'emulator-5554', state: 'device' },
      { serial: 'SERIAL-1', state: 'offline' },
    ])
  })

  it('reads SEMU frame headers and scans Annex-B access units for codec and keyframes', () => {
    const payload = Uint8Array.of(0, 0, 0, 1, 0x65, 0xaa, 0xbb)
    const framed = new Uint8Array(16 + payload.length)
    const view = new DataView(framed.buffer)
    view.setUint32(0, 0x53_45_4d_55, false)
    framed[4] = 1
    framed[5] = 1
    view.setBigUint64(8, 1_234_567n, false)
    framed.set(payload, 16)
    const parsed = parseSemuFrame(framed)
    expect(parsed.hasHeader).toBe(true)
    expect(parsed.keyframe).toBe(true)
    expect(parsed.flags).toBe(1)
    expect(parsed.timestamp).toBe(1_234_567)
    expect(Array.from(parsed.data)).toEqual(Array.from(payload))
    const bare = parseSemuFrame(payload)
    expect(bare.hasHeader).toBe(false)
    expect(Array.from(bare.data)).toEqual(Array.from(payload))
    const wrongVersion = framed.slice()
    wrongVersion[4] = 2
    expect(parseSemuFrame(wrongVersion).hasHeader).toBe(false)

    const sps = Uint8Array.of(0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f)
    const pps = Uint8Array.of(0, 0, 0, 1, 0x68, 0xce)
    const idr = Uint8Array.of(0, 0, 0, 1, 0x65, 0x88)
    const delta = Uint8Array.of(0, 0, 1, 0x41, 0x9a)
    const combined = new Uint8Array(sps.length + pps.length + idr.length)
    combined.set(sps, 0)
    combined.set(pps, sps.length)
    combined.set(idr, sps.length + pps.length)
    expect(scanAnnexB(combined)).toEqual({ codec: 'avc1.42C01F', hasIdr: true })
    expect(scanAnnexB(delta)).toEqual({ codec: null, hasIdr: false })
    const fixtureScan = scanAnnexB(h264Fixture)
    expect(fixtureScan.codec).toBe('avc1.42C01F')
    expect(fixtureScan.hasIdr).toBe(true)
  })

  it('translates Android accessibility nodes to normalized frames and skips invalid ones', () => {
    const wrapped = parseAndroidAccessibility({
      ok: true,
      screen: { width: 1080, height: 2400 },
      nodes: [
        {
          id: '0',
          text: 'Settings',
          contentDescription: '',
          resourceId: 'com.fake:id/title',
          className: 'android.widget.TextView',
          enabled: true,
          bounds: { left: 108, top: 240, right: 972, bottom: 432 },
        },
        {
          id: '1',
          text: 'Open',
          contentDescription: 'Open settings',
          resourceId: '',
          className: 'android.widget.Button',
          enabled: false,
          bounds: { left: 0, top: 1200, right: 540, bottom: 1440 },
        },
        { id: '2', text: 'broken', bounds: { left: 10, top: 10, right: 10, bottom: 20 } },
      ],
    })
    expect(wrapped.ok).toBe(true)
    if (wrapped.ok) {
      expect(wrapped.snapshot.screen).toEqual({ width: 1080, height: 2400 })
      expect(wrapped.snapshot.elements).toEqual([
        {
          id: '0',
          label: 'Settings',
          role: 'android.widget.TextView',
          value: null,
          enabled: true,
          frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
        },
        {
          id: '1',
          label: 'Open settings',
          role: 'android.widget.Button',
          value: 'Open',
          enabled: false,
          frame: { x: 0, y: 0.5, width: 0.5, height: 0.1 },
        },
      ])
    }
    const duplicateResourceIds = parseAndroidAccessibility({
      ok: true,
      screen: { width: 100, height: 200 },
      nodes: [
        {
          id: '10',
          text: 'First',
          contentDescription: '',
          resourceId: 'com.fake:id/row',
          className: 'android.widget.TextView',
          enabled: true,
          bounds: { left: 0, top: 0, right: 100, bottom: 20 },
        },
        {
          id: '11',
          text: 'Second',
          contentDescription: '',
          resourceId: 'com.fake:id/row',
          className: 'android.widget.TextView',
          enabled: true,
          bounds: { left: 0, top: 20, right: 100, bottom: 40 },
        },
        {
          id: '',
          text: 'Third',
          contentDescription: '',
          resourceId: '',
          className: 'android.widget.TextView',
          enabled: true,
          bounds: { left: 0, top: 40, right: 100, bottom: 60 },
        },
      ],
    })
    expect(duplicateResourceIds.ok).toBe(true)
    if (duplicateResourceIds.ok) {
      expect(duplicateResourceIds.snapshot.elements.map(element => element.id)).toEqual(['10', '11', '2'])
      expect(duplicateResourceIds.snapshot.elements.map(element => element.label)).toEqual(['First', 'Second', 'Third'])
    }
    const refused = parseAndroidAccessibility({ ok: false, error: 'uiautomator failed' })
    expect(refused).toEqual({ ok: false, error: 'uiautomator failed' })
  })

  it('parses fold sensor values, postures and unsupported sensors', () => {
    expect(parseHingeAngle('hinge-angle0 = 179.5\nOK')).toBe(179.5)
    expect(parseHingeAngle("KO: unknown sensor name: 'hinge-angle0'")).toBeNull()
    expect(foldSensorUnsupported("KO: 'hinge-angle0' sensor is disabled")).toBe(true)
    expect(foldSensorUnsupported('OK')).toBe(false)
    expect(parseDeviceStatePosture("Base state: name='CLOSED'")).toBe('closed')
    expect(parseDeviceStatePosture("name='OPENED'")).toBe('open')
    expect(parseDeviceStatePosture("name='HALF_OPENED'")).toBeNull()
    expect(postureFromHingeAngle(0)).toBe('closed')
    expect(postureFromHingeAngle(180)).toBe('open')
    expect(postureFromHingeAngle(90)).toBeNull()
    expect(parseFoldStatus('hinge-angle0 = 180\nOK', "Base state: name='OPENED'")).toEqual({ supported: true, posture: 'open' })
    expect(parseFoldStatus('hinge-angle0 = 0\nOK', null)).toEqual({ supported: true, posture: 'closed' })
    expect(parseFoldStatus('KO: unknown sensor name: hinge-angle0', null)).toEqual({ supported: false, posture: null })
    expect(parseFoldStatus("KO: 'hinge-angle0' sensor is disabled", null)).toEqual({ supported: false, posture: null })
  })

  it('checks complete PNG chunks and finds a PNG after leading text', () => {
    const dimensions = parsePng(screenshotPng)
    expect(dimensions).not.toBeNull()
    expect(dimensions?.width).toBeGreaterThan(0)
    expect(dimensions?.height).toBeGreaterThan(0)
    expect(parsePng(screenshotPng.slice(0, screenshotPng.length - 8))).toBeNull()
    const corrupted = screenshotPng.slice()
    corrupted[100] = (corrupted[100] ?? 0) ^ 0xff
    expect(parsePng(corrupted)).toBeNull()
    const withPrefix = new Uint8Array(5 + screenshotPng.length)
    withPrefix.set([1, 2, 3, 4, 5], 0)
    withPrefix.set(screenshotPng, 5)
    expect(findPngStart(withPrefix)).toBe(5)
    expect(findPngStart(new Uint8Array(10))).toBe(-1)
  })
})
