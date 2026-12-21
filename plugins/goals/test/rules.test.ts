import { ConditionProbes } from '@notrecode/plans/condition-probes'
import { assert, describe, it } from '@effect/vitest'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import type { Message } from '@notrecode/threads/contracts'
import { Schema } from 'effect'
import { type Goal, goalExposures, GoalRules, operations } from '../src/index.ts'

const { accountRound, reportBlock, roundOutput, roundPrompt } = GoalRules

const message = (parts: Message['parts']): Message => ({
  id: 'm',
  thread: 't',
  seq: 1,
  parts,
  author: { id: 'agent:default', kind: 'agent', installation: null },
  onBehalfOf: null,
  correlationId: 'run/step:1:model',
  at: 0,
})

const goal: Goal = {
  id: '6f1c2d3e-0000-4000-8000-000000000001',
  threadId: 't1',
  objective: 'Ship the release notes.',
  phase: 'paused',
  revision: 7,
  rounds: 4,
  maxRounds: 20,
  idleRounds: 3,
  blockReports: 0,
  reason: { code: 'stalled', message: '3 rounds in a row produced no new messages, evidence or diff' },
  evidence: null,
  triggerId: 'goal-6f1c2d3e-0000-4000-8000-000000000001',
  budgetId: null,
  owner: 'alice',
  createdBy: 'alice',
  createdAt: 0,
  updatedAt: 0,
}

const renderOf = (operation: string, output: typeof Schema.Json.Type) => {
  const entry = goalExposures.find(each => each._tag === 'Tool' && each.operation === operation)
  if (entry === undefined || entry._tag !== 'Tool' || entry.render === undefined) throw new Error(`${operation} has no render`)
  return renderOutput({ spec: entry.render, output })?.lines.map(line => line.text) ?? []
}

