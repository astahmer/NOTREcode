import { Effect, Match, Option, Schema } from 'effect'
import { withBrowserStorage } from '../browser-storage/browser-storage.ts'
import { ConversationFilters, ConversationOrder, defaultConversationChoice } from './conversation-choice.ts'
import type { ConversationChoice as ConversationChoiceType, ConversationChoiceChange } from './conversation-choice.ts'

export const CONVERSATION_CHOICE_STORAGE_KEY = 'pr-cockpit:conversation-choice:v1'

const StoredObject = Schema.Record(Schema.String, Schema.Json)
const decodeStoredObject = Schema.decodeUnknownOption(Schema.fromJsonString(StoredObject))
const decodeFilters = Schema.decodeUnknownOption(ConversationFilters)
const decodeOrder = Schema.decodeUnknownOption(ConversationOrder)

interface ParsedChoice {
  readonly root: Readonly<Record<string, Schema.Json>>
  readonly choice: ConversationChoiceType
}

const parseStoredChoice = (stored: string | null): ParsedChoice | null => {
  if (stored === null) {
    return null
  }
  const decodedRoot = decodeStoredObject(stored)
  if (Option.isNone(decodedRoot)) {
    return null
  }
  const root = decodedRoot.value
  const rawFilters = root['filters']
  let filters: ConversationFilters = {}
  if (rawFilters !== undefined) {
    const decodedFilters = decodeFilters(rawFilters)
    if (Option.isNone(decodedFilters)) {
      return null
    }
    filters = decodedFilters.value
  }
  const rawOrder = root['order']
  let order: ConversationOrder = defaultConversationChoice.order
  if (rawOrder !== undefined) {
    const decodedOrder = decodeOrder(rawOrder)
    if (Option.isNone(decodedOrder)) {
      return null
    }
    order = decodedOrder.value
  }
  return {
    root,
    choice: {
      filters: { ...defaultConversationChoice.filters, ...filters },
      order,
    },
  }
}

// oxlint-disable-next-line antislop/no-export-bag -- the saved conversation choice seam: the detail panel reads and writes the stored filters and order, and the storage and conversation scene tests check the saved choice
export const readStoredConversationChoice = (stored: string | null): ConversationChoiceType => parseStoredChoice(stored)?.choice ?? defaultConversationChoice

export const updatedStoredConversationChoice = (stored: string | null, change: ConversationChoiceChange): string => {
  const parsed = parseStoredChoice(stored)
  const root = parsed?.root ?? {}
  const base = parsed?.choice ?? defaultConversationChoice
  const rawFilters = root['filters']
  const storedFilters = rawFilters === undefined ? null : decodeFilters(rawFilters)
  const currentFilters = storedFilters === null || Option.isNone(storedFilters) ? base.filters : storedFilters.value
  return Match.valueTags(change, {
    Filter: change => {
      const next = {
        ...root,
        filters: { ...currentFilters, [change.filter]: change.checked },
        order: base.order,
      }
      return JSON.stringify(next)
    },
    Order: change => {
      const next = {
        ...root,
        filters: rawFilters === undefined ? base.filters : rawFilters,
        order: change.order,
      }
      return JSON.stringify(next)
    },
  })
}

export const readConversationChoice: Effect.Effect<ConversationChoiceType> = withBrowserStorage(storage =>
  readStoredConversationChoice(storage.getItem(CONVERSATION_CHOICE_STORAGE_KEY)),
).pipe(Effect.orElseSucceed(() => defaultConversationChoice))

export const changeConversationChoice = (change: ConversationChoiceChange): Effect.Effect<void> =>
  withBrowserStorage(storage => {
    const next = updatedStoredConversationChoice(storage.getItem(CONVERSATION_CHOICE_STORAGE_KEY), change)
    storage.setItem(CONVERSATION_CHOICE_STORAGE_KEY, next)
  }).pipe(Effect.ignore)
