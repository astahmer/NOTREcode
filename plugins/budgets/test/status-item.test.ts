/**
 * The open thread's fullest budget on a terminal status line is the budgets plugin's `StatusItem`, not TUI code: muted
 * while it is ok, a warning otherwise, nothing when no budget counts the thread.
 */
import { describe, expect, it } from '@effect/vitest'
import { StatusItems } from '@notrecode/runtime-contracts/status-items'
import { budgetStatusItem } from '../src/ui-metadata.ts'

const status = (percent: number, state: 'ok' | 'alert' | 'exhausted' | 'unknown') => ({ id: 'daily', percent, state })

describe('the budget status item', () => {
  it('reads the budgets the open thread counts against, and every budget with no thread open', () => {
    expect(budgetStatusItem.query).toEqual({ operation: 'budgets.status', input: { thread: '{threadId}' }, withoutThread: {}, watch: 'budgets.watch' })
  })

  it('names the fullest budget’s spend, muted while it is ok', () => {
    const answer = [status(12, 'ok'), status(3, 'ok')]
    expect(StatusItems.text({ item: budgetStatusItem, answer })).toBe('budget 12%')
    expect(StatusItems.tone({ item: budgetStatusItem, answer })).toBeNull()
  })

  it('warns once the fullest budget alerts, runs out or cannot be read', () => {
    for (const state of ['alert', 'exhausted', 'unknown'] as const)
      expect(StatusItems.tone({ item: budgetStatusItem, answer: [status(100, state)] })).toBe('warning')
  })

  it('draws nothing when no budget counts the thread', () => {
    expect(StatusItems.text({ item: budgetStatusItem, answer: [] })).toBeNull()
  })
})
