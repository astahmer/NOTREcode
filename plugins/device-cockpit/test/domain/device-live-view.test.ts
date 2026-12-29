import { describe, expect, it } from '@effect/vitest'
import { applyLiveInputEvents, emptyLiveViewerInputState } from '../../src/domain/device-input.ts'
import {
  LIVE_CONNECTING_TEXT,
  LIVE_ERROR_DEVICE_GONE,
  LIVE_ERROR_NO_VIDEO,
  LIVE_RETRY_CONNECTION_FAILED,
  LIVE_WAITING_TEXT,
  liveInputDisconnectedText,
  liveLeaseEndedText,
  liveScreenAccessibleName,
} from '../../src/domain/device-live-copy.ts'
import { LIVE_DECODE_MAX_QUEUED_FRAMES, liveRenewalDelay, rebeginLiveViewerInput } from '../../src/domain/device-live-control.ts'
import { fitLiveFrame, liveDisplayLayout, livePointerNormalised, liveScreenAspect } from '../../src/domain/device-live-display.ts'
import { LIVE_PASTE_MAX_CHUNKS, liveKeyDownDecision, liveKeyUpDecision, livePasteEvents, splitLiveTextChunks } from '../../src/domain/device-live-keyboard.ts'
import type { LiveScreenInfo } from '../../src/domain/device-live.ts'

const screen = (orientation: LiveScreenInfo['orientation'], quarterTurns: LiveScreenInfo['quarterTurns']): LiveScreenInfo => ({
  width: 1180,
  height: 2556,
  orientation,
  quarterTurns,
  inputAvailable: true,
  inputUnavailableReason: null,
})

const key = (overrides: Partial<Parameters<typeof liveKeyDownDecision>[1]> = {}): Parameters<typeof liveKeyDownDecision>[1] => ({
  code: 'KeyA',
  key: 'a',
  meta: false,
  ctrl: false,
  alt: false,
  shift: false,
  ...overrides,
})

describe('live display geometry', () => {
  it('fits the frame inside the available box without distortion and keeps the portrait defaults', () => {
    expect(liveScreenAspect('ios', null)).toBe(9 / 19.5)
    expect(liveScreenAspect('android', null)).toBe(9 / 20)
    expect(fitLiveFrame(400, 800, 0.5)).toEqual({ width: 400, height: 800 })
    expect(fitLiveFrame(300, 800, 0.5)).toEqual({ width: 300, height: 600 })
    expect(fitLiveFrame(0, 800, 0.5)).toEqual({ width: 0, height: 0 })
  })

  it('swaps and offsets the raw canvas for each quarter turn and passes the rotation as degrees', () => {
    const portrait = liveDisplayLayout(500, 500, 'ios', screen('portrait', 0))
    expect(portrait.frameWidth / portrait.frameHeight).toBeCloseTo(1180 / 2556, 5)
    expect(portrait.frameHeight).toBe(500)
    expect(portrait.rotationDegrees).toBe(0)

    const left = liveDisplayLayout(500, 500, 'ios', screen('landscape_left', 1))
    expect(left.frameWidth / left.frameHeight).toBeCloseTo(2556 / 1180, 5)
    expect(left.frameWidth).toBe(500)
    expect(left.canvasCssWidth).toBeCloseTo(left.frameHeight, 5)
    expect(left.canvasCssHeight).toBeCloseTo(left.frameWidth, 5)
    expect(left.rotationDegrees).toBe(90)
    expect(left.canvasLeft).toBeCloseTo((left.frameWidth - left.frameHeight) / 2, 5)
    expect(left.canvasTop).toBeCloseTo((left.frameHeight - left.frameWidth) / 2, 5)

    expect(liveDisplayLayout(500, 500, 'ios', screen('portrait_upside_down', 2)).rotationDegrees).toBe(180)
    expect(liveDisplayLayout(500, 500, 'ios', screen('landscape_right', 3)).rotationDegrees).toBe(270)
    expect(liveDisplayLayout(500, 500, 'ios', screen('landscape_right', 3)).quarterTurns).toBe(3)
  })

  it('normalises pointer coordinates to the displayed frame and clamps outside points', () => {
    const rect = { left: 10, top: 20, width: 200, height: 400 }
    expect(livePointerNormalised(10, 20, rect)).toEqual({ x: 0, y: 0 })
    expect(livePointerNormalised(210, 20, rect)).toEqual({ x: 1, y: 0 })
    expect(livePointerNormalised(210, 420, rect)).toEqual({ x: 1, y: 1 })
    expect(livePointerNormalised(-40, 999, rect)).toEqual({ x: 0, y: 1 })
    expect(livePointerNormalised(5, 5, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 0, y: 0 })
  })

  it('gives the four corners of the shown picture in every rotation', () => {
    const rect = { left: 5, top: 7, width: 250, height: 500 }
    const corners = [
      { x: 0, y: 0, clientX: rect.left, clientY: rect.top },
      { x: 1, y: 0, clientX: rect.left + rect.width, clientY: rect.top },
      { x: 1, y: 1, clientX: rect.left + rect.width, clientY: rect.top + rect.height },
      { x: 0, y: 1, clientX: rect.left, clientY: rect.top + rect.height },
    ]
    for (const orientation of ['portrait', 'landscape_left', 'portrait_upside_down', 'landscape_right'] as const) {
      const layout = liveDisplayLayout(
        rect.width,
        rect.height,
        'ios',
        screen(orientation, orientation === 'portrait' ? 0 : orientation === 'landscape_left' ? 1 : orientation === 'portrait_upside_down' ? 2 : 3),
      )
      const shownRect = { left: rect.left, top: rect.top, width: layout.frameWidth, height: layout.frameHeight }
      for (const corner of corners) {
        expect(livePointerNormalised(corner.clientX, corner.clientY, shownRect)).toEqual({ x: corner.x, y: corner.y })
      }
    }
  })
})

