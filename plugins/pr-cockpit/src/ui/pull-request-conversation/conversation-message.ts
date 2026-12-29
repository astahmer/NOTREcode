import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { ConversationChoice, ConversationFilterKey } from './conversation-choice.ts'

export const ConversationMessage = UiSchema.TaggedEnum({
  LoadedConversationChoice: { choice: ConversationChoice },
  KeptConversationChoice: {},
  OpenedConversationFilterMenu: {},
  ClosedConversationFilterMenu: {},
  ToggledConversationFilter: { filter: ConversationFilterKey, checked: Schema.Boolean },
  SwitchedConversationOrder: {},
  ToggledShownHiddenRemarks: {},
  RevealedRemarkId: { remarkId: Schema.String },
  TouchedRemark: { remarkId: Schema.String },
  ClickedLoadMoreConversation: {},
  CompletedFocusLoadedRemark: {},
  CompletedRemarkMark: { markSeq: Schema.Int },
})
export type ConversationMessage = typeof ConversationMessage.Type
