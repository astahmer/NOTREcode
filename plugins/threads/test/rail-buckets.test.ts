import { assert, describe, it } from '@effect/vitest'
import type { TurnSummary } from '../src/contracts.ts'
import { RailTurns } from '../src/ui/rail-buckets.ts'

/**
 * The rail's marks are time groups: the finest slot that still fits `RailTurns.marks` marks, so a thread of hundreds of turns
 * draws a column a person can aim at, and a short one draws a mark per turn. Every turn falls in exactly one group.
 */

const minute = 60_000

/** `count` turns `gap` apart, oldest at `start`. */
const turnsOf = (count: number, gap: number, start = Date.UTC(2026, 11, 21, 18)): ReadonlyArray<TurnSummary> =>
  Array.from({ length: count }, (_, index) => ({
    seq: index * 2 + 1,
    at: start + index * gap,
    label: `Question ${String(index + 1)}`,
    preview: `Answer ${String(index + 1)}`,
    state: 'answered' as const,
    failed: false,
    question: false,
  }))

describe('the turn rail’s time groups', () => {
  it('draws one mark per turn while the thread is short', () => {
    const groups = RailTurns.groupsOf(turnsOf(6, 7 * minute))
    assert.strictEqual(groups.length, 6, 'six turns seven minutes apart sit in six five-minute slots')
    assert.deepStrictEqual(
      groups.map(group => group.first.label),
      ['Question 1', 'Question 2', 'Question 3', 'Question 4', 'Question 5', 'Question 6'],
    )
  })

  it('groups a thread of hundreds of turns into at most the marks the rail carries', () => {
    const turns = turnsOf(200, 12 * minute)
    const groups = RailTurns.groupsOf(turns)
    assert.isAtMost(groups.length, RailTurns.marks, `${String(groups.length)} marks for 200 turns`)
    assert.isAtLeast(groups.length, 2, 'a forty-hour thread keeps several marks')
    assert.strictEqual(
      groups.reduce((total, group) => total + group.turns, 0),
      turns.length,
      'every turn falls in exactly one group',
    )
    assert.isTrue(
      groups.every((group, index) => index === 0 || group.first.at > (groups[index - 1]?.first.at ?? 0)),
      'the marks run oldest first',
    )
    // A group's first turn is the oldest turn of its slot, and its `to` the newest: what a mark's card names.
    for (const group of groups) assert.isAtMost(group.first.at, group.to)
    assert.isAbove(new Set(groups.map(group => group.day)).size, 1, 'the thread spans more than one day')
  })

  it('stays within the marks on a thread of five thousand turns', () => {
    const groups = RailTurns.groupsOf(turnsOf(2500, minute))
    assert.isAtMost(groups.length, RailTurns.marks)
    assert.strictEqual(
      groups.reduce((total, group) => total + group.turns, 0),
      2500,
    )
  })

  it('names the reader’s own day, so a mark’s day matches the clock around it', () => {
    const midnight = new Date(2026, 11, 22, 0, 30)
    assert.strictEqual(RailTurns.dayKey(midnight.getTime()), '2026-12-22')
    assert.strictEqual(RailTurns.dayKey(new Date(2026, 11, 21, 23, 30).getTime()), '2026-12-21')
  })

  it('carries what a mark is darker and which scope keeps it', () => {
    const turns = turnsOf(2, 7 * minute)
    const edited = turns.map((turn, index) => (index === 0 ? { ...turn, state: 'edited' as const } : { ...turn, failed: true }))
    const groups = RailTurns.groupsOf(edited)
    assert.isTrue(groups[0]?.changed, 'a group holding an edit is darker')
    assert.isTrue(groups[1]?.failed, 'a group holding a failed turn says so')
  })
})
