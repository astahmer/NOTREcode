import { assert, describe, it } from '@effect/vitest'
import { LandingModel, type LandingFacts } from '../src/landing-model.ts'

/**
 * What landing one thread workspace needs, as `workspaces.landing` answers it (owner round 50, after DSH's Workspaces
 * page): one state per row, in a fixed precedence, with the one reason a person reads.
 */

const day = 86_400_000
const now = 100 * day

const facts = (overrides: Partial<LandingFacts> = {}): LandingFacts => ({
  pending: 2,
  conflicted: 0,
  undescribed: 0,
  behind: 0,
  changedAt: now - day,
  missing: false,
  working: false,
  waiting: null,
  removing: null,
  ...overrides,
})

const classify = (overrides: Partial<LandingFacts> = {}) => LandingModel.classify({ facts: facts(overrides), now, staleAfterDays: 7, base: 'main' })

describe('LandingModel.classify', () => {
  it('described, conflict-free, idle work is ready, even when main moved on', () => {
    assert.deepStrictEqual(classify(), { state: 'ready', reason: '' })
    assert.deepStrictEqual(classify({ behind: 12 }), { state: 'ready', reason: '' })
  })

  it('a workspace with nothing above its base has nothing to land', () => {
    assert.deepStrictEqual(classify({ pending: 0, behind: 3 }), { state: 'clean', reason: '' })
  })

  it('revisions nobody could read are unknown, never "nothing to land", and only the person’s answer comes first', () => {
    const unread = classify({ pending: null, behind: null })
    assert.strictEqual(unread.state, 'blocked')
    assert.include(unread.reason, 'could not be read, so what it holds is unknown')
    assert.strictEqual(classify({ pending: null, waiting: 'question' }).reason, 'Waiting for your answer')
  })

  it('a question or an approval waiting on the person outranks every blocker', () => {
    assert.deepStrictEqual(classify({ waiting: 'question', conflicted: 1, working: true }), { state: 'needs-you', reason: 'Waiting for your answer' })
    assert.deepStrictEqual(classify({ waiting: 'approval' }), { state: 'needs-you', reason: 'Waiting for your approval' })
  })

  it('a conflict, a working agent or a missing folder blocks, each named', () => {
    assert.deepStrictEqual(classify({ conflicted: 2 }), { state: 'blocked', reason: '2 conflicted revisions against main' })
    assert.deepStrictEqual(classify({ working: true }), { state: 'blocked', reason: 'The agent is still working' })
    assert.deepStrictEqual(classify({ missing: true, pending: null }), { state: 'blocked', reason: 'The workspace folder is gone' })
  })

  it('a revision with no description needs the person to describe it', () => {
    assert.deepStrictEqual(classify({ undescribed: 1 }), { state: 'needs-you', reason: '1 revision needs a description' })
  })

  it('work main moved past and nobody touched for the stale window is stale; 0 days turns the rule off', () => {
    assert.deepStrictEqual(classify({ behind: 40, changedAt: now - 9 * day }), { state: 'stale', reason: 'No change in 9 days; main moved 40 ahead' })
    // Not behind: old but still on top of main is ready.
    assert.strictEqual(classify({ behind: 0, changedAt: now - 30 * day }).state, 'ready')
    assert.strictEqual(LandingModel.classify({ facts: facts({ behind: 40, changedAt: now - 30 * day }), now, staleAfterDays: 0, base: 'main' }).state, 'ready')
  })

  it('an unknown behind count never makes work stale', () => {
    assert.strictEqual(classify({ behind: null, changedAt: now - 30 * day }).state, 'ready')
  })
})

describe('LandingModel.counts and order', () => {
  it('counts each state once, and orders the rows needs-you, ready, blocked, stale, clean, newest first', () => {
    const rows = [
      { state: 'clean', changedAt: 5 },
      { state: 'ready', changedAt: 1 },
      { state: 'stale', changedAt: 9 },
      { state: 'ready', changedAt: 3 },
      { state: 'needs-you', changedAt: null },
      { state: 'blocked', changedAt: 2 },
    ] as const
    assert.deepStrictEqual(LandingModel.counts(rows), { needsYou: 1, ready: 2, blocked: 1, stale: 1, clean: 1 })
    assert.deepStrictEqual(
      LandingModel.order(rows).map(row => `${row.state}:${row.changedAt}`),
      ['needs-you:null', 'ready:3', 'ready:1', 'blocked:2', 'stale:9', 'clean:5'],
    )
  })

  it('puts the projects that need the person first, then those with work to land, then by name', () => {
    const project = (name: string, needsYou: number, ready: number) => ({ name, counts: { needsYou, ready, blocked: 0, stale: 0, clean: 0 } })
    assert.deepStrictEqual(
      LandingModel.orderProjects([project('zed', 0, 0), project('app', 0, 2), project('api', 1, 0), project('web', 0, 2)]).map(each => each.name),
      ['api', 'app', 'web', 'zed'],
    )
  })
})
