import { readFileSync } from '../support/node-sync.ts'
import { describe, expect, it } from '@effect/vitest'
import {
  accessibilityErrorOf,
  contentSizeTextSize,
  eventLogBatchFromSse,
  foregroundAppFromAppState,
  initialSseState,
  parseAccessibilitySnapshot,
  parseAvccChunk,
  parseIosConfig,
  parseMjpegChunk,
  parseSseText,
  parseTaggedMessage,
  screenInfoFromConfig,
} from '../../src/server/ios-protocol.ts'
import { parsePng } from '../../src/server/png.ts'
import {
  edgeForOrientation,
  hidUsageOf,
  initialIosInputState,
  iosKeyboardLayoutFromDefaults,
  nextRequestedOrientation,
  parseIosDefaultsStringList,
  transformShownPoint,
  translateIosInputEvents,
} from '../../src/server/ios-input.ts'
import type { IosInputState, IosKeyboardLayout } from '../../src/server/ios-input.ts'
import type { KeyModifiers, LiveInputEvent } from '../../src/domain/device-input.ts'
import type { Json } from '../../src/server/json.ts'

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(`../support/fixtures/${name}`, import.meta.url)))

const jpegDimensions = (bytes: Uint8Array): { readonly width: number; readonly height: number } | null => {
  let offset = 2
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = bytes[offset + 1] ?? 0
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2
      continue
    }
    const length = ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)
    if (marker >= 0xc0 && marker <= 0xc3) {
      const height = ((bytes[offset + 5] ?? 0) << 8) | (bytes[offset + 6] ?? 0)
      const width = ((bytes[offset + 7] ?? 0) << 8) | (bytes[offset + 8] ?? 0)
      return { width, height }
    }
    offset += 2 + length
  }
  return null
}

const tagged = (tag: number, payload: Json): Uint8Array => {
  const json = new TextEncoder().encode(JSON.stringify(payload))
  const bytes = new Uint8Array(1 + json.length)
  bytes[0] = tag
  bytes.set(json, 1)
  return bytes
}

