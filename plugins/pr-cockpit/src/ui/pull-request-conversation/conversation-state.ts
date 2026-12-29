import { Match, Schema } from 'effect'
import { ConversationChoice, defaultConversationChoice, switchedConversationOrder, toggledConversationFilter } from './conversation-choice.ts'
import type { ConversationMessage } from './conversation-message.ts'

export const ConversationState = Schema.Struct({
  restored: Schema.Boolean,
  choice: ConversationChoice,
  menuOpen: Schema.Boolean,
  showAll: Schema.Boolean,
  revealed: Schema.Array(Schema.String),
  touchedHere: Schema.Array(Schema.String),
})
export type ConversationState = typeof ConversationState.Type

export const initialConversationState: ConversationState = {
  restored: false,
  choice: defaultConversationChoice,
  menuOpen: false,
  showAll: false,
  revealed: [],
  touchedHere: [],
}

export const conversationTransition = (state: ConversationState, message: ConversationMessage): ConversationState =>
  Match.valueTags(message, {
    LoadedConversationChoice: loaded => ({ ...state, restored: true, choice: loaded.choice }),
    KeptConversationChoice: () => state,
    OpenedConversationFilterMenu: () => (state.menuOpen ? state : { ...state, menuOpen: true }),
    ClosedConversationFilterMenu: () => (state.menuOpen ? { ...state, menuOpen: false } : state),
    ToggledConversationFilter: toggled => ({
      ...state,
      choice: toggledConversationFilter(state.choice, toggled.filter, toggled.checked),
      showAll: false,
      touchedHere: [],
    }),
    SwitchedConversationOrder: () => ({ ...state, choice: { ...state.choice, order: switchedConversationOrder(state.choice.order) } }),
    ToggledShownHiddenRemarks: () => ({ ...state, showAll: !state.showAll }),
    RevealedRemarkId: revealed => (state.revealed.includes(revealed.remarkId) ? state : { ...state, revealed: [...state.revealed, revealed.remarkId] }),
    TouchedRemark: touched => (state.touchedHere.includes(touched.remarkId) ? state : { ...state, touchedHere: [...state.touchedHere, touched.remarkId] }),
    ClickedLoadMoreConversation: () => state,
    CompletedFocusLoadedRemark: () => state,
    CompletedRemarkMark: () => state,
  })
