import { assert, describe, it } from '@effect/vitest'
import type { ScreenRow, ScreenSpec } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import decisionsScreen, { makeDecisionsScreen } from '@notrecode/decisions/tui/decisions'
import tracesScreen, { makeTracesScreen } from '../src/tui/traces.ts'

/**
 * A screen's view state is its own: the term a filter was narrowed by and the entry Enter was pressed on are read by the
 * rows and the result's `format`, and neither is in the operation's answer. Each screen instance keeps them, so two
 * views of the same screen open in one process never read each other's — the rule that makes two panels of one view
 * independent, applied to the TUI.
 *
 * The default export stays the one instance the palette opens: `contributedScreens` loads `module.default`.
 */

/** What `load.input` and `filter.input` are handed: the open thread and the typed query. */
const context = { thread: null, query: '' } as const

const filterOf = (screen: ScreenSpec) => {
  if (screen.filter === undefined) throw new Error('the screen declares no filter')
  return screen.filter
}

const actionOf = (screen: ScreenSpec, key: string) => {
  const action = screen.actions.find(entry => entry.key === key)
  if (action === undefined) throw new Error(`the screen declares no \`${key}\` action`)
  return action
}

const rowOf = (screen: ScreenSpec, output: Schema.Json, key: string): ScreenRow => {
  const row = screen.rows(output).find(entry => entry.key === key)
  if (row === undefined) throw new Error(`the screen draws no \`${key}\` row`)
  return row
}

/** `traces.list` with nothing to show: the answer both an unknown term and a store with no failure come back as. */
const noTraces = { traces: [] }

describe('the traces screen keeps its filter per view', () => {
  it('does not let a second view read the term the first one asked with', () => {
    const failed = makeTracesScreen()
    const typed = makeTracesScreen()
    // The view narrowed by `errors` asks the store for the failed traces, and says so when it finds none.
    assert.deepStrictEqual(filterOf(failed).input('errors', context), { limit: 50, errors: true })
    assert.strictEqual(filterOf(failed).rows(noTraces)[0]?.label, 'no failed trace in the store')
    // A second view is narrowed by a term the screen does not know: its own empty answer names the term that works.
    assert.deepStrictEqual(filterOf(typed).input('nope', context), { limit: 50, operation: '' })
    assert.strictEqual(filterOf(typed).rows(noTraces)[0]?.label, 'nothing matched:')
    // The first view still answers for the term it asked with, which is the state a module-wide `let` got wrong.
    assert.strictEqual(filterOf(failed).rows(noTraces)[0]?.label, 'no failed trace in the store')
  })

  it('is the instance the palette opens', () => {
    assert.strictEqual(tracesScreen.id, 'traces')
    assert.strictEqual(tracesScreen.load.operation, 'traces.list')
    assert.deepStrictEqual(filterOf(tracesScreen).input('errors', context), { limit: 50, errors: true })
  })
})

/** Two verdicts, newest first as `decisions.recent` answers them: a refusal that reordered the ring ahead of an allow. */
const recent = {
  entries: [
    { sequence: 10, operationId: 'threads.list', contribution: 'quiet-guard', verdict: { _tag: 'Allow' }, correlationId: 'c-allow' },
    { sequence: 20, operationId: 'threads.land', contribution: 'land-guard', verdict: { _tag: 'Deny', reason: 'a test holds it' }, correlationId: 'c-deny' },
  ],
}

/** The part of the result above the divider: the verdict Enter was pressed on, and nothing else. */
const aboveDivider = (text: string) => text.split('───── the rest of the ring, refusals first ─────')[0] ?? ''

describe('the decisions screen keeps the picked entry per view', () => {
  it('does not let a second view read the entry the first one opened', () => {
    const first = makeDecisionsScreen()
    const second = makeDecisionsScreen()
    const open = actionOf(first, 'return')
    // The first view opens the refusal its row names; the second opens the allow.
    assert.deepStrictEqual(open.input(rowOf(first, recent, 'decision:20')), { limit: 50 })
    actionOf(second, 'return').input(rowOf(second, recent, 'decision:10'))
    const firstText = aboveDivider(open.format?.(recent) ?? '')
    const secondText = aboveDivider(actionOf(second, 'return').format?.(recent) ?? '')
    // Each result page opens on its own verdict — the state a module-wide `let` got wrong.
    assert.include(firstText, 'correlation id: c-deny')
    assert.notInclude(firstText, 'correlation id: c-allow')
    assert.include(secondText, 'correlation id: c-allow')
    assert.notInclude(secondText, 'correlation id: c-deny')
  })

  it('is the instance the palette opens', () => {
    assert.strictEqual(decisionsScreen.id, 'decisions')
    assert.strictEqual(decisionsScreen.load.operation, 'decisions.recent')
  })
})
