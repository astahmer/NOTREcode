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

  it('plays accounts in parallel only when asked and when two of them play, and the browser keeps the choice', () => {
    const second = { via: 'subscription' as const, account: 'codex-main', model: '' }
    const two = { ...filled, agents: [...filled.agents, second], parallel: true }
    expect(NewMatch.plan(two)).toMatchObject({ parallel: true })
    expect(NewMatch.plan({ ...two, parallel: false })).not.toHaveProperty('parallel')
    const oneAccount = { ...two, agents: [...filled.agents, { ...second, account: 'claude-main', model: 'opus' }] }
    expect(NewMatch.plan(oneAccount)).not.toHaveProperty('parallel')
    expect(NewMatch.lineupOf(two).parallel).toBe(true)
  })

  it('plays a contest of further skills, and refuses an empty, a repeated or one skill too many', () => {
    const plan = NewMatch.plan({ ...filled, more: ['/skills/notes-v2', 'changelog'] })
    expect(plan).toMatchObject({ b: 'none', more: [{ dir: '/skills/notes-v2' }, { skill: 'changelog' }] })
    expect(NewMatch.plan({ ...filled, more: ['changelog', ' '] })).toMatch(/Name side D/)
    expect(NewMatch.plan({ ...filled, more: ['none'] })).toMatch(/Two sides are the same/)
    const agents = ['one', 'two', 'three'].map(account => ({ via: 'subscription' as const, account, model: '' }))
    expect(NewMatch.plan({ ...filled, more: ['changelog'], agents })).toMatch(/3 skills on 3 agents is 9 seats/)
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
    expect(form.agents).toEqual([{ via: 'subscription', account: 'go-plan', model: 'go/flash' }])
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
    // An account gone from the routes drops the whole kept lineup, never half of it.
    const gone = { ...kept, judges: [{ via: 'subscription' as const, account: 'old', model: 'm' }] }
    expect(NewMatch.withRoutes(NewMatch.closed, routes, gone).agents).toEqual([{ via: 'subscription', account: 'claude-main', model: 'claude-sonnet-5-5' }])
    // A rematch's routes stay as they are.
    expect(NewMatch.withRoutes(filled, routes, kept).agents).toEqual(filled.agents)
    expect(NewMatch.firstRoute(routes, true, kept.judges)).toEqual({ via: 'subscription', account: 'codex-main', model: 'gpt-6' })
  })
})

describe('NewMatch and the composer’s model picker', () => {
  const routes = {
    accounts: [
      { id: 'claude-main', kind: 'claude' as const, agent: 'claude-code', judges: true, models: ['opus'] },
      { id: 'go-plan', kind: 'opencode' as const, agent: 'opencode', judges: false, models: ['go/flash'] },
    ],
    models: [{ id: 'openrouter/flash', provider: 'openrouter', available: true, price: { inputPerMillion: 1, outputPerMillion: 1 } }],
  }
  const pick = (input: { agent?: string; model: string; account?: string }) => ({
    agent: input.agent ?? '',
    model: input.model,
    effort: '',
    account: input.account ?? '',
    accountName: input.account ?? '',
  })

  it('starts the picker on a subscription’s CLI model under its runtime, and on an API model as it is', () => {
    expect(NewMatch.pickerStart({ via: 'subscription', account: 'claude-main', model: 'opus' }, routes)).toEqual(
      pick({ agent: 'claude-code', model: 'claude-code/opus', account: 'claude-main' }),
    )
    expect(NewMatch.pickerStart({ via: 'subscription', account: 'claude-main', model: '' }, routes).model).toBe('')
    expect(NewMatch.pickerStart({ via: 'api', account: '', model: 'openrouter/flash' }, routes)).toEqual(pick({ model: 'openrouter/flash' }))
  })

  it('reads a pick on an account evals signs in as that subscription, and any other pick as an API model', () => {
    expect(NewMatch.fromPick(pick({ agent: 'claude-code', model: 'claude-code/opus', account: 'claude-main' }), routes, true)).toEqual({
      via: 'subscription',
      account: 'claude-main',
      model: 'opus',
    })
    // The runtime's own login (no account named) is that runtime's account in evals.
    expect(NewMatch.fromPick(pick({ agent: 'opencode', model: 'opencode/go/flash' }), routes, false)).toEqual({
      via: 'subscription',
      account: 'go-plan',
      model: 'go/flash',
    })
    expect(NewMatch.fromPick(pick({ model: 'openrouter/flash' }), routes, true)).toEqual({ via: 'api', account: '', model: 'openrouter/flash' })
  })

  it('refuses a judge that cannot judge and a CLI account evals cannot sign in, instead of paying for an API model', () => {
    expect(NewMatch.fromPick(pick({ agent: 'opencode', model: 'opencode/go/flash', account: 'go-plan' }), routes, true)).toMatch(
      /go-plan runs opencode, which cannot judge/,
    )
    expect(NewMatch.fromPick(pick({ agent: 'codex', model: 'codex/gpt-6', account: 'codex-remote' }), routes, false)).toMatch(
      /codex-remote is not a local account evals can sign in: pick one of claude-main, go-plan, or an API model/,
    )
  })
})