describe('goal rules', () => {
  it('counts idle rounds: nothing, or exactly the previous output, until the threshold', () => {
    const said = roundOutput([message([{ _tag: 'Text', text: 'still thinking' }])])
    const empty = roundOutput([message([{ _tag: 'Text', text: '  ' }])])
    assert.strictEqual(empty.signals, 0)
    assert.deepStrictEqual(accountRound({ previousFingerprint: null, idleRounds: 0, output: said, threshold: 3 }), {
      idle: false,
      idleRounds: 0,
      stalled: false,
    })
    assert.deepStrictEqual(accountRound({ previousFingerprint: said.fingerprint, idleRounds: 1, output: said, threshold: 3 }), {
      idle: true,
      idleRounds: 2,
      stalled: false,
    })
    assert.deepStrictEqual(accountRound({ previousFingerprint: 'x', idleRounds: 2, output: empty, threshold: 3 }), { idle: true, idleRounds: 3, stalled: true })
    const tool = roundOutput([message([{ _tag: 'ToolCall', callId: 'c', tool: 'fs_read', input: { path: 'a' } }])])
    assert.deepStrictEqual(
      accountRound({ previousFingerprint: said.fingerprint, idleRounds: 2, output: tool, threshold: 3 }).idleRounds,
      0,
      'a tool-only round is progress',
    )
  })

  it('counts block reports once per round and only in consecutive rounds', () => {
    assert.deepStrictEqual(reportBlock({ round: 1, lastReportRound: null, reports: 0, needed: 3 }), { reports: 1, blocked: false })
    assert.deepStrictEqual(reportBlock({ round: 1, lastReportRound: 1, reports: 1, needed: 3 }), { reports: 1, blocked: false })
    assert.deepStrictEqual(reportBlock({ round: 3, lastReportRound: 2, reports: 2, needed: 3 }), { reports: 3, blocked: true })
    assert.deepStrictEqual(reportBlock({ round: 5, lastReportRound: 3, reports: 2, needed: 3 }), { reports: 1, blocked: false }, 'a gap starts over')
  })

  it('lets an agent complete only an active or round-limited goal, and names a failed round in the stall reason', () => {
    assert.deepStrictEqual(
      [
        GoalRules.agentMayComplete({ phase: 'active', reason: null }),
        GoalRules.agentMayComplete({ phase: 'blocked', reason: { code: 'round-limit' } }),
        GoalRules.agentMayComplete({ phase: 'blocked', reason: { code: 'user' } }),
        GoalRules.agentMayComplete({ phase: 'blocked', reason: { code: 'reported' } }),
        GoalRules.agentMayComplete({ phase: 'paused', reason: { code: 'stalled' } }),
      ],
      [true, true, false, false, false],
    )
    assert.strictEqual(GoalRules.stallMessage({ idleRounds: 3, failure: null }), '3 rounds in a row produced no new messages, evidence or diff')
    assert.include(GoalRules.stallMessage({ idleRounds: 3, failure: 'EMPTY_RESPONSE' }), 'the last one failed: EMPTY_RESPONSE')
  })

  it('spends a round only on a turn that started with the prompt: a turn already running is joined', () => {
    const postedAt = 1_000
    assert.isFalse(GoalRules.roundUsed({ runCreatedAt: postedAt - 1, postedAt }), 'a turn that was already running uses no round')
    assert.isTrue(GoalRules.roundUsed({ runCreatedAt: postedAt, postedAt }), 'a turn created as the prompt was posted is this round’s')
    assert.isTrue(GoalRules.roundUsed({ runCreatedAt: postedAt + 1, postedAt }), 'a turn created after the prompt is this round’s')
  })

  it('tells the agent the round, the objective and the tools', () => {
    const prompt = roundPrompt({ objective: 'Ship it.', round: 2, maxRounds: 5, blockedAfterRounds: 3 })
    assert.match(prompt, /^<goal_round>\nGoal: Ship it\.\nRound: 2\/5\n/)
    assert.include(prompt, 'goals_complete')
    assert.include(prompt, 'for 3 consecutive rounds')
  })

  it('renders goals for the CLI, the TUI and the palette', () => {
    assert.deepStrictEqual(renderOf('goals.get', { goal: null, events: [] }), [
      'no goal on this thread; `notre goals create <thread> --objective "…"` starts one.',
    ])
    assert.deepStrictEqual(renderOf('goals.get', { goal, events: [{ seq: 1, at: 0, kind: 'created', by: 'alice', detail: 'Ship the release notes.' }] }), [
      `goal ${goal.id} · paused · round 4/20 · idle 3`,
      `thread t1 · trigger ${goal.triggerId}`,
      'Ship the release notes.',
      'stalled: 3 rounds in a row produced no new messages, evidence or diff',
      '',
      '1970-01-01T00:00:00.000Z\tcreated\talice\tShip the release notes.',
    ])
    assert.deepStrictEqual(renderOf('goals.list', [goal]), [
      '6f1c2d3e\tpaused\t4/20\tShip the release notes.\t(stalled: 3 rounds in a row produced no new messages, evidence or diff)',
    ])
  })

  it('offers every operation input as a JSON-Schema tool input', () => {
    for (const operation of operations) {
      const document = Schema.toJsonSchemaDocument(operation.input)
      assert.isDefined(document.schema)
    }
  })
})

