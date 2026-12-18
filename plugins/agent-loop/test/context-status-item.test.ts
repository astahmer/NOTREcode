/**
 * The open thread's context share on a terminal status line is agent-loop's `StatusItem`, not TUI code. Whole percents:
 * a decimal used to cost two columns, and at 80 columns the footer dropped the chip instead of the keys.
 */
import { describe, expect, it } from '@effect/vitest'
import { StatusItems } from '@notrecode/runtime-contracts/status-items'
import { contextStatusItem } from '../src/ui-metadata.ts'

const report = (percent: number, hitPercent: number | null) => ({
  window: { percent },
  cache: hitPercent === null ? null : { hitPercent },
})

const text = (percent: number, hitPercent: number | null) => StatusItems.text({ item: contextStatusItem, answer: report(percent, hitPercent) })

describe('the context status item', () => {
  it('reads the open thread', () => {
    expect(contextStatusItem.query.input).toEqual({ threadId: '{threadId}', summary: true })
  })

  it('is offered off, since the composer meter already shows both shares', () => {
    expect(contextStatusItem.hiddenByDefault).toBe(true)
  })

  it('drops the decimal that cost the chip its room at 80 columns', () => {
    expect(text(1.1, null)).toBe('ctx 1%')
  })

  it('rounds the cache share too, when the provider reported one', () => {
    expect(text(9.6, 42.4)).toBe('ctx 10% · cache 42%')
  })

  it('draws nothing when the window share rounds to nothing', () => {
    expect(text(0.1, null)).toBeNull()
    expect(text(0, null)).toBeNull()
    expect(text(0.1, 42.4)).toBeNull()
  })
})
