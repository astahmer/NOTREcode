import { Schema } from 'effect'
import { describe, expect, it } from 'vitest'
// The real schema `budgets.set` validates with: the documents below are proven as budgets a binding may write, so a
// rename or a colon in an id fails here instead of at the first mention.
import { Budget } from '@notrecode/budgets/contracts'
import { ChatBudget } from '../src/budget.ts'

/**
 * The spend ceilings and the kill switch of one chat binding (CB3). `budgets` owns the windows and the counter: this
 * file only decides whether the next admitted message may start a turn, from what `budgets.status` reports, so a
 * status row here is test data shaped like that answer, not a stand-in for the engine whose own tests cover the windows.
 */

const binding = 'discord-guild-7-general'
const thread = 'thread-31'
const owner = 'owner@laptop'
const first = 'discord:42'
const second = 'discord:99'

const ids = { binding: ChatBudget.bindingId(binding), speaker: ChatBudget.speakerBudgetId(binding) }

interface Spent {
  readonly id: string
  /** `null` for a budget with no subject (each participant counts on its own). */
  readonly subject: string | null
  readonly spent: number
  readonly limit: number
}

const bindingRow = (spent: number, limit: number): Spent => ({ id: ids.binding, subject: thread, spent, limit })

const speakerRow = (who: string, spent: number, limit: number): Spent => ({ id: ids.speaker, subject: who, spent, limit })

/** The refusal the message's author gets; a test that meant to be admitted fails here, by name. */
const refusal = (decision: ReturnType<typeof ChatBudget.admission>) => {
  if (decision.admitted) throw new Error('expected a refusal, got an admitted turn')
  return decision
}

describe('the budgets chat.bind creates', () => {
  it('is a 200k/day cap on the binding thread and a 50k/day cap per speaker', () => {
    const documents = ChatBudget.documents({ binding, thread, owner })
    expect(documents).toEqual([
      {
        id: expect.stringMatching(/^chat\.discord-guild-7-general-[0-9a-f]{16}$/),
        scope: 'thread',
        subject: thread,
        metric: 'tokens',
        window: 'day',
        limit: 200_000,
        onExceed: 'deny',
        notify: owner,
      },
      {
        id: expect.stringMatching(/^chat\.discord-guild-7-general-[0-9a-f]{16}\.speaker$/),
        scope: 'participant',
        metric: 'tokens',
        window: 'day',
        limit: 50_000,
        onExceed: 'deny',
        notify: 'caller',
      },
    ])
  })

  it('takes the configured ceilings instead of the candidates', () => {
    const limits = { bindingPerDay: 10_000, speakerPerDay: 2_000 }
    expect(ChatBudget.documents({ binding, thread, owner, limits }).map(document => document.limit)).toEqual([10_000, 2_000])
  })

  it('names each budget after the binding, so a speaker cap cannot be shared across bindings', () => {
    expect(ids.binding.startsWith('chat.discord-guild-7-general-')).toBe(true)
    expect(ids.speaker).toBe(`${ids.binding}.speaker`)
    expect(ChatBudget.speakerBudgetId('another-binding')).not.toBe(ids.speaker)
  })

  it('is a budget budgets.set accepts, whatever characters the binding id has', () => {
    // The slug for reading, then the raw id's digest: `Discord:Guild 7 / General` cannot take the id
    // `discord-guild-7-general` already has (test/chat-budget-ids.test.ts has the collision and the length cut).
    const documents = ChatBudget.documents({ binding: 'Discord:Guild 7 / General', thread, owner })
    const decoded = documents.map(document => Schema.decodeUnknownSync(Budget)(document))
    expect(decoded.map(budget => budget.id)).toEqual([
      expect.stringMatching(/^chat\.discord-guild-7-general-[0-9a-f]{16}$/),
      expect.stringMatching(/^chat\.discord-guild-7-general-[0-9a-f]{16}\.speaker$/),
    ])
  })
})