describe('iOS protocol helpers', () => {
  it('parses the generated AVCC sample across arbitrary cuts and keeps the repeated decoder', () => {
    const sample = fixture('ios/avcc-first-frames.bin')
    const records: Array<{ readonly tag: number; readonly length: number }> = []
    let rest: Uint8Array = new Uint8Array(0)
    for (let offset = 0; offset < sample.length; offset += 997) {
      const step = parseAvccChunk(rest, sample.subarray(offset, Math.min(sample.length, offset + 997)))
      records.push(...step.records.map(record => ({ tag: record.tag, length: record.payload.length })))
      rest = step.rest
    }
    expect(rest.length).toBe(0)
    const firstWave = parseAvccChunk(new Uint8Array(0), sample)
    expect(jpegDimensions(firstWave.records[0]?.payload ?? new Uint8Array())).toEqual({ width: 236, height: 512 })
    expect(sample.length).toBeLessThan(60_000)
    expect(records).toEqual([
      { tag: 4, length: 14_419 },
      { tag: 1, length: 48 },
      { tag: 2, length: 3768 },
      { tag: 1, length: 48 },
      { tag: 2, length: 3339 },
      { tag: 3, length: 287 },
      { tag: 3, length: 224 },
      { tag: 3, length: 218 },
      { tag: 3, length: 205 },
      { tag: 3, length: 207 },
    ])
  })

  it('parses multipart MJPEG frames split inside headers and data', () => {
    const jpeg = fixture('ios/still.jpg')
    const header = new TextEncoder().encode(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`)
    const trailer = new TextEncoder().encode('\r\n')
    const bytes = new Uint8Array(header.length + jpeg.length + trailer.length)
    bytes.set(header, 0)
    bytes.set(jpeg, header.length)
    bytes.set(trailer, header.length + jpeg.length)
    const frames: Array<Uint8Array> = []
    let rest: Uint8Array = new Uint8Array(0)
    for (let offset = 0; offset < bytes.length; offset += 131) {
      const step = parseMjpegChunk(rest, bytes.subarray(offset, Math.min(bytes.length, offset + 131)))
      frames.push(...step.frames)
      rest = step.rest
    }
    expect(frames).toHaveLength(1)
    expect(frames[0]?.length).toBe(jpeg.length)
    expect(frames[0]?.[0]).toBe(0xff)
    expect(frames[0]?.[1]).toBe(0xd8)
    expect(rest.length).toBe(0)
    expect(jpeg.length).toBeLessThan(60_000)
    expect(jpegDimensions(jpeg)).toEqual({ width: 236, height: 512 })
  })

  it('checks complete PNGs and rejects truncated or corrupted ones', () => {
    const png = fixture('screenshot.png')
    expect(parsePng(png)).toEqual({ width: 300, height: 650 })
    expect(parsePng(png.subarray(0, png.length - 2))).toBeNull()
    const corrupted = new Uint8Array(png)
    corrupted[30] = (corrupted[30] ?? 0) ^ 0xff
    expect(parsePng(corrupted)).toBeNull()
    expect(parsePng(new Uint8Array([1, 2, 3]))).toBeNull()
    const iosPng = fixture('ios/screenshot-1179.png')
    expect(iosPng.length).toBeLessThan(60_000)
    expect(parsePng(iosPng)).toEqual({ width: 1179, height: 2556 })
  })

  it('uses the observed screen orientation, never the requested one', () => {
    const config = parseIosConfig({
      width: 1180,
      height: 2556,
      orientation: 'landscape_left',
      screenOrientation: 'portrait',
      inputUnavailable: false,
    })
    expect(config?.observedOrientation).toBe('portrait')
    const info = screenInfoFromConfig(config!, 'portrait')
    expect(info).toEqual({
      width: 1180,
      height: 2556,
      orientation: 'portrait',
      quarterTurns: 0,
      inputAvailable: true,
      inputUnavailableReason: null,
    })
    expect(parseIosConfig({ width: 0, height: 0, orientation: 'portrait' })?.observedOrientation).toBeNull()
    expect(screenInfoFromConfig(parseIosConfig({ width: 0, height: 0 })!, 'portrait')).toBeNull()
  })

  it('maps text size categories like the panel expects', () => {
    expect(contentSizeTextSize('small')).toBe('small')
    expect(contentSizeTextSize('medium')).toBe('small')
    expect(contentSizeTextSize('extra-small')).toBe('small')
    expect(contentSizeTextSize('large')).toBe('default')
    expect(contentSizeTextSize('extra-large')).toBe('large')
    expect(contentSizeTextSize('extra-extra-large')).toBe('large')
    expect(contentSizeTextSize('accessibility-large')).toBe('extra-large')
  })

  it('normalizes accessibility frames to 0..1 and keeps fallbacks', () => {
    const snapshot = parseAccessibilitySnapshot({
      screen: { width: 100, height: 200 },
      elements: [
        { id: 'a', label: 'A', value: null, role: 'button', enabled: true, frame: { x: 10, y: 20, width: 50, height: 100 } },
        { path: 'b', label: 'B', value: 'v', type: 'text', frame: { x: -5, y: 0, width: 200, height: 10 } },
      ],
    })
    expect(snapshot?.elements).toEqual([
      { id: 'a', label: 'A', role: 'button', value: null, enabled: true, frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 } },
      { id: 'b', label: 'B', role: 'text', value: 'v', enabled: true, frame: { x: 0, y: 0, width: 1, height: 0.05 } },
    ])
    expect(accessibilityErrorOf({ errors: ['Timed out waiting for accessibility response'] })).toBe('Timed out waiting for accessibility response')
    expect(accessibilityErrorOf({ errors: [] })).toBeNull()
    const tree = parseAccessibilitySnapshot([
      {
        frame: { x: 0, y: 0, width: 393, height: 852 },
        children: [
          {
            type: 'Button',
            frame: { x: 119.333333, y: 284, width: 64, height: 86.666667 },
            AXLabel: 'Photos',
            AXValue: null,
            AXUniqueId: 'Photos',
            role_description: 'button',
            enabled: true,
            children: [],
          },
          {
            frame: { x: 0, y: 0, width: 393, height: 426 },
            AXLabel: 'Settings',
            AXValue: 'on',
            role_description: 'button',
            enabled: false,
            children: [],
          },
        ],
      },
    ])
    expect(tree?.screen).toEqual({ width: 393, height: 852 })
    expect(tree?.elements).toHaveLength(2)
    expect(tree?.elements[0]?.id).toBe('Photos')
    expect(tree?.elements[0]?.label).toBe('Photos')
    expect(tree?.elements[0]?.role).toBe('button')
    expect(tree?.elements[0]?.frame.x).toBeCloseTo(119.333333 / 393, 5)
    expect(tree?.elements[0]?.frame.height).toBeCloseTo(86.666667 / 852, 5)
    expect(tree?.elements[1]).toMatchObject({ label: 'Settings', value: 'on', enabled: false })
  })

  it('parses SSE events split across reads and maps event log and foreground data', () => {
    const first = parseSseText(
      initialSseState,
      ': keepalive\n\ndata: {"events":[{"id":1,"timestamp":"2026-12-28T08:00:00.000Z","summary":"One"}]}\n\ndata: {"ev',
    )
    const second = parseSseText(first.state, 'ent":{"timestamp":2000,"kind":"tap","action":"begin","status":"error"}}\n\n')
    expect(first.events).toHaveLength(1)
    expect(second.events).toEqual(['{"event":{"timestamp":2000,"kind":"tap","action":"begin","status":"error"}}'])
    const batch = eventLogBatchFromSse(JSON.parse(first.events[0] ?? ''))
    expect(batch !== null && 'reset' in batch ? batch.reset : []).toEqual([{ at: Date.parse('2026-12-28T08:00:00.000Z'), summary: 'One' }])
    const appended = eventLogBatchFromSse(JSON.parse(second.events[0] ?? ''))
    expect(appended !== null && 'append' in appended ? appended.append : null).toEqual({ at: 2000, summary: 'tap begin (failed)' })
    expect(foregroundAppFromAppState({ bundleId: 'com.apple.Safari', pid: 1 })).toEqual({ appId: 'com.apple.Safari' })
    expect(foregroundAppFromAppState({ bundleId: 'com.apple.Preferences((null))' })).toEqual({ appId: 'com.apple.Preferences' })
    expect(foregroundAppFromAppState({ app: { bundleId: 'com.apple.Preferences((null))' } })).toEqual({ appId: 'com.apple.Preferences' })
    expect(foregroundAppFromAppState({ bundleId: 'com.example.app' })).toEqual({ appId: 'com.example.app' })
    expect(foregroundAppFromAppState({ bundleId: '((null))' })).toEqual({ appId: null })
    expect(foregroundAppFromAppState({ pid: 1 })).toEqual({ appId: null })
    expect(parseTaggedMessage(tagged(0x82, { width: 10 }))?.tag).toBe(0x82)
  })

  it('translates rotation undo, edge swipes, repeated keys and text without effect', () => {
    expect(transformShownPoint('portrait', 0.2, 0.4)).toEqual({ x: 0.2, y: 0.4 })
    expect(transformShownPoint('landscape_left', 0.2, 0.4)).toEqual({ x: 0.4, y: 0.8 })
    expect(transformShownPoint('landscape_right', 0.2, 0.4)).toEqual({ x: 0.6, y: 0.2 })
    expect(transformShownPoint('portrait_upside_down', 0.2, 0.4)).toEqual({ x: 0.8, y: 0.6 })
    expect(edgeForOrientation('portrait')).toBe(3)
    expect(edgeForOrientation('landscape_left')).toBe(4)
    expect(edgeForOrientation('landscape_right')).toBe(1)
    expect(hidUsageOf('KeyA', 'a')).toBe(0x04)
    expect(hidUsageOf('Digit1', '1')).toBe(0x1e)
    expect(hidUsageOf('Digit0', '0')).toBe(0x27)
    expect(hidUsageOf('Backspace', 'Backspace')).toBe(0x2a)
    expect(nextRequestedOrientation('portrait')).toBe('landscape_left')
    expect(nextRequestedOrientation('landscape_right')).toBe('portrait')
    const fromObserved = translateIosInputEvents(initialIosInputState(), [{ _tag: 'rotate' }], 'landscape_left')
    expect(fromObserved.ok && parseTaggedMessage(fromObserved.messages[0] ?? new Uint8Array())?.payload).toEqual({
      orientation: 'portrait_upside_down',
    })

    const swipe = translateIosInputEvents(
      initialIosInputState(),
      [
        { _tag: 'pointer', action: 'begin', x: 0.5, y: 0.99 },
        { _tag: 'pointer', action: 'move', x: 0.5, y: 0.5 },
        { _tag: 'pointer', action: 'end', x: 0.5, y: 0.4 },
      ],
      'portrait',
    )
    expect(swipe.ok).toBe(true)
    if (swipe.ok) {
      expect(swipe.messages.map(message => parseTaggedMessage(message)?.payload)).toEqual([
        { type: 'begin', x: 0.5, y: 0.99, edge: 3 },
        { type: 'move', x: 0.5, y: 0.5, edge: 3 },
        { type: 'end', x: 0.5, y: 0.4, edge: 3 },
      ])
    }

    const tap = translateIosInputEvents(
      initialIosInputState(),
      [
        { _tag: 'pointer', action: 'begin', x: 0.5, y: 0.99 },
        { _tag: 'pointer', action: 'end', x: 0.5, y: 0.99 },
      ],
      'portrait',
    )
    expect(tap.ok).toBe(true)
    if (tap.ok) {
      expect(tap.messages.map(message => parseTaggedMessage(message)?.payload)).toEqual([
        { type: 'begin', x: 0.5, y: 0.99 },
        { type: 'end', x: 0.5, y: 0.99 },
      ])
    }

    const down = translateIosInputEvents(
      initialIosInputState(),
      [{ _tag: 'key', action: 'down', code: 'KeyB', key: 'b', modifiers: { alt: false, ctrl: false, meta: false, shift: false } }],
      'portrait',
    )
    expect(down.ok).toBe(true)
    if (down.ok) {
      const repeated = translateIosInputEvents(
        down.state,
        [{ _tag: 'key', action: 'down', code: 'KeyB', key: 'b', modifiers: { alt: false, ctrl: false, meta: false, shift: true } }],
        'portrait',
      )
      expect(repeated.ok).toBe(true)
      if (repeated.ok) {
        expect(repeated.messages.map(message => parseTaggedMessage(message)?.payload)).toEqual([
          { type: 'up', usage: 0x05 },
          { type: 'down', usage: 0x05, key: 'b', shifted: true },
        ])
      }
    }

    const metaModifiers = { alt: false, ctrl: false, meta: true, shift: false }
    const chord = translateIosInputEvents(
      initialIosInputState(),
      [{ _tag: 'key', action: 'down', code: 'KeyR', key: 'r', modifiers: metaModifiers }],
      'portrait',
    )
    expect(chord.ok).toBe(true)
    if (chord.ok) {
      expect(chord.messages.map(message => parseTaggedMessage(message)?.payload)).toEqual([
        { type: 'down', usage: 0xe3 },
        { type: 'down', usage: 0x15 },
        { type: 'up', usage: 0x15 },
        { type: 'up', usage: 0xe3 },
      ])
      expect(Array.from(chord.state.pressedUsages)).toEqual([])
      const laterUp = translateIosInputEvents(chord.state, [{ _tag: 'key', action: 'up', code: 'KeyR', key: 'r', modifiers: metaModifiers }], 'portrait')
      expect(laterUp.ok && laterUp.messages.length).toBe(0)
    }
    const heldCommand = translateIosInputEvents(
      { ...initialIosInputState(), pressedUsages: new Set([0xe3]) },
      [{ _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers: metaModifiers }],
      'portrait',
    )
    expect(heldCommand.ok).toBe(true)
    if (heldCommand.ok) {
      expect(heldCommand.messages.map(message => parseTaggedMessage(message)?.payload)).toEqual([
        { type: 'down', usage: 0x04 },
        { type: 'up', usage: 0x04 },
      ])
      expect(Array.from(heldCommand.state.pressedUsages)).toEqual([0xe3])
    }

    const text = translateIosInputEvents(initialIosInputState(), [{ _tag: 'text', text: 'hello' }], 'portrait')
    expect(text.ok && text.messages.length === 0).toBe(true)
    const unavailable = translateIosInputEvents(initialIosInputState(), [{ _tag: 'button', button: 'recents' }], 'portrait')
    expect(unavailable.ok).toBe(false)
  })
})

const noModifiers: KeyModifiers = { alt: false, ctrl: false, meta: false, shift: false }
const modifiersOf = (patch: Partial<KeyModifiers>): KeyModifiers => ({ ...noModifiers, ...patch })
const keyEvent = (
  action: 'down' | 'up',
  code: string,
  key: string,
  modifiers: Partial<KeyModifiers> = {},
): Extract<LiveInputEvent, { readonly _tag: 'key' }> => ({
  _tag: 'key',
  action,
  code,
  key,
  modifiers: modifiersOf(modifiers),
})

const payloadsOf = (result: ReturnType<typeof translateIosInputEvents>): ReadonlyArray<unknown> => {
  expect(result.ok).toBe(true)
  return result.ok ? result.messages.map(message => parseTaggedMessage(message)?.payload) : []
}

const translateKeys = (events: ReadonlyArray<LiveInputEvent>, layout: IosKeyboardLayout = 'french', state: IosInputState = initialIosInputState()) => {
  const result = translateIosInputEvents(state, events, 'portrait', layout)
  return { result, payloads: payloadsOf(result) }
}

describe('iOS keyboard layout defaults', () => {
  it('recognizes French keyboards and rejects Belgian, Swiss and Canadian French layouts', () => {
    for (const keyboards of [
      '(\n    "fr_FR@hw=French;sw=AZERTY"\n)',
      '(\n    "fr_FR@hw=Automatic;sw=AZERTY-French"\n)',
      '(\n    "fr_FR@hw=Automatic;sw=AZERTY"\n)',
      '(\n    "fr_FR@hw=Automatic"\n)',
      '(\n    "en_US@hw=Automatic;sw=AZERTY-French"\n)',
      '(\n    "fr_FR@sw=AZERTY-French"\n)',
      '(\n    "fr_FR@sw=AZERTY"\n)',
      '(\n    "en_US@sw=AZERTY-French"\n)',
      '(\n    "fr_FR"\n)',
    ]) {
      expect(iosKeyboardLayoutFromDefaults(keyboards, null)).toBe('french')
    }
    for (const keyboards of [
      '(\n    "fr_BE@hw=Belgian;sw=AZERTY"\n)',
      '(\n    "fr_CH@hw=SwissFrench;sw=QWERTZ"\n)',
      '(\n    "fr_CA@hw=CanadianFrench;sw=CSA"\n)',
      '(\n    "fr_FR@hw=Automatic;sw=QWERTY"\n)',
      '(\n    "en_US@hw=Automatic;sw=AZERTY"\n)',
      '(\n    "fr_BE@hw=Automatic;sw=AZERTY"\n)',
      '(\n    "fr_BE"\n)',
      '(\n    "en_US@hw=Automatic;sw=QWERTY",\n    "fr_FR@hw=French;sw=AZERTY"\n)',
      '(\n    "de_DE@hw=Automatic;sw=QWERTZ"\n)',
    ]) {
      expect(iosKeyboardLayoutFromDefaults(keyboards, '(\n    "fr-FR"\n)')).toBe('positions')
    }
  })

  it('uses AppleLanguages only when AppleKeyboards has no list, and treats failures as unknown', () => {
    for (const languages of ['(\n    "fr-FR",\n    "en-US"\n)', '(fr-FR)', '(\n    fr,\n    en\n)', '"fr"']) {
      expect(iosKeyboardLayoutFromDefaults(null, languages)).toBe('french')
      expect(iosKeyboardLayoutFromDefaults('()', languages)).toBe('french')
      expect(iosKeyboardLayoutFromDefaults('(\n)\n', languages)).toBe('french')
    }
    for (const languages of ['(\n    "fr-CA",\n    "fr-FR"\n)', '(fr-BE)', '(fr-CH)', '(\n    "en-US",\n    "fr-FR"\n)', '()', '']) {
      expect(iosKeyboardLayoutFromDefaults(null, languages)).toBe('positions')
      expect(iosKeyboardLayoutFromDefaults('()', languages)).toBe('positions')
    }
    expect(iosKeyboardLayoutFromDefaults(null, null)).toBe('positions')
  })

  it('reads quoted and unquoted list entries together in order', () => {
    expect(parseIosDefaultsStringList('(en, "fr-FR", de)')).toEqual(['en', 'fr-FR', 'de'])
    expect(parseIosDefaultsStringList('("fr-FR", en)')).toEqual(['fr-FR', 'en'])
    expect(parseIosDefaultsStringList('(\n    en,\n    "fr-FR"\n)')).toEqual(['en', 'fr-FR'])
    expect(iosKeyboardLayoutFromDefaults('(en, "fr-FR")', null)).toBe('positions')
    expect(iosKeyboardLayoutFromDefaults(null, '(en, "fr-FR")')).toBe('positions')
    expect(iosKeyboardLayoutFromDefaults(null, '("fr-FR", en)')).toBe('french')
  })
})

describe('French AZERTY key translation', () => {
  it('maps US-layout letters and accented letters to the French key usages', () => {
    const cases = [
      ['KeyA', 'a', 0x14],
      ['KeyQ', 'q', 0x04],
      ['KeyZ', 'z', 0x1a],
      ['KeyW', 'w', 0x1d],
      ['KeyM', 'm', 0x33],
      ['KeyE', 'é', 0x1f],
    ] as const
    for (const [code, key, usage] of cases) {
      const { result, payloads } = translateKeys([keyEvent('down', code, key), keyEvent('up', code, key)])
      expect(payloads).toEqual([
        { type: 'down', usage, key },
        { type: 'up', usage },
      ])
      expect(result.ok && Array.from(result.state.pressedUsages)).toEqual([])
      expect(result.ok && result.state.pressedKeyUsages.size).toBe(0)
    }
  })

  it('maps US-layout digits and punctuation with the modifiers the French key needs', () => {
    const one = translateKeys([keyEvent('down', 'Digit1', '1'), keyEvent('up', 'Digit1', '1')])
    expect(one.payloads).toEqual([
      { type: 'down', usage: 0xe1 },
      { type: 'down', usage: 0x1e, key: '1', shifted: true },
      { type: 'up', usage: 0x1e },
      { type: 'up', usage: 0xe1 },
    ])
    expect(one.result.ok && Array.from(one.result.state.pressedUsages)).toEqual([])
    expect(one.result.ok && one.result.state.pressedKeyUsages.size).toBe(0)

    const period = translateKeys([keyEvent('down', 'Period', '.'), keyEvent('up', 'Period', '.')])
    expect(period.payloads).toEqual([
      { type: 'down', usage: 0xe1 },
      { type: 'down', usage: 0x36, key: '.', shifted: true },
      { type: 'up', usage: 0x36 },
      { type: 'up', usage: 0xe1 },
    ])

    const exclamation = translateKeys([
      keyEvent('down', 'ShiftLeft', 'Shift', { shift: true }),
      keyEvent('down', 'Digit1', '!', { shift: true }),
      keyEvent('up', 'Digit1', '!', { shift: true }),
      keyEvent('up', 'ShiftLeft', 'Shift'),
    ])
    expect(exclamation.payloads).toEqual([
      { type: 'down', usage: 0xe1 },
      { type: 'up', usage: 0xe1 },
      { type: 'down', usage: 0x25, key: '!' },
      { type: 'up', usage: 0x25 },
      { type: 'down', usage: 0xe1 },
      { type: 'up', usage: 0xe1 },
    ])
    expect(exclamation.result.ok && Array.from(exclamation.result.state.pressedUsages)).toEqual([])

    const question = translateKeys([
      keyEvent('down', 'ShiftLeft', 'Shift', { shift: true }),
      keyEvent('down', 'Slash', '?', { shift: true }),
      keyEvent('up', 'Slash', '?', { shift: true }),
      keyEvent('up', 'ShiftLeft', 'Shift'),
    ])
    expect(question.payloads).toEqual([
      { type: 'down', usage: 0xe1 },
      { type: 'down', usage: 0x10, key: '?', shifted: true },
      { type: 'up', usage: 0x10 },
      { type: 'up', usage: 0xe1 },
    ])

    const at = translateKeys([
      keyEvent('down', 'ShiftLeft', 'Shift', { shift: true }),
      keyEvent('down', 'Digit2', '@', { shift: true }),
      keyEvent('up', 'Digit2', '@', { shift: true }),
      keyEvent('up', 'ShiftLeft', 'Shift'),
    ])
    expect(at.payloads).toEqual([
      { type: 'down', usage: 0xe1 },
      { type: 'up', usage: 0xe1 },
      { type: 'down', usage: 0x64, key: '@' },
      { type: 'up', usage: 0x64 },
      { type: 'down', usage: 0xe1 },
      { type: 'up', usage: 0xe1 },
    ])

    const optionKey = translateKeys([
      keyEvent('down', 'AltLeft', 'Alt', { alt: true }),
      keyEvent('down', 'KeyE', 'é', { alt: true }),
      keyEvent('up', 'KeyE', 'é', { alt: true }),
      keyEvent('up', 'AltLeft', 'Alt'),
    ])
    expect(optionKey.payloads).toEqual([
      { type: 'down', usage: 0xe2 },
      { type: 'up', usage: 0xe2 },
      { type: 'down', usage: 0x1f, key: 'é' },
      { type: 'up', usage: 0x1f },
      { type: 'down', usage: 0xe2 },
      { type: 'up', usage: 0xe2 },
    ])

    const brace = translateKeys([keyEvent('down', 'BracketLeft', '{'), keyEvent('up', 'BracketLeft', '{')])
    expect(brace.payloads).toEqual([
      { type: 'down', usage: 0xe2 },
      { type: 'down', usage: 0x22, key: '{' },
      { type: 'up', usage: 0x22 },
      { type: 'up', usage: 0xe2 },
    ])
  })

  it('keeps Shift held across several keys and restores it after a key that needs none', () => {
    const { result, payloads } = translateKeys([
      keyEvent('down', 'ShiftLeft', 'Shift', { shift: true }),
      keyEvent('down', 'KeyA', 'A', { shift: true }),
      keyEvent('up', 'KeyA', 'A', { shift: true }),
      keyEvent('down', 'Digit1', '!', { shift: true }),
      keyEvent('up', 'Digit1', '!', { shift: true }),
      keyEvent('down', 'KeyQ', 'Q', { shift: true }),
      keyEvent('up', 'KeyQ', 'Q', { shift: true }),
      keyEvent('up', 'ShiftLeft', 'Shift'),
    ])
    expect(payloads).toEqual([
      { type: 'down', usage: 0xe1 },
      { type: 'down', usage: 0x14, key: 'A', shifted: true },
      { type: 'up', usage: 0x14 },
      { type: 'up', usage: 0xe1 },
      { type: 'down', usage: 0x25, key: '!' },
      { type: 'up', usage: 0x25 },
      { type: 'down', usage: 0xe1 },
      { type: 'down', usage: 0x04, key: 'Q', shifted: true },
      { type: 'up', usage: 0x04 },
      { type: 'up', usage: 0xe1 },
    ])
    expect(result.ok && Array.from(result.state.pressedUsages)).toEqual([])
  })

  it('taps a key whose modifiers changed and leaves nothing held for its key-up or repeat', () => {
    const one = translateKeys([keyEvent('down', 'Digit1', '1'), keyEvent('down', 'Digit1', '1'), keyEvent('up', 'Digit1', '1')])
    expect(one.payloads).toEqual([
      { type: 'down', usage: 0xe1 },
      { type: 'down', usage: 0x1e, key: '1', shifted: true },
      { type: 'up', usage: 0x1e },
      { type: 'up', usage: 0xe1 },
      { type: 'down', usage: 0xe1 },
      { type: 'down', usage: 0x1e, key: '1', shifted: true },
      { type: 'up', usage: 0x1e },
      { type: 'up', usage: 0xe1 },
    ])
    expect(one.result.ok && Array.from(one.result.state.pressedUsages)).toEqual([])
    expect(one.result.ok && one.result.state.pressedKeyUsages.size).toBe(0)

    const held = translateKeys([keyEvent('down', 'KeyA', 'a'), keyEvent('down', 'KeyA', 'a'), keyEvent('up', 'KeyA', 'a')])
    expect(held.payloads).toEqual([
      { type: 'down', usage: 0x14, key: 'a' },
      { type: 'up', usage: 0x14 },
      { type: 'down', usage: 0x14, key: 'a' },
      { type: 'up', usage: 0x14 },
    ])
    expect(held.result.ok && Array.from(held.result.state.pressedUsages)).toEqual([])
  })

  it('releases the usage really sent for a code when Shift changed before key-up', () => {
    const held = translateKeys([keyEvent('down', 'Digit1', '!'), keyEvent('up', 'ShiftLeft', 'Shift'), keyEvent('up', 'Digit1', '1')])
    expect(held.payloads).toEqual([
      { type: 'down', usage: 0x25, key: '!' },
      { type: 'up', usage: 0x25 },
    ])
    expect(held.result.ok && held.result.state.pressedKeyUsages.size).toBe(0)
  })

  it('uses the French key of the letter for Control+A and keeps Command+R reaching R', () => {
    const control = translateKeys([
      keyEvent('down', 'ControlLeft', 'Control', { ctrl: true }),
      keyEvent('down', 'KeyA', 'a', { ctrl: true }),
      keyEvent('up', 'KeyA', 'a', { ctrl: true }),
      keyEvent('up', 'ControlLeft', 'Control'),
    ])
    expect(control.payloads).toEqual([
      { type: 'down', usage: 0xe0 },
      { type: 'down', usage: 0x14, key: 'a' },
      { type: 'up', usage: 0x14 },
      { type: 'up', usage: 0xe0 },
    ])

    const command = translateKeys([keyEvent('down', 'KeyR', 'r', { meta: true }), keyEvent('up', 'KeyR', 'r', { meta: true })])
    expect(command.payloads).toEqual([
      { type: 'down', usage: 0xe3 },
      { type: 'down', usage: 0x15 },
      { type: 'up', usage: 0x15 },
      { type: 'up', usage: 0xe3 },
    ])
    expect(command.result.ok && Array.from(command.result.state.pressedUsages)).toEqual([])
    const laterUp = translateKeys([keyEvent('up', 'KeyR', 'r', { meta: true })], 'french', command.result.ok ? command.result.state : initialIosInputState())
    expect(laterUp.payloads).toEqual([])
  })

  it('keeps the real Shift and Option with Command or Control held', () => {
    const commandShift = translateKeys([
      keyEvent('down', 'ShiftLeft', 'Shift', { shift: true }),
      keyEvent('down', 'KeyR', 'r', { meta: true, shift: true }),
      keyEvent('up', 'KeyR', 'r', { meta: true, shift: true }),
      keyEvent('up', 'ShiftLeft', 'Shift'),
    ])
    expect(commandShift.payloads).toEqual([
      { type: 'down', usage: 0xe1 },
      { type: 'down', usage: 0xe3 },
      { type: 'down', usage: 0x15, shifted: true },
      { type: 'up', usage: 0x15 },
      { type: 'up', usage: 0xe3 },
      { type: 'up', usage: 0xe1 },
    ])

    const controlShift = translateKeys([
      keyEvent('down', 'ControlLeft', 'Control', { ctrl: true }),
      keyEvent('down', 'ShiftLeft', 'Shift', { ctrl: true, shift: true }),
      keyEvent('down', 'Digit1', '!', { ctrl: true, shift: true }),
      keyEvent('up', 'Digit1', '!', { ctrl: true, shift: true }),
      keyEvent('up', 'ShiftLeft', 'Shift'),
      keyEvent('up', 'ControlLeft', 'Control'),
    ])
    expect(controlShift.payloads).toEqual([
      { type: 'down', usage: 0xe0 },
      { type: 'down', usage: 0xe1 },
      { type: 'down', usage: 0x25, key: '!', shifted: true },
      { type: 'up', usage: 0x25 },
      { type: 'up', usage: 0xe1 },
      { type: 'up', usage: 0xe0 },
    ])
    expect(controlShift.result.ok && Array.from(controlShift.result.state.pressedUsages)).toEqual([])

    const controlOption = translateKeys([
      keyEvent('down', 'AltLeft', 'Alt', { alt: true }),
      keyEvent('down', 'ControlLeft', 'Control', { alt: true, ctrl: true }),
      keyEvent('down', 'KeyA', 'a', { alt: true, ctrl: true }),
      keyEvent('up', 'KeyA', 'a', { alt: true, ctrl: true }),
      keyEvent('up', 'ControlLeft', 'Control'),
      keyEvent('up', 'AltLeft', 'Alt'),
    ])
    expect(controlOption.payloads).toEqual([
      { type: 'down', usage: 0xe2 },
      { type: 'down', usage: 0xe0 },
      { type: 'down', usage: 0x14, key: 'a' },
      { type: 'up', usage: 0x14 },
      { type: 'up', usage: 0xe0 },
      { type: 'up', usage: 0xe2 },
    ])
  })

  it('maps dead-key characters to the dead key and Space', () => {
    const caret = translateKeys([
      keyEvent('down', 'ShiftLeft', 'Shift', { shift: true }),
      keyEvent('down', 'Digit6', '^', { shift: true }),
      keyEvent('up', 'Digit6', '^', { shift: true }),
      keyEvent('up', 'ShiftLeft', 'Shift'),
    ])
    expect(caret.payloads).toEqual([
      { type: 'down', usage: 0xe1 },
      { type: 'up', usage: 0xe1 },
      { type: 'down', usage: 0x2f },
      { type: 'up', usage: 0x2f },
      { type: 'down', usage: 0xe1 },
      { type: 'up', usage: 0xe1 },
      { type: 'down', usage: 0x2c },
      { type: 'up', usage: 0x2c },
      { type: 'down', usage: 0xe1 },
      { type: 'up', usage: 0xe1 },
    ])

    const tilde = translateKeys([
      keyEvent('down', 'ShiftLeft', 'Shift', { shift: true }),
      keyEvent('down', 'Backquote', '~', { shift: true }),
      keyEvent('up', 'Backquote', '~', { shift: true }),
      keyEvent('up', 'ShiftLeft', 'Shift'),
    ])
    expect(tilde.payloads).toEqual([
      { type: 'down', usage: 0xe1 },
      { type: 'up', usage: 0xe1 },
      { type: 'down', usage: 0xe2 },
      { type: 'down', usage: 0x11 },
      { type: 'up', usage: 0x11 },
      { type: 'up', usage: 0xe2 },
      { type: 'down', usage: 0xe1 },
      { type: 'up', usage: 0xe1 },
      { type: 'down', usage: 0x2c },
      { type: 'up', usage: 0x2c },
      { type: 'down', usage: 0xe1 },
      { type: 'up', usage: 0xe1 },
    ])

    const backquote = translateKeys([keyEvent('down', 'Backquote', '`'), keyEvent('up', 'Backquote', '`')])
    expect(backquote.payloads).toEqual([
      { type: 'down', usage: 0x31 },
      { type: 'up', usage: 0x31 },
      { type: 'down', usage: 0x2c },
      { type: 'up', usage: 0x2c },
    ])
  })

  it('composes accented letters from a dead key and a base key without Space', () => {
    const circumflex = translateKeys([keyEvent('down', 'KeyA', 'â'), keyEvent('up', 'KeyA', 'â')])
    expect(circumflex.payloads).toEqual([
      { type: 'down', usage: 0x2f },
      { type: 'up', usage: 0x2f },
      { type: 'down', usage: 0x14 },
      { type: 'up', usage: 0x14 },
    ])
    expect(circumflex.result.ok && Array.from(circumflex.result.state.pressedUsages)).toEqual([])

    const tilde = translateKeys([keyEvent('down', 'KeyN', 'ñ'), keyEvent('up', 'KeyN', 'ñ')])
    expect(tilde.payloads).toEqual([
      { type: 'down', usage: 0xe2 },
      { type: 'down', usage: 0x11 },
      { type: 'up', usage: 0x11 },
      { type: 'up', usage: 0xe2 },
      { type: 'down', usage: 0x11 },
      { type: 'up', usage: 0x11 },
    ])

    const unknownMark = translateKeys([keyEvent('down', 'KeyC', 'č'), keyEvent('up', 'KeyC', 'č')])
    expect(unknownMark.payloads).toEqual([])
  })

  it('releases a held key on key-up even when the key-up reports an unmapped key', () => {
    const held = translateKeys([keyEvent('down', 'KeyA', 'a'), keyEvent('up', 'KeyA', 'Dead')])
    expect(held.payloads).toEqual([
      { type: 'down', usage: 0x14, key: 'a' },
      { type: 'up', usage: 0x14 },
    ])
    expect(held.result.ok && held.result.state.pressedKeyUsages.size).toBe(0)
  })

  it('sends a no-break space from Space as the ordinary space bar', () => {
    const plain = translateKeys([keyEvent('down', 'Space', '\u00a0'), keyEvent('up', 'Space', '\u00a0')])
    expect(plain.payloads).toEqual([
      { type: 'down', usage: 0x2c, key: ' ' },
      { type: 'up', usage: 0x2c },
    ])
    const option = translateKeys([
      keyEvent('down', 'AltLeft', 'Alt', { alt: true }),
      keyEvent('down', 'Space', '\u00a0', { alt: true }),
      keyEvent('up', 'Space', '\u00a0', { alt: true }),
      keyEvent('up', 'AltLeft', 'Alt'),
    ])
    expect(option.payloads).toEqual([
      { type: 'down', usage: 0xe2 },
      { type: 'up', usage: 0xe2 },
      { type: 'down', usage: 0x2c, key: ' ' },
      { type: 'up', usage: 0x2c },
      { type: 'down', usage: 0xe2 },
      { type: 'up', usage: 0xe2 },
    ])
  })

  it('releases a held Space before the closing Space of a dead key', () => {
    const fast = translateKeys([keyEvent('down', 'Space', ' '), keyEvent('down', 'Digit6', '^'), keyEvent('up', 'Digit6', '^'), keyEvent('up', 'Space', ' ')])
    expect(fast.payloads).toEqual([
      { type: 'down', usage: 0x2c, key: ' ' },
      { type: 'up', usage: 0x2c },
      { type: 'down', usage: 0x2f },
      { type: 'up', usage: 0x2f },
      { type: 'down', usage: 0x2c },
      { type: 'up', usage: 0x2c },
    ])
    expect(fast.result.ok && Array.from(fast.result.state.pressedUsages)).toEqual([])
    expect(fast.result.ok && fast.result.state.pressedKeyUsages.size).toBe(0)
  })

  it('uses the character table for composed characters that arrive with code Space and keeps space as the space bar', () => {
    const apostrophe = translateKeys([keyEvent('down', 'Space', "'"), keyEvent('up', 'Space', "'")])
    expect(apostrophe.payloads).toEqual([
      { type: 'down', usage: 0x21, key: "'" },
      { type: 'up', usage: 0x21 },
    ])
    const space = translateKeys([keyEvent('down', 'Space', ' '), keyEvent('up', 'Space', ' ')])
    expect(space.payloads).toEqual([
      { type: 'down', usage: 0x2c, key: ' ' },
      { type: 'up', usage: 0x2c },
    ])
  })

  it('leaves unknown layouts and non-character keys unchanged and sends nothing for unknown French characters', () => {
    const positional = translateKeys(
      [keyEvent('down', 'KeyA', 'a'), keyEvent('up', 'KeyA', 'a'), keyEvent('down', 'Digit1', '1'), keyEvent('up', 'Digit1', '1')],
      'positions',
    )
    expect(positional.payloads).toEqual([
      { type: 'down', usage: 0x04, key: 'a' },
      { type: 'up', usage: 0x04 },
      { type: 'down', usage: 0x1e, key: '1' },
      { type: 'up', usage: 0x1e },
    ])

    const unknownCharacter = translateKeys([keyEvent('down', 'KeyA', '中'), keyEvent('up', 'KeyA', '中')], 'french')
    expect(unknownCharacter.payloads).toEqual([])
    expect(unknownCharacter.result.ok && Array.from(unknownCharacter.result.state.pressedUsages)).toEqual([])
    expect(unknownCharacter.result.ok && unknownCharacter.result.state.pressedKeyUsages.size).toBe(0)

    const deadKeyPositional = translateKeys([keyEvent('down', 'Digit6', '^', { shift: true }), keyEvent('up', 'Digit6', '^')], 'positions')
    expect(deadKeyPositional.payloads).toEqual([
      { type: 'down', usage: 0x23, key: '^', shifted: true },
      { type: 'up', usage: 0x23 },
    ])

    const unchangedKeys = translateKeys([
      keyEvent('down', 'Backspace', 'Backspace'),
      keyEvent('up', 'Backspace', 'Backspace'),
      keyEvent('down', 'Tab', 'Tab'),
      keyEvent('up', 'Tab', 'Tab'),
      keyEvent('down', 'Enter', 'Enter'),
      keyEvent('up', 'Enter', 'Enter'),
      keyEvent('down', 'ArrowLeft', 'ArrowLeft'),
      keyEvent('up', 'ArrowLeft', 'ArrowLeft'),
      keyEvent('down', 'F1', 'F1'),
      keyEvent('up', 'F1', 'F1'),
      keyEvent('down', 'Numpad1', '1'),
      keyEvent('up', 'Numpad1', '1'),
    ])
    expect(unchangedKeys.payloads).toEqual([
      { type: 'down', usage: 0x2a },
      { type: 'up', usage: 0x2a },
      { type: 'down', usage: 0x2b },
      { type: 'up', usage: 0x2b },
      { type: 'down', usage: 0x28 },
      { type: 'up', usage: 0x28 },
      { type: 'down', usage: 0x50 },
      { type: 'up', usage: 0x50 },
      { type: 'down', usage: 0x3a },
      { type: 'up', usage: 0x3a },
      { type: 'down', usage: 0x59 },
      { type: 'up', usage: 0x59 },
    ])
  })

  it('keeps AZERTY Mac a on KeyQ the same in both layouts', () => {
    const events = [keyEvent('down', 'KeyQ', 'a'), keyEvent('up', 'KeyQ', 'a')]
    const french = translateKeys(events, 'french')
    const positions = translateKeys(events, 'positions')
    expect(french.payloads).toEqual([
      { type: 'down', usage: 0x14, key: 'a' },
      { type: 'up', usage: 0x14 },
    ])
    expect(french.payloads).toEqual(positions.payloads)
  })
})
