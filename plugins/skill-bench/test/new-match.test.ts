import { describe, expect, it } from 'vitest'
import { NewMatch } from '../src/ui/new-match.ts'

/** The New match form turns into a plan only when every choice it needs is made; it never guesses a paid route. */

const filled = {
  ...NewMatch.closed,
  open: true,
  a: 'release-notes',
  agents: [{ via: 'subscription' as const, account: 'claude-main', model: '' }],
  judges: [{ via: 'subscription' as const, account: 'claude-main', model: 'claude-sonnet-5-5' }],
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
      agents: [{ via: 'api', account: '', model: 'openrouter/flash' }],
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
    expect(NewMatch.plan({ ...filled, agents: [{ via: 'subscription', account: '', model: '' }] })).toMatch(/subscription account the agent/)
    expect(NewMatch.plan({ ...filled, agents: [{ via: 'api', account: '', model: '' }] })).toMatch(/API model the agent/)
    expect(NewMatch.plan({ ...filled, judges: [{ via: 'subscription', account: 'claude-main', model: '' }] })).toMatch(/judge’s subscription/)
    expect(NewMatch.plan({ ...filled, judges: [{ via: 'api', account: '', model: '' }] })).toMatch(/judge’s API model/)
    expect(NewMatch.plan({ ...filled, agents: [{ via: 'api', account: '', model: 'm' }], capDollars: 'lots' })).toMatch(/cap in dollars/)
    expect(NewMatch.plan({ ...filled, agents: [...filled.agents, { via: 'api', account: '', model: '' }] })).toMatch(/API model the agent 2/)
    expect(NewMatch.plan({ ...filled, agents: [...filled.agents, ...filled.agents] })).toMatch(/Two agents are the same/)
    expect(NewMatch.plan({ ...filled, judges: [...filled.judges, ...filled.judges] })).toMatch(/Two judges are the same/)
  })

  it('plays several agents and a council as lists: inline when any agent is on a subscription, capped when any is on the API', () => {
    const plan = NewMatch.plan({
      ...filled,
      agents: [...filled.agents, { via: 'api', account: '', model: 'openrouter/flash' }],
      judges: [...filled.judges, { via: 'subscription', account: 'codex-main', model: 'gpt-6' }],
      capDollars: '0.25',
    })
    expect(plan).toEqual({
      a: { skill: 'release-notes' },
      b: 'none',
      repeats: 3,
      mode: 'inline',
      budgetMicros: 250_000,
      agents: [{ account: 'claude-main' }, { model: 'openrouter/flash' }],
      judges: [
        { model: 'claude-sonnet-5-5', account: 'claude-main', budgetMicros: 1_000_000 },
        { model: 'gpt-6', account: 'codex-main', budgetMicros: 1_000_000 },
      ],
    })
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
    expect(form.agents).toEqual([{ via: 'subscription', account: 'go-plan', model: '' }])
    expect(form.judges).toEqual([{ via: 'api', account: '', model: 'openrouter/flash' }])
  })

  it('starts from the lineup this browser kept while every route of it is still there, and a new row takes another account', () => {
    const routes = {
      accounts: [
        { id: 'claude-main', kind: 'claude' as const, agent: 'claude-code', judges: true, models: ['claude-sonnet-5-5'] },
        { id: 'codex-main', kind: 'codex' as const, agent: 'codex', judges: true, models: ['gpt-6'] },
      ],
      models: [],
    }
    const kept = {
      agents: [{ via: 'subscription' as const, account: 'codex-main', model: '' }],
      judged: true,
      judges: [{ via: 'subscription' as const, account: 'claude-main', model: 'claude-sonnet-5-5' }],
    }
    expect(NewMatch.withRoutes(NewMatch.closed, routes, kept)).toMatchObject(kept)
    // An account gone from evals.accounts drops the whole kept lineup, never half of it.
    const gone = { ...kept, judges: [{ via: 'subscription' as const, account: 'old', model: 'm' }] }
    expect(NewMatch.withRoutes(NewMatch.closed, routes, gone).agents).toEqual([{ via: 'subscription', account: 'claude-main', model: '' }])
    // A rematch's routes stay as they are.
    expect(NewMatch.withRoutes(filled, routes, kept).agents).toEqual(filled.agents)
    expect(NewMatch.firstRoute(routes, true, kept.judges)).toEqual({ via: 'subscription', account: 'codex-main', model: 'gpt-6' })
  })
})