describe('done-when rules', () => {
  const { combineProbe, judgeKey, nextAction } = GoalRules
  const { checksToRetry } = ConditionProbes
  const met = { status: 'met' as const, residual: 'receipt r1 passed' }
  const unmet = { status: 'unmet' as const, residual: 'check test failed' }
  const unknown = { status: 'unknown' as const, residual: 'no checks loaded' }

  it('a confirmed failure wins over an unknown, an unknown over a pass, and nothing proves nothing', () => {
    assert.deepStrictEqual(combineProbe([met, unknown, unmet]), { status: 'unmet', residual: 'no checks loaded\ncheck test failed' })
    assert.deepStrictEqual(combineProbe([met, unknown]), { status: 'unknown', residual: 'no checks loaded' })
    assert.deepStrictEqual(combineProbe([met, met]), { status: 'met', residual: 'receipt r1 passed\nreceipt r1 passed' })
    assert.strictEqual(combineProbe([]).status, 'unknown')
  })

  it('reruns only transient required checks, and failures only when opted in', () => {
    const result = (checkId: string, status: string, required = true) => ({ checkId, status, required })
    assert.deepStrictEqual(checksToRetry({ results: [result('a', 'passed'), result('b', 'timed-out'), result('c', 'error')], retryFailed: false }), ['b', 'c'])
    assert.deepStrictEqual(
      checksToRetry({ results: [result('b', 'timed-out'), result('c', 'failed')], retryFailed: false }),
      [],
      'a real red is not hidden by a retry',
    )
    assert.deepStrictEqual(checksToRetry({ results: [result('b', 'timed-out'), result('c', 'failed')], retryFailed: true }), ['b', 'c'])
    assert.deepStrictEqual(checksToRetry({ results: [result('d', 'failed', false)], retryFailed: false }), [], 'an optional check is never retried')
  })

  it('the judge memo key moves with the criteria, the evidence and the model, and only with them', () => {
    const base = { criteria: 'The review is approved.', evidence: 'Objective: ship', model: undefined }
    assert.strictEqual(judgeKey(base), judgeKey({ ...base }))
    assert.notStrictEqual(judgeKey(base), judgeKey({ ...base, evidence: 'Objective: ship it' }))
    assert.notStrictEqual(judgeKey(base), judgeKey({ ...base, criteria: 'The review is rejected.' }))
    assert.notStrictEqual(judgeKey(base), judgeKey({ ...base, model: 'scripted/default' }))
  })

  it('met completes even on the last round, the cap stops, anything else turns', () => {
    assert.strictEqual(nextAction({ verdict: 'met', rounds: 5, maxRounds: 5 }), 'complete')
    assert.strictEqual(nextAction({ verdict: 'unknown', rounds: 5, maxRounds: 5 }), 'round-limit')
    assert.strictEqual(nextAction({ verdict: 'unmet', rounds: 4, maxRounds: 5 }), 'turn')
    assert.strictEqual(nextAction({ verdict: null, rounds: 0, maxRounds: 5 }), 'turn')
  })

  it('a refused claim makes the round idle, so claims alone stall the goal', () => {
    const said = { fingerprint: 'f1', signals: 2 }
    assert.deepStrictEqual(accountRound({ previousFingerprint: null, idleRounds: 2, output: said, threshold: 3, claimRefused: true }), {
      idle: true,
      idleRounds: 3,
      stalled: true,
    })
  })

  it('reads the numbered done-when items of an objective, from (1) and only after "done when"', () => {
    assert.deepStrictEqual(GoalRules.doneWhenItems('Ship the release notes.'), [], 'no list at all')
    assert.deepStrictEqual(
      GoalRules.doneWhenItems('Land the sync engine. Done when ALL hold: (1) the queue drains, (2) the panel shows it, (3) the log is clean.'),
      [1, 2, 3],
    )
    assert.deepStrictEqual(
      GoalRules.doneWhenItems('Done when: (1) it builds, (3) it runs.'),
      [1],
      'a gap stops the list: (3) alone does not make it three items',
    )
    assert.deepStrictEqual(
      GoalRules.doneWhenItems('(1) something I already did. Done when ALL hold: (1) it builds, (2) it runs.'),
      [1, 2],
      'a marker before "done when" is not part of the list',
    )
    assert.deepStrictEqual(GoalRules.doneWhenItems('DONE WHEN: (1) a, (2) b'), [1, 2], 'case-insensitive')
    assert.deepStrictEqual(
      GoalRules.doneWhenItems('Done when (2) the second step, (1) the first step'),
      [1],
      'the list runs (1), (2), … in order, so (2) before (1) leaves it out',
    )
  })

  it('names the done-when items an evidence does not cite', () => {
    const items = [1, 2, 3]
    assert.deepStrictEqual(GoalRules.missingItems({ items, evidence: '(1) the queue drained, see the drain log' }), [2, 3])
    assert.deepStrictEqual(GoalRules.missingItems({ items, evidence: '(1) drained; (3) the log is clean' }), [2])
    assert.deepStrictEqual(GoalRules.missingItems({ items, evidence: '(1) a, (2) b, (3) c' }), [])
    assert.deepStrictEqual(GoalRules.missingItems({ items: [], evidence: 'nothing cited' }), [], 'no list, nothing to cite')
  })

  it('the round prompt carries what is still failing', () => {
    const prompt = roundPrompt({
      objective: 'Ship it.',
      round: 1,
      maxRounds: 5,
      blockedAfterRounds: 3,
      residual: { status: 'unmet', residual: 'check test failed' },
    })
    assert.include(prompt, 'Still failing: check test failed')
  })
})

