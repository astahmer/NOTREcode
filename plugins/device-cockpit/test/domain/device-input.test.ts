import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import {
  LIVE_INPUT_MAX_EVENTS,
  LIVE_INPUT_MAX_TEXT_BYTES,
  LiveInputBatch,
  applyLiveInputEvents,
  emptyLiveViewerInputState,
  liveInputEventSupportedOn,
  releaseLiveViewerInput,
  viewerBatchIsStale,
} from '../../src/domain/device-input.ts'
import type { LiveInputEvent } from '../../src/domain/device-input.ts'

const decode = Schema.decodeUnknownSync(LiveInputBatch)
const modifiers = { alt: false, ctrl: false, meta: false, shift: true }
const events: ReadonlyArray<LiveInputEvent> = [
  { _tag: 'pointer', action: 'begin', x: 0.25, y: 0.75 },
  { _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers },
  { _tag: 'text', text: 'hello' },
  { _tag: 'button', button: 'home' },
  { _tag: 'rotate' },
]

describe('live input schema', () => {
  it('accepts every event kind and the largest batch', () => {
    const batch = decode({ viewerId: 'viewer-1', batchSeq: 0, events })
    expect(batch.events).toHaveLength(5)
    const full = decode({
      viewerId: 'viewer-1',
      batchSeq: 1,
      events: Array.from({ length: LIVE_INPUT_MAX_EVENTS }, () => ({ _tag: 'rotate' })),
    })
    expect(full.events).toHaveLength(LIVE_INPUT_MAX_EVENTS)
  })

  it('refuses 65 events, coordinates outside 0..1 and negative batch sequences', () => {
    expect(() =>
      decode({
        viewerId: 'viewer-1',
        batchSeq: 0,
        events: Array.from({ length: LIVE_INPUT_MAX_EVENTS + 1 }, () => ({ _tag: 'rotate' })),
      }),
    ).toThrow()
    expect(() => decode({ viewerId: 'viewer-1', batchSeq: 0, events: [{ _tag: 'pointer', action: 'move', x: 1.01, y: 0.5 }] })).toThrow()
    expect(() => decode({ viewerId: 'viewer-1', batchSeq: 0, events: [{ _tag: 'pointer', action: 'move', x: 0.5, y: -0.01 }] })).toThrow()
    expect(() => decode({ viewerId: 'viewer-1', batchSeq: -1, events: [] })).toThrow()
  })

  it('has a pure platform table where text works on Android and not on iOS', () => {
    expect(liveInputEventSupportedOn('ios', { _tag: 'text', text: 'hi' })).toBe(false)
    expect(liveInputEventSupportedOn('android', { _tag: 'text', text: 'hi' })).toBe(true)
    expect(liveInputEventSupportedOn('ios', { _tag: 'pointer', action: 'begin', x: 0.5, y: 0.5 })).toBe(true)
    expect(liveInputEventSupportedOn('ios', { _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers })).toBe(true)
    expect(liveInputEventSupportedOn('android', { _tag: 'button', button: 'home' })).toBe(true)
    expect(liveInputEventSupportedOn('ios', { _tag: 'rotate' })).toBe(true)
  })

  it('counts text in UTF-8 bytes, not UTF-16 code units', () => {
    const exactAscii = 'a'.repeat(LIVE_INPUT_MAX_TEXT_BYTES)
    expect(decode({ viewerId: 'viewer-1', batchSeq: 0, events: [{ _tag: 'text', text: exactAscii }] }).events).toHaveLength(1)
    expect(() => decode({ viewerId: 'viewer-1', batchSeq: 0, events: [{ _tag: 'text', text: `${exactAscii}a` }] })).toThrow()
    const exactTwoByte = 'é'.repeat(LIVE_INPUT_MAX_TEXT_BYTES / 2)
    expect(decode({ viewerId: 'viewer-1', batchSeq: 0, events: [{ _tag: 'text', text: exactTwoByte }] }).events).toHaveLength(1)
    expect(() => decode({ viewerId: 'viewer-1', batchSeq: 0, events: [{ _tag: 'text', text: `${exactTwoByte}é` }] })).toThrow()
  })
})

describe('live viewer input state', () => {
  it('tracks one pressed pointer and held keys, and refuses old or repeated batch sequences', () => {
    const first = applyLiveInputEvents(emptyLiveViewerInputState, 0, [
      { _tag: 'pointer', action: 'begin', x: 0.1, y: 0.2 },
      { _tag: 'pointer', action: 'move', x: 0.6, y: 0.8 },
      { _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers },
    ])
    expect(first.activePointer).toEqual({ x: 0.6, y: 0.8 })
    expect(first.pressedKeys).toHaveLength(1)
    expect(viewerBatchIsStale(first, 0)).toBe(true)
    expect(viewerBatchIsStale(first, 1)).toBe(false)
    const second = applyLiveInputEvents(first, 1, [{ _tag: 'key', action: 'up', code: 'KeyA', key: 'a', modifiers }])
    expect(second.pressedKeys).toEqual([])
    expect(viewerBatchIsStale(second, 1)).toBe(true)
    expect(viewerBatchIsStale(second, 0)).toBe(true)
    expect(viewerBatchIsStale(second, 2)).toBe(false)
  })

  it('releases the pressed pointer at its last point and every held key when the viewer ends', () => {
    const held = applyLiveInputEvents(emptyLiveViewerInputState, 0, [
      { _tag: 'pointer', action: 'begin', x: 0.1, y: 0.2 },
      { _tag: 'pointer', action: 'move', x: 0.4, y: 0.9 },
      { _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers },
      { _tag: 'key', action: 'down', code: 'KeyB', key: 'b', modifiers: { ...modifiers, shift: false } },
    ])
    const released = releaseLiveViewerInput(held)
    expect(released.events).toEqual([
      { _tag: 'pointer', action: 'end', x: 0.4, y: 0.9 },
      { _tag: 'key', action: 'up', code: 'KeyA', key: 'a', modifiers },
      { _tag: 'key', action: 'up', code: 'KeyB', key: 'b', modifiers: { ...modifiers, shift: false } },
    ])
    expect(released.state).toEqual(emptyLiveViewerInputState)
  })
})
