import { Schema } from 'effect'
import { LiveMedia } from '../../domain/device-live.ts'
import { DeviceOrientation } from '../../domain/device-values.ts'

const LiveScreenPhase = Schema.Literals(['connecting', 'streaming', 'error'])
type LiveScreenPhase = typeof LiveScreenPhase.Type

export const LiveScreenState = Schema.Struct({
  phase: LiveScreenPhase,
  hasPicture: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  retryDetail: Schema.NullOr(Schema.String),
  waitingPill: Schema.NullOr(Schema.String),
  inputPill: Schema.NullOr(Schema.String),
  inputConnected: Schema.Boolean,
  orientation: Schema.NullOr(DeviceOrientation),
  media: Schema.NullOr(LiveMedia),
})
export type LiveScreenState = typeof LiveScreenState.Type

export const initialLiveScreenState: LiveScreenState = {
  phase: 'connecting',
  hasPicture: false,
  error: null,
  retryDetail: null,
  waitingPill: null,
  inputPill: null,
  inputConnected: false,
  orientation: null,
  media: null,
}