describe('admitting a mention', () => {
  it('admits the first mention, then refuses the next one after a scripted turn spent 20 of a 10-token cap', () => {
    const limits = { bindingPerDay: 200_000, speakerPerDay: 10 }
    const before = [bindingRow(0, limits.bindingPerDay), speakerRow(first, 0, limits.speakerPerDay)]
    expect(ChatBudget.admission({ statuses: before, binding, thread, speaker: first }).admitted).toBe(true)

    // The scripted turn ran and `usage.record` counted its 20 tokens: the cap is 10, so nothing is left.
    const after = [bindingRow(20, limits.bindingPerDay), speakerRow(first, 20, limits.speakerPerDay)]
    const refused = refusal(ChatBudget.admission({ statuses: after, binding, thread, speaker: first }))
    expect(refused.reason).toBe('speaker')
    expect(refused.spent).toBe(20)
    expect(refused.limit).toBe(10)
    expect(refused.hint).toContain('10 tokens')
  })

  it("keeps the owner's own hint when the binding carries one", () => {
    const hint = 'My daily chat budget is gone, ping me: https://example.test/owner'
    const refused = refusal(
      ChatBudget.admission({
        statuses: [bindingRow(20, 200_000), speakerRow(first, 20, 10)],
        binding,
        thread,
        speaker: first,
        hint,
      }),
    )
    expect(refused.reason).toBe('speaker')
    expect(refused.hint).toBe(hint)
  })

  it('lets a second speaker in on the binding cap after the first hits their own', () => {
    const statuses = [bindingRow(500, 200_000), speakerRow(first, 50_000, 50_000), speakerRow(second, 0, 50_000)]
    expect(ChatBudget.admission({ statuses, binding, thread, speaker: first }).admitted).toBe(false)
    expect(ChatBudget.admission({ statuses, binding, thread, speaker: second }).admitted).toBe(true)
  })

  it('refuses once the binding itself is spent, whichever speaker asks', () => {
    const statuses = [bindingRow(200_000, 200_000), speakerRow(second, 0, 50_000)]
    const refused = refusal(ChatBudget.admission({ statuses, binding, thread, speaker: second }))
    expect(refused.reason).toBe('binding')
    expect(refused.hint).toContain('resets')
  })

  it('reserves the turn it is about to start, so two admissions cannot overspend together', () => {
    const statuses = [bindingRow(6, 10), speakerRow(second, 0, 50_000)]
    expect(ChatBudget.admission({ statuses, binding, thread, speaker: second }).admitted).toBe(true)
    expect(ChatBudget.admission({ statuses, binding, thread, speaker: second, reserve: 4 }).admitted).toBe(false)
  })

  it('refuses instead of admitting when the budget seam is not served', () => {
    const refused = refusal(ChatBudget.admission({ statuses: [], binding, thread, speaker: first }))
    expect(refused.reason).toBe('not-served')
    expect(refused.hint).toContain('budgets')
  })
})

describe('the kill switch', () => {
  it('refuses every mention while paused, then admits again after resume', () => {
    const statuses = [bindingRow(0, 200_000), speakerRow(first, 0, 50_000)]
    const paused = ChatBudget.pause([], binding)
    const refused = refusal(ChatBudget.admission({ statuses, binding, thread, speaker: first, paused }))
    expect(refused.reason).toBe('paused')
    expect(refused.hint).toContain('resume')

    expect(ChatBudget.admission({ statuses, binding, thread, speaker: first, paused: ChatBudget.resume(paused, binding) }).admitted).toBe(true)
  })

  it('pauses and resumes idempotently, and only the binding asked about', () => {
    const once = ChatBudget.pause([], binding)
    expect(ChatBudget.pause(once, binding)).toEqual(once)
    expect(ChatBudget.resume(once, 'another-binding')).toEqual(once)
    expect(ChatBudget.resume(once, binding)).toEqual([])
    expect(ChatBudget.isPaused(once, binding)).toBe(true)
    expect(ChatBudget.isPaused(once, 'another-binding')).toBe(false)
  })

  it('outranks a budget that still has room, so a paused binding spends nothing', () => {
    const statuses = [bindingRow(0, 200_000), speakerRow(first, 0, 50_000)]
    const decision = ChatBudget.admission({ statuses, binding, thread, speaker: first, paused: ChatBudget.pause([], binding) })
    expect(refusal(decision).reason).toBe('paused')
  })
})
