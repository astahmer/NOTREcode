import { LIVE_INPUT_MAX_EVENTS } from './device-input.ts'
import type { LiveInputEvent, LiveViewerInputState } from './device-input.ts'

export const LIVE_INPUT_BATCH_EVENTS = LIVE_INPUT_MAX_EVENTS
const LIVE_RENEWAL_LEAD_MAX_MS = 5000
export const LIVE_RETRY_DELAY_MS = 1000
export const LIVE_RETRY_DELAY_MAX_MS = 10_000
export const LIVE_FIRST_PICTURE_TIMEOUT_MS = 30_000
export const LIVE_RETIRE_TIMEOUT_MS = 2000
export const LIVE_WAITING_PILL_DELAY_MS = 2000
export const LIVE_KEY_WAIT_MS = 1000
export const LIVE_DECODE_MAX_QUEUED_FRAMES = 4

export const liveRenewalDelay = (maxStreamMs: number): number => {
  if (!Number.isFinite(maxStreamMs) || maxStreamMs <= 0) {
    return 0
  }
  const lead = Math.min(LIVE_RENEWAL_LEAD_MAX_MS, Math.max(0, Math.floor(maxStreamMs * 0.25)))
  return Math.max(0, maxStreamMs - lead)
}

export const rebeginLiveViewerInput = (state: LiveViewerInputState) => {
  const events: Array<LiveInputEvent> = []
  if (state.activePointer !== null) {
    events.push({ _tag: 'pointer', action: 'begin', x: state.activePointer.x, y: state.activePointer.y })
  }
  for (const press of state.pressedKeys) {
    events.push({ _tag: 'key', action: 'down', code: press.code, key: press.key, modifiers: press.modifiers })
  }
  return { events, state: { activePointer: state.activePointer, pressedKeys: [...state.pressedKeys], lastBatchSeq: null } }
}
