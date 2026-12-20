import { describe, expect, it } from 'vitest'
import { NewMatch } from '../src/ui/new-match.ts'

/** The New match form turns into a plan only when every choice it needs is made; it never guesses a paid route. */

const filled = {
  ...NewMatch.closed,
  open: true,
  a: 'release-notes',
  agent: { via: 'subscription' as const, account: 'claude-main', model: '' },
  judge: { via: 'subscription' as const, account: 'claude-main', model: 'claude-sonnet-5-5' },
}

describe('NewMatch.plan', () => {
  it('runs a subscription agent inline on its account, leaving the model to its CLI when none is picked', () => {
    expect(NewMatch.plan(filled)).toEqual({
      a: { skill: 'release-notes' },
      b: 'none',
      repeats: 3,
      mode: 'inline',
      budgetMicros: 1_000_000,
      account: 'claude-main',
      judge: { model: 'claude-sonnet-5-5', account: 'claude-main', budgetMicros: 1_000_000 },
    })
  })

  it('runs an API agent installed under the typed cap, with no account', () => {
    const plan = NewMatch.plan({
      ...filled,
      b: '/skills/notes-v2',
      judged: false,
      agent: { via: 'api', account: '', model: 'openrouter/flash' },
      capDollars: '0.25',
    })
    expect(plan).toEqual({
      a: { skill: 'release-notes' },
      b: { dir: '/skills/notes-v2' },
      repeats: 3,
      mode: 'installed',
      budgetMicros: 250_000,
      model: 'openrouter/flash',
    })
  })

  it('says what is missing instead of a plan', () => {
    expect(NewMatch.plan({ ...filled, a: ' ' })).toMatch(/side A/)
    expect(NewMatch.plan({ ...filled, a: 'none' })).toMatch(/side A/)
    expect(NewMatch.plan({ ...filled, agent: { via: 'subscription', account: '', model: '' } })).toMatch(/subscription account the agent/)
    expect(NewMatch.plan({ ...filled, agent: { via: 'api', account: '', model: '' } })).toMatch(/API model the agent/)
    expect(NewMatch.plan({ ...filled, judge: { via: 'subscription', account: 'claude-main', model: '' } })).toMatch(/judge’s subscription/)
    expect(NewMatch.plan({ ...filled, judge: { via: 'api', account: '', model: '' } })).toMatch(/judge’s API model/)
    expect(NewMatch.plan({ ...filled, agent: { via: 'api', account: '', model: 'm' }, capDollars: 'lots' })).toMatch(/cap in dollars/)
  })

  it('prefers a subscription when routes arrive, and falls back to an available priced API model', () => {
    const routes = {
      accounts: [{ id: 'go-plan', kind: 'opencode' as const, agent: 'opencode', judges: false, models: ['go/flash'] }],
      models: [
        { id: 'unpriced', provider: 'x', available: true, price: null },
        { id: 'openrouter/flash', provider: 'openrouter', available: true, price: { inputPerMillion: 1, outputPerMillion: 1 } },
      ],
    }
    const form = NewMatch.withRoutes(NewMatch.closed, routes)
    expect(form.agent).toEqual({ via: 'subscription', account: 'go-plan', model: '' })
    expect(form.judge).toEqual({ via: 'api', account: '', model: 'openrouter/flash' })
  })
})
