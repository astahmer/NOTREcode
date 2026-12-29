import { Schema } from 'effect'

export const ConversationOrder = Schema.Literals(['oldest', 'newest'])
export type ConversationOrder = typeof ConversationOrder.Type

export const ConversationFilterKey = Schema.Literals(['bots', 'resolved', 'events'])
export type ConversationFilterKey = typeof ConversationFilterKey.Type

export interface ConversationFilterItem {
  readonly key: ConversationFilterKey
  readonly label: string
}

export const conversationFilterItems: ReadonlyArray<ConversationFilterItem> = [
  { key: 'bots', label: 'Hide bots' },
  { key: 'resolved', label: 'Hide resolved' },
  { key: 'events', label: 'Hide commits and events' },
]

export const ConversationFilters = Schema.Record(Schema.String, Schema.Boolean)
export type ConversationFilters = typeof ConversationFilters.Type

export const ConversationChoice = Schema.Struct({
  filters: ConversationFilters,
  order: ConversationOrder,
})
export type ConversationChoice = typeof ConversationChoice.Type

export const defaultConversationChoice: ConversationChoice = {
  filters: { bots: false, resolved: false, events: false },
  order: 'oldest',
}

export const ConversationChoiceChange = Schema.TaggedUnion({
  Filter: { filter: ConversationFilterKey, checked: Schema.Boolean },
  Order: { order: ConversationOrder },
})
export type ConversationChoiceChange = typeof ConversationChoiceChange.Type

// oxlint-disable-next-line antislop/no-export-bag -- the conversation choice vocabulary: storage, filtering, toolbar, state and the conversation tests share the filter schemas, defaults, labels and toggle helpers
export const activeConversationFilterCount = (choice: ConversationChoice): number =>
  conversationFilterItems.filter(item => choice.filters[item.key] === true).length

export const toggledConversationFilter = (choice: ConversationChoice, key: ConversationFilterKey, checked: boolean): ConversationChoice => ({
  ...choice,
  filters: { ...choice.filters, [key]: checked },
})

export const switchedConversationOrder = (order: ConversationOrder): ConversationOrder => (order === 'oldest' ? 'newest' : 'oldest')

export const conversationOrderLabel = (order: ConversationOrder): string => (order === 'oldest' ? 'Oldest first' : 'Newest first')
