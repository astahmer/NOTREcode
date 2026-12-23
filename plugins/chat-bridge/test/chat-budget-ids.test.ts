import { Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import { Budget } from '@notrecode/budgets/contracts'
import { ChatBudget } from '../src/budget.ts'

/**
 * A chat binding's budget id has to name that binding and no other. Two bindings that share an id share one cap and one
 * subject, so `chat.bind` on the second overwrites the first and the first is admitted on spend it never made.
 * `BudgetId` (plugins/budgets/src/contracts.ts) allows lowercase letters, digits, `.`, `_`, `-` and at most 64 of them,
 * with room for the `.speaker` suffix; that room, not the binding's spelling, is what a binding id may spend.
 */

const thread = 'thread-31'
const owner = 'owner@laptop'
const canonical = 'discord-guild-7-general'
/** A 60-character binding: no canonical id this long fits in the 64 characters a budget id has. */
const long = `binding-${'a'.repeat(52)}`
const longSibling = `${'binding-'.padEnd(56, 'a')}bbbb`

const refusal = (decision: ReturnType<typeof ChatBudget.admission>) => {
  if (decision.admitted) throw new Error('expected a refusal, got an admitted turn')
  return decision
}

describe('naming one binding', () => {
  it('starts from the canonical binding’s slug, then hashes so its id cannot pass for another', () => {
    const id = ChatBudget.bindingId(canonical)
    expect(id.startsWith('chat.discord-guild-7-general-')).toBe(true)
    expect(ChatBudget.speakerBudgetId(canonical)).toBe(`${id}.speaker`)
    expect(ChatBudget.speakerBudgetId(canonical).length).toBeLessThanOrEqual(64)
  })

  it('gives a binding that is not canonical an id of its own, not the canonical binding’s', () => {
    // `Discord:Guild 7 / General` and `discord-guild-7-general` are two bindings; one of them cannot take the id both
    // would slug to, or the second `chat.bind` overwrites the first budget and the first reads the second's spend.
    expect(ChatBudget.bindingId('Discord:Guild 7 / General')).not.toBe(ChatBudget.bindingId(canonical))
    expect(ChatBudget.speakerBudgetId('Discord:Guild 7 / General')).not.toBe(ChatBudget.speakerBudgetId(canonical))
  })

  it('gives two bindings that differ only after the slug’s cut two different ids', () => {
    expect(long.length).toBe(60)
    expect(longSibling.length).toBe(60)
    expect(long.slice(0, 50)).toBe(longSibling.slice(0, 50))
    expect(long).not.toBe(longSibling)
    expect(ChatBudget.bindingId(long)).not.toBe(ChatBudget.bindingId(longSibling))
  })

  it('gives a binding spelled like another’s hashed id an id of its own', () => {
    // A binding may be written as the full budget id it read somewhere (a log line, `notre budgets status`). That spelling
    // is one binding's id, never every binding's: reading `chat.<slug>-<digest>` back as a binding cannot name the
    // binding whose digest it is, or the copy would spend the original's cap.
    const hashed = ChatBudget.bindingId('Discord:Guild 7 / General')
    const spelled = hashed.slice('chat.'.length)
    expect(ChatBudget.bindingId(spelled)).not.toBe(hashed)
    expect(ChatBudget.speakerBudgetId(spelled)).not.toBe(ChatBudget.speakerBudgetId('Discord:Guild 7 / General'))
  })

  it('is still a budget id budgets.set accepts, for every binding shape', () => {
    const bindings = [canonical, 'Discord:Guild 7 / General', long, longSibling, 'all punctuation: !!! ///']
    const documents = bindings.flatMap(binding => ChatBudget.documents({ binding, thread, owner }))
    const decoded = documents.map(document => Schema.decodeUnknownSync(Budget)(document))
    expect(decoded.map(budget => budget.id)).toEqual(documents.map(document => document.id))
    expect(new Set(decoded.map(budget => budget.id)).size).toBe(documents.length)
  })
})

describe('reading a binding’s own spend', () => {
  const binding = 'Discord:Guild 7 / General'
  const speaker = 'discord:42'
  const here = 'thread-A'
  const elsewhere = 'thread-B'

  const rows = (subject: string) => [
    { id: ChatBudget.bindingId(binding), subject, spent: 0, limit: 10 },
    { id: ChatBudget.speakerBudgetId(binding), subject: speaker, spent: 0, limit: 50_000 },
  ]

  it('refuses rather than reads a row that counts another thread', () => {
    // The row carries this binding's id but counts a different thread: judging this mention by it would admit it on
    // spend the thread never made.
    const decision = ChatBudget.admission({ statuses: rows(elsewhere), binding, speaker, thread: here })
    expect(refusal(decision).reason).toBe('not-served')
  })

  it('refuses rather than reads a row with no subject', () => {
    // A binding row with no subject counts every thread at once: the thread-scoped admission must not be judged on it.
    const statuses = [
      { id: ChatBudget.bindingId(binding), subject: null, spent: 0, limit: 10 },
      { id: ChatBudget.speakerBudgetId(binding), subject: speaker, spent: 0, limit: 50_000 },
    ]
    const decision = ChatBudget.admission({ statuses, binding, speaker, thread: here })
    expect(refusal(decision).reason).toBe('not-served')
  })

  it('admits on the row that counts this thread', () => {
    const decision = ChatBudget.admission({ statuses: rows(here), binding, speaker, thread: here })
    expect(decision.admitted).toBe(true)
  })
})
