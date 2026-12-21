import { assert, describe, it } from '@effect/vitest'
import { ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import { StatusItems } from '@notrecode/runtime-contracts/status-items'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import type { Goal } from '../src/contracts.ts'
import { goalCommands, goalStatusItem } from '../src/ui-metadata.ts'

/**
 * The open thread's goal on every terminal comes from the goals plugin's own declarations, not from the TUI: a status
 * item every client draws with `StatusItems.text`, and `/goal-pause`, `/goal-resume`, `/goal-complete` as composer
 * commands the TUI and the REPL read with `ComposerCommands.read`, each running the goal operation for the open thread.
 */

const goal = (phase: Goal['phase']): Goal => ({
  id: 'g1',
  threadId: 't1',
  objective: 'Ship the release notes.',
  phase,
  revision: 3,
  rounds: 3,
  maxRounds: 12,
  idleRounds: 0,
  blockReports: 0,
  reason: null,
  evidence: null,
  triggerId: 'goal-g1',
  budgetId: null,
  owner: 'local',
  createdBy: 'local',
  createdAt: 0,
  updatedAt: 0,
})

const answer = (value: Goal | null): Schema.Json => ({ goal: value, events: [] })

describe('the goal chip and the /goal-* commands', () => {
  it('are valid UI contributions', () => {
    for (const entry of [goalStatusItem, ...goalCommands]) assert.isTrue(Schema.is(UiContribution)(entry), `${entry._tag} ${entry.id}`)
  })

  it('the chip draws the rounds and the phase of the thread goal, and nothing while the thread has none', () => {
    assert.strictEqual(StatusItems.text({ item: goalStatusItem, answer: answer(goal('paused')) }), 'goal 3/12 paused')
    assert.strictEqual(StatusItems.text({ item: goalStatusItem, answer: answer(goal('active')) }), 'goal 3/12 active')
    assert.isNull(StatusItems.text({ item: goalStatusItem, answer: answer(null) }), 'no goal, no chip')
    assert.deepStrictEqual(goalStatusItem.query, { operation: 'goals.get', input: { threadId: '{threadId}' } })
  })

  it('a terminal reads one slash command per goal operation, on the open thread only', () => {
    const read = ComposerCommands.read(goalCommands)
    assert.deepStrictEqual(
      read.map(command => [command.slash, command.operation, command.needsThread]),
      [
        ['goal-pause', 'goals.pause', true],
        ['goal-resume', 'goals.resume', true],
        ['goal-complete', 'goals.complete', true],
      ],
    )
    for (const command of read) {
      assert.isNull(ComposerCommands.input(command, null), `/${command.slash} waits for an open thread`)
      assert.deepStrictEqual(ComposerCommands.input(command, 't1'), { threadId: 't1' }, `/${command.slash} acts on the open thread`)
    }
  })

  it('never writes the evidence for the person: /goal-complete declares none, so its form asks for it', () => {
    const complete = ComposerCommands.read(goalCommands).find(command => command.slash === 'goal-complete')
    assert.notProperty(complete?.input ?? {}, 'evidence')
  })
})
