import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { terminalShowDecision } from '../src/show.ts'
import { showTerminalCommand } from '../src/ui-metadata.ts'

/**
 * `page.terminal.show` (the terminal pane's Ctrl+` in the reference): one page command and one pure decision, proven
 * without a browser. The page's shell action `terminal.show` runs the decision; the PageCommand carries its data.
 */
describe('page.terminal.show', () => {
  it('the page command decodes as UI any client reads', () => {
    const decoded = Schema.decodeUnknownSync(UiContribution)(showTerminalCommand)
    assert.deepStrictEqual(decoded, showTerminalCommand)
    assert.strictEqual(showTerminalCommand._tag, 'PageCommand')
    assert.strictEqual(showTerminalCommand.plugin, 'terminal')
    assert.strictEqual(showTerminalCommand.id, 'page.terminal.show')
    assert.strictEqual(showTerminalCommand.authority, 'human')
    assert.isTrue(showTerminalCommand.needsThread)
    assert.deepStrictEqual(
      showTerminalCommand.palette?.map(row => row.label),
      ['Show or hide the terminal'],
    )
  })

  it('asks to open one in the bottom panel when the open thread has no terminal', () => {
    assert.deepStrictEqual(
      terminalShowDecision({
        thread: 't1',
        panels: [{ id: 'p1', kind: 'thread', thread: 't1' }],
        focusedPanel: 'p1',
        bottomShown: false,
      }),
      { _tag: 'Open' },
    )
  })

  it('shows the bottom panel and the open thread’s terminal when it is hidden', () => {
    assert.deepStrictEqual(
      terminalShowDecision({
        thread: 't1',
        panels: [
          { id: 'p1', kind: 'thread', thread: 't1' },
          { id: 'p2', kind: 'terminal', thread: 't1' },
        ],
        focusedPanel: 'p1',
        bottomShown: false,
      }),
      { _tag: 'Show', panel: 'p2' },
    )
  })

  it('hides the pane when the bottom panel shows a focused terminal', () => {
    assert.deepStrictEqual(
      terminalShowDecision({
        thread: 't1',
        panels: [
          { id: 'p1', kind: 'thread', thread: 't1' },
          { id: 'p2', kind: 'terminal', thread: 't1' },
        ],
        focusedPanel: 'p2',
        bottomShown: true,
      }),
      { _tag: 'Hide' },
    )
  })

  it('leaves another thread’s terminal out and shows the open thread’s own', () => {
    assert.deepStrictEqual(
      terminalShowDecision({
        thread: 't1',
        panels: [{ id: 'p2', kind: 'terminal', thread: 't2' }],
        focusedPanel: 'p1',
        bottomShown: false,
      }),
      { _tag: 'Open' },
    )
    assert.deepStrictEqual(
      terminalShowDecision({
        thread: 't1',
        panels: [
          { id: 'p2', kind: 'terminal', thread: 't2' },
          { id: 'p3', kind: 'terminal', thread: 't1' },
        ],
        focusedPanel: 'p1',
        bottomShown: true,
      }),
      { _tag: 'Show', panel: 'p3' },
    )
  })
})
