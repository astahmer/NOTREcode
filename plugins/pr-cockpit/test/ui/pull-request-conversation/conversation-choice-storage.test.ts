import '../../support/no-network.ts'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { vi } from 'vitest'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import {
  CONVERSATION_CHOICE_STORAGE_KEY,
  changeConversationChoice,
  readConversationChoice,
  readStoredConversationChoice,
  updatedStoredConversationChoice,
} from '../../../src/ui/pull-request-conversation/conversation-choice-storage.ts'
import { defaultConversationChoice } from '../../../src/ui/pull-request-conversation/conversation-choice.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('conversation choice storage', () => {
  it('gives the defaults when nothing is stored', () => {
    useBrowserPage()
    expect(readStoredConversationChoice(null)).toEqual(defaultConversationChoice)
    expect(Effect.runSync(readConversationChoice)).toEqual(defaultConversationChoice)
  })

  it('reads a missing filter key or missing filters, keeps unknown filter keys, and reads a missing order as oldest first', () => {
    expect(readStoredConversationChoice('{"filters":{"bots":true}}')).toEqual({
      filters: { bots: true, resolved: false, events: false },
      order: 'oldest',
    })
    expect(readStoredConversationChoice('{"order":"newest"}')).toEqual({
      filters: { bots: false, resolved: false, events: false },
      order: 'newest',
    })
    expect(readStoredConversationChoice('{"filters":{"bots":true,"later":true},"order":"newest","extra":"kept out"}')).toEqual({
      filters: { bots: true, resolved: false, events: false, later: true },
      order: 'newest',
    })
  })

  it('reads a choice stored before Hide commits and events existed, with commits and events shown', () => {
    expect(readStoredConversationChoice('{"filters":{"bots":true,"resolved":false},"order":"oldest"}')).toEqual({
      filters: { bots: true, resolved: false, events: false },
      order: 'oldest',
    })
  })

  it('uses the defaults when the stored value cannot be read', () => {
    expect(readStoredConversationChoice('not json')).toEqual(defaultConversationChoice)
    expect(readStoredConversationChoice('{"filters":{"bots":"yes"},"order":"newest"}')).toEqual(defaultConversationChoice)
    expect(readStoredConversationChoice('{"filters":{"bots":true},"order":"sideways"}')).toEqual(defaultConversationChoice)
    expect(readStoredConversationChoice('{"filters":[]}')).toEqual(defaultConversationChoice)
  })

  it('keeps the choice for every pull request and reads it back', () => {
    const held = useBrowserPage()
    const choice = { filters: { bots: true, resolved: true, events: false }, order: 'newest' as const }
    Effect.runSync(changeConversationChoice({ _tag: 'Filter', filter: 'bots', checked: true }))
    Effect.runSync(changeConversationChoice({ _tag: 'Filter', filter: 'resolved', checked: true }))
    Effect.runSync(changeConversationChoice({ _tag: 'Order', order: 'newest' }))
    expect(JSON.parse(held.get(CONVERSATION_CHOICE_STORAGE_KEY) ?? '')).toEqual(choice)
    expect(Effect.runSync(readConversationChoice)).toEqual(choice)
  })

  it('changes only one setting, keeps the other panel’s setting and every unknown key', () => {
    const held = useBrowserPage()
    held.set(CONVERSATION_CHOICE_STORAGE_KEY, JSON.stringify({ filters: { bots: false, resolved: false, later: true }, order: 'oldest', extra: 'kept' }))
    Effect.runSync(changeConversationChoice({ _tag: 'Filter', filter: 'bots', checked: true }))
    expect(JSON.parse(held.get(CONVERSATION_CHOICE_STORAGE_KEY) ?? '')).toEqual({
      filters: { bots: true, resolved: false, later: true },
      order: 'oldest',
      extra: 'kept',
    })
    Effect.runSync(changeConversationChoice({ _tag: 'Order', order: 'newest' }))
    expect(JSON.parse(held.get(CONVERSATION_CHOICE_STORAGE_KEY) ?? '')).toEqual({
      filters: { bots: true, resolved: false, later: true },
      order: 'newest',
      extra: 'kept',
    })
    expect(updatedStoredConversationChoice('not json', { _tag: 'Order', order: 'newest' })).toBe(
      JSON.stringify({ filters: { bots: false, resolved: false, events: false }, order: 'newest' }),
    )
  })

  it('writes two panels’ different settings to the stored value one after the other', () => {
    const held = useBrowserPage()
    Effect.runSync(changeConversationChoice({ _tag: 'Filter', filter: 'bots', checked: true }))
    Effect.runSync(changeConversationChoice({ _tag: 'Order', order: 'newest' }))
    expect(JSON.parse(held.get(CONVERSATION_CHOICE_STORAGE_KEY) ?? '')).toMatchObject({
      filters: { bots: true, resolved: false, events: false },
      order: 'newest',
    })
    expect(Effect.runSync(readConversationChoice)).toEqual({
      filters: { bots: true, resolved: false, events: false },
      order: 'newest',
    })
  })

  it('falls back to the defaults when the browser refuses its storage', () => {
    useBrowserPage(() => true)
    expect(Effect.runSync(readConversationChoice)).toEqual(defaultConversationChoice)
    expect(() => Effect.runSync(changeConversationChoice({ _tag: 'Order', order: 'newest' }))).not.toThrow()
    vi.stubGlobal('localStorage', undefined)
    expect(Effect.runSync(readConversationChoice)).toEqual(defaultConversationChoice)
  })
})