describe('live keyboard and paste rules', () => {
  it('sends iOS physical keys on down and up, consumes Tab, and leaves browser chords and paste alone', () => {
    expect(liveKeyDownDecision('ios', key())).toEqual({
      preventDefault: true,
      events: [{ _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } }],
    })
    expect(liveKeyDownDecision('ios', key({ code: 'Tab', key: 'Tab' }))).toEqual({
      preventDefault: true,
      events: [{ _tag: 'key', action: 'down', code: 'Tab', key: 'Tab', modifiers: { alt: false, ctrl: false, meta: false, shift: false } }],
    })
    expect(liveKeyUpDecision('ios', key())).toEqual({
      preventDefault: true,
      events: [{ _tag: 'key', action: 'up', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } }],
    })
    expect(liveKeyUpDecision('ios', key({ code: 'KeyE', key: 'Dead' }))).toEqual({
      preventDefault: true,
      events: [{ _tag: 'key', action: 'up', code: 'KeyE', key: 'Dead', modifiers: { alt: false, ctrl: false, meta: false, shift: false } }],
    })
    expect(liveKeyUpDecision('ios', key({ code: 'KeyE', key: 'Process' })).events).toHaveLength(1)
    expect(liveKeyDownDecision('ios', key({ code: 'KeyK', key: 'k', meta: true }))).toEqual({ preventDefault: false, events: [] })
    expect(liveKeyDownDecision('ios', key({ code: 'KeyR', key: 'r', meta: true })).preventDefault).toBe(true)
    expect(liveKeyDownDecision('ios', key({ code: 'KeyV', key: 'v', ctrl: true }))).toEqual({ preventDefault: false, events: [] })
    expect(liveKeyDownDecision('ios', key({ code: 'Insert', key: 'Insert', shift: true }))).toEqual({ preventDefault: false, events: [] })
    expect(liveKeyDownDecision('ios', key({ code: 'KeyE', key: 'Dead' }))).toEqual({ preventDefault: false, events: [] })
    expect(liveKeyDownDecision('ios', key({ code: 'F13', key: 'F13' }))).toEqual({ preventDefault: true, events: [] })
  })

  it('maps Android keys to back, key downs or text, and sends nothing on key up', () => {
    expect(liveKeyDownDecision('android', key({ code: 'Escape', key: 'Escape' }))).toEqual({
      preventDefault: true,
      events: [{ _tag: 'button', button: 'back' }],
    })
    expect(liveKeyDownDecision('android', key({ code: 'ArrowLeft', key: 'ArrowLeft' }))).toEqual({
      preventDefault: true,
      events: [
        {
          _tag: 'key',
          action: 'down',
          code: 'ArrowLeft',
          key: 'ArrowLeft',
          modifiers: { alt: false, ctrl: false, meta: false, shift: false },
        },
      ],
    })
    expect(liveKeyDownDecision('android', key({ code: 'Tab', key: 'Tab' })).preventDefault).toBe(true)
    expect(liveKeyDownDecision('android', key({ code: 'KeyA', key: 'a' }))).toEqual({
      preventDefault: true,
      events: [{ _tag: 'text', text: 'a' }],
    })
    expect(liveKeyDownDecision('android', key({ code: 'KeyA', key: 'a', ctrl: true })).events).toEqual([])
    expect(liveKeyDownDecision('android', key({ code: 'KeyA', key: 'a', meta: true })).preventDefault).toBe(false)
    expect(liveKeyUpDecision('android', key())).toEqual({ preventDefault: false, events: [] })
  })

  it('ignores paste on iOS and splits Android text at 300 UTF-8 bytes, up to 64 chunks', () => {
    expect(livePasteEvents('ios', 'hello')).toEqual([])
    expect(livePasteEvents('android', '')).toEqual([])
    expect(splitLiveTextChunks('a'.repeat(650))).toEqual(['a'.repeat(300), 'a'.repeat(300), 'a'.repeat(50)])
    expect(splitLiveTextChunks('é'.repeat(200))).toEqual(['é'.repeat(150), 'é'.repeat(50)])
    const many = livePasteEvents('android', 'b'.repeat(300 * 70))
    expect(many).toHaveLength(LIVE_PASTE_MAX_CHUNKS)
    expect(many.every(event => event._tag === 'text')).toBe(true)
    expect(livePasteEvents('android', 'hi')[0]).toEqual({ _tag: 'text', text: 'hi' })
  })
})

