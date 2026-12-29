/* oxlint-disable antislop/no-export-bag -- the live input schemas, platform support and viewer state helpers are shared by the server platforms, the live view, contracts and tests; a namespace class would only wrap them. */
import { Match, Schema } from 'effect'

export const LIVE_INPUT_MAX_EVENTS = 64
export const LIVE_INPUT_MAX_TEXT_BYTES = 19_200

const utf8 = new TextEncoder()
const utf8ByteLength = (text: string): number => utf8.encode(text).length

const UnitInterval = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
type UnitInterval = typeof UnitInterval.Type

export const KeyModifiers = Schema.Struct({
  alt: Schema.Boolean,
  ctrl: Schema.Boolean,
  meta: Schema.Boolean,
  shift: Schema.Boolean,
})
export type KeyModifiers = typeof KeyModifiers.Type

export const LiveInputEvent = Schema.Union([
  Schema.TaggedStruct('pointer', { action: Schema.Literals(['begin', 'move', 'end']), x: UnitInterval, y: UnitInterval }),
  Schema.TaggedStruct('key', {
    action: Schema.Literals(['down', 'up']),
    code: Schema.NonEmptyString,
    key: Schema.String,
    modifiers: KeyModifiers,
  }),
  Schema.TaggedStruct('text', {
    text: Schema.String.check(
      Schema.makeFilter(text => utf8ByteLength(text) <= LIVE_INPUT_MAX_TEXT_BYTES || `text is at most ${LIVE_INPUT_MAX_TEXT_BYTES} UTF-8 bytes`),
    ),
  }),
  Schema.TaggedStruct('button', { button: Schema.Literals(['home', 'back', 'recents', 'power']) }),
  Schema.TaggedStruct('rotate', {}),
])
export type LiveInputEvent = typeof LiveInputEvent.Type

export const LiveInputBatch = Schema.Struct({
  viewerId: Schema.NonEmptyString,
  batchSeq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  events: Schema.Array(LiveInputEvent).check(Schema.isMaxLength(LIVE_INPUT_MAX_EVENTS)),
})
export type LiveInputBatch = typeof LiveInputBatch.Type

export const LiveInputAck = Schema.Struct({ batchSeq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })
export type LiveInputAck = typeof LiveInputAck.Type

type PlatformSupport = Readonly<Record<'ios' | 'android', boolean>>

const liveInputEventPlatformSupport = {
  pointer: { ios: true, android: true },
  key: { ios: true, android: true },
  text: { ios: false, android: true },
  button: { ios: true, android: true },
  rotate: { ios: true, android: true },
} satisfies Readonly<Record<LiveInputEvent['_tag'], PlatformSupport>>

export const liveInputEventSupportedOn = (platform: 'ios' | 'android', event: LiveInputEvent): boolean => liveInputEventPlatformSupport[event._tag][platform]

interface LivePointerPosition {
  readonly x: number
  readonly y: number
}

export interface LiveKeyPress {
  readonly code: string
  readonly key: string
  readonly modifiers: KeyModifiers
}

export interface LiveViewerInputState {
  readonly activePointer: LivePointerPosition | null
  readonly pressedKeys: ReadonlyArray<LiveKeyPress>
  readonly lastBatchSeq: number | null
}

export const emptyLiveViewerInputState: LiveViewerInputState = {
  activePointer: null,
  pressedKeys: [],
  lastBatchSeq: null,
}

export const viewerBatchIsStale = (state: LiveViewerInputState, batchSeq: number): boolean => state.lastBatchSeq !== null && batchSeq <= state.lastBatchSeq

const applyEvent = (state: LiveViewerInputState, event: LiveInputEvent): LiveViewerInputState => {
  const unchanged = () => state
  return Match.valueTags(event, {
    pointer: event => {
      if (event.action === 'begin') {
        return { ...state, activePointer: { x: event.x, y: event.y } }
      }
      if (event.action === 'move') {
        return state.activePointer === null ? state : { ...state, activePointer: { x: event.x, y: event.y } }
      }
      return state.activePointer === null ? state : { ...state, activePointer: null }
    },
    key: event => {
      if (event.action === 'down') {
        const press: LiveKeyPress = { code: event.code, key: event.key, modifiers: event.modifiers }
        return { ...state, pressedKeys: [...state.pressedKeys.filter(existing => existing.code !== event.code), press] }
      }
      return { ...state, pressedKeys: state.pressedKeys.filter(existing => existing.code !== event.code) }
    },
    text: unchanged,
    button: unchanged,
    rotate: unchanged,
  })
}

export const applyLiveInputEvents = (state: LiveViewerInputState, batchSeq: number, events: ReadonlyArray<LiveInputEvent>): LiveViewerInputState => {
  const next = events.reduce(applyEvent, state)
  return { ...next, lastBatchSeq: batchSeq }
}

export const releaseLiveViewerInput = (state: LiveViewerInputState) => {
  const events: Array<LiveInputEvent> = []
  if (state.activePointer !== null) {
    events.push({ _tag: 'pointer', action: 'end', x: state.activePointer.x, y: state.activePointer.y })
  }
  for (const press of state.pressedKeys) {
    events.push({ _tag: 'key', action: 'up', code: press.code, key: press.key, modifiers: press.modifiers })
  }
  return { events, state: { activePointer: null, pressedKeys: [], lastBatchSeq: null } }
}
