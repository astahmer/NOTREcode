import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { HandoffSubject } from './handoff-state.ts'

export const HandoffMessage = UiSchema.TaggedEnum({
  Pressed: { subject: HandoffSubject },
  PickedThread: { threadId: Schema.String },
  CancelledChooser: {},
})
export type HandoffMessage = typeof HandoffMessage.Type