describe('live control timing, copy and re-beginning a viewer', () => {
  it('renews before the stream lifetime ends, keeping a lead for short test streams too', () => {
    expect(liveRenewalDelay(60_000)).toBe(55_000)
    expect(liveRenewalDelay(1000)).toBe(750)
    expect(liveRenewalDelay(300)).toBe(225)
    expect(liveRenewalDelay(0)).toBe(0)
    expect(LIVE_DECODE_MAX_QUEUED_FRAMES).toBeLessThanOrEqual(4)
  })

  it('keeps the pressed pointer and keys when moving to a new viewer', () => {
    const held = applyLiveInputEvents(emptyLiveViewerInputState, 3, [
      { _tag: 'pointer', action: 'begin', x: 0.2, y: 0.3 },
      { _tag: 'pointer', action: 'move', x: 0.6, y: 0.7 },
      {
        _tag: 'key',
        action: 'down',
        code: 'KeyA',
        key: 'a',
        modifiers: { alt: false, ctrl: false, meta: false, shift: false },
      },
    ])
    const rebegin = rebeginLiveViewerInput(held)
    expect(rebegin.events).toEqual([
      { _tag: 'pointer', action: 'begin', x: 0.6, y: 0.7 },
      {
        _tag: 'key',
        action: 'down',
        code: 'KeyA',
        key: 'a',
        modifiers: { alt: false, ctrl: false, meta: false, shift: false },
      },
    ])
    expect(rebegin.state).toEqual({ activePointer: { x: 0.6, y: 0.7 }, pressedKeys: held.pressedKeys, lastBatchSeq: null })
    expect(rebegin.events.some(event => event._tag === 'pointer' && event.action === 'end')).toBe(false)
  })

  it('uses the agreed state texts and accessible names', () => {
    expect(LIVE_CONNECTING_TEXT).toBe('Connecting video…')
    expect(LIVE_WAITING_TEXT).toBe('Waiting for device video…')
    expect(liveInputDisconnectedText(null)).toBe('Input disconnected, reconnecting…')
    expect(liveInputDisconnectedText('Simulator input is unavailable')).toBe('Input disconnected (Simulator input is unavailable), reconnecting…')
    expect(LIVE_RETRY_CONNECTION_FAILED).toBe('Device stream connection failed. Reconnecting…')
    expect(LIVE_ERROR_NO_VIDEO).toContain('No video received from the device')
    expect(LIVE_ERROR_DEVICE_GONE).toBe('This device is no longer available. Open it again to continue.')
    expect(liveLeaseEndedText('ended')).toBe('Device lease ended: ended')
    expect(liveScreenAccessibleName('ios')).toBe('iOS Simulator screen')
    expect(liveScreenAccessibleName('android')).toBe('Android Emulator screen')
  })
})
