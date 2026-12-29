import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { DiffLineRef } from '../../domain/pull-request-review.ts'

export const ChosenLinesMessage = UiSchema.TaggedEnum({
  PickedLine: { path: Schema.String, ref: DiffLineRef, shift: Schema.Boolean },
  LineAbove: {},
  LineBelow: {},
  Cleared: {},
})
export type ChosenLinesMessage = typeof ChosenLinesMessage.Type
