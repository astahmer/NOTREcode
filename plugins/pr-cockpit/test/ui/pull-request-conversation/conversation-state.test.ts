import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { ConversationMessage } from '../../../src/ui/pull-request-conversation/conversation-message.ts'
import { conversationTransition, initialConversationState } from '../../../src/ui/pull-request-conversation/conversation-state.ts'

describe('conversation state', () => {
  it('restores the stored choice and opens and closes the filter menu', () => {
    const loaded = conversationTransition(
      initialConversationState,
      ConversationMessage.LoadedConversationChoice({
        choice: { filters: { bots: true, resolved: false, events: false }, order: 'newest' },
      }),
    )
    expect(loaded.restored).toBe(true)
    expect(loaded.choice).toEqual({ filters: { bots: true, resolved: false, events: false }, order: 'newest' })
    const opened = conversationTransition(loaded, ConversationMessage.OpenedConversationFilterMenu())
    expect(opened.menuOpen).toBe(true)
    expect(conversationTransition(opened, ConversationMessage.ToggledConversationFilter({ filter: 'resolved', checked: true })).menuOpen).toBe(true)
    expect(conversationTransition(opened, ConversationMessage.ClosedConversationFilterMenu()).menuOpen).toBe(false)
  })

  it('switches filters and order, clears touched reminders only when a filter changes, and keeps revealed ids', () => {
    const touched = conversationTransition(initialConversationState, ConversationMessage.TouchedRemark({ remarkId: 'thread-1' }))
    expect(touched.touchedHere).toEqual(['thread-1'])
    const filtered = conversationTransition(touched, ConversationMessage.ToggledConversationFilter({ filter: 'resolved', checked: true }))
    expect(filtered.choice.filters).toEqual({ bots: false, resolved: true, events: false })
    expect(filtered.touchedHere).toEqual([])
    const ordered = conversationTransition(
      conversationTransition(touched, ConversationMessage.SwitchedConversationOrder()),
      ConversationMessage.RevealedRemarkId({ remarkId: 'remark-1' }),
    )
    expect(ordered.choice.order).toBe('newest')
    expect(ordered.touchedHere).toEqual(['thread-1'])
    expect(ordered.revealed).toEqual(['remark-1'])
    expect(conversationTransition(ordered, ConversationMessage.RevealedRemarkId({ remarkId: 'remark-1' })).revealed).toEqual(['remark-1'])
    expect(conversationTransition(ordered, ConversationMessage.TouchedRemark({ remarkId: 'thread-1' })).touchedHere).toEqual(['thread-1'])
  })

  it('shows hidden remarks here and hides them again without changing the choice', () => {
    const shown = conversationTransition(initialConversationState, ConversationMessage.ToggledShownHiddenRemarks())
    expect(shown.showAll).toBe(true)
    expect(shown.choice).toEqual(initialConversationState.choice)
    expect(conversationTransition(shown, ConversationMessage.ToggledShownHiddenRemarks()).showAll).toBe(false)
  })
})