describe('brief rules', () => {
  const minutes = (count: number) => count * 60_000
  const now = 100 * 60 * 60_000

  it('a goal is stalled at exactly its threshold, and not a minute before', () => {
    assert.isTrue(GoalRules.stale({ lastRoundAt: now - minutes(120), now, afterMinutes: 120 }))
    assert.isFalse(GoalRules.stale({ lastRoundAt: now - minutes(119), now, afterMinutes: 120 }))
    assert.isFalse(GoalRules.stale({ lastRoundAt: now, now, afterMinutes: 120 }))
    assert.isFalse(GoalRules.stale({ lastRoundAt: null, now, afterMinutes: 120 }), 'a goal with no recorded round is not called stale')
  })

  it('renders the thread’s own goal, then its children’s, with what still fails and which stalled', () => {
    const text = GoalRules.brief({
      now,
      afterMinutes: 120,
      goals: [
        {
          threadId: 'mine',
          objective: 'Ship the release notes.',
          rounds: 3,
          maxRounds: 30,
          phase: 'active',
          lastRoundAt: now - minutes(120),
          residual: 'check test failed',
          own: true,
        },
        {
          threadId: 'child-1',
          objective: 'Land the migration.',
          rounds: 1,
          maxRounds: 60,
          phase: 'paused',
          lastRoundAt: now - minutes(16 * 60),
          residual: null,
          own: false,
        },
      ],
    })
    assert.strictEqual(
      text,
      [
        '<goals>',
        'Your goal, round 3/30, last round 2h ago, stalled: Ship the release notes.',
        'Done-when still failing: check test failed',
        'Goals of threads you delegated to:',
        '- thread:child-1 round 1/60, paused, last round 16h ago, stalled: Land the migration.',
        'A stalled goal needs a step this turn, or goals_pause with the reason.',
        '</goals>',
      ].join('\n'),
    )
  })

  it('counts the own goal’s done-when items, the ones goals_complete must cite', () => {
    const goal = {
      threadId: 'mine',
      objective: 'Fix the parser. Done when (1) the test is red then green, (2) the fix landed.',
      rounds: 1,
      maxRounds: 30,
      phase: 'active',
      lastRoundAt: now,
      residual: null,
      own: true,
    }
    assert.include(GoalRules.brief({ now, afterMinutes: 120, goals: [goal] }) ?? '', 'Done-when items: 2; cite each as (k) in goals_complete.')
    assert.notInclude(
      GoalRules.brief({ now, afterMinutes: 120, goals: [{ ...goal, own: false }] }) ?? '',
      'Done-when items',
      'a child’s goal is closed by its own thread',
    )
    assert.notInclude(GoalRules.brief({ now, afterMinutes: 120, goals: [{ ...goal, objective: 'Fix the parser.' }] }) ?? '', 'Done-when items')
  })

  it('prints nothing when no thread it saw has an open goal, and never more than six', () => {
    assert.isNull(GoalRules.brief({ now, afterMinutes: 120, goals: [] }))
    const many = Array.from({ length: 8 }, (_, index) => ({
      threadId: `child-${index}`,
      objective: `Task ${index}.`,
      rounds: 0,
      maxRounds: 30,
      phase: 'active',
      lastRoundAt: now,
      residual: null,
      own: index === 0,
    }))
    assert.strictEqual(
      GoalRules.brief({ now, afterMinutes: 120, goals: many })
        ?.split('\n')
        .filter(line => line.includes('round 0/30')).length,
      6,
    )
  })
})
