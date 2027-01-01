import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { showTerminalCommand } from '../src/ui-metadata.ts'

/**
 * `page.terminal.show` (VS Code's Ctrl+`) is declared as data: an `OpenPanel` page command with `toggle`, which the page
 * runs like any other; the shell knows no terminal. The toggle's choice is `Layouts.togglePanel`, proven in
 * `packages/runtime-contracts/test/layout.test.ts`.
 */
describe('page.terminal.show', () => {
  it('is a person-only toggling page command that opens the thread’s terminal', () => {
    const decoded = Schema.decodeUnknownSync(UiContribution)(showTerminalCommand)
    assert.strictEqual(decoded._tag, 'PageCommand')
    if (decoded._tag !== 'PageCommand') return
    assert.strictEqual(decoded.id, 'page.terminal.show')
    assert.strictEqual(decoded.authority, 'human')
    assert.deepStrictEqual(decoded.run, { _tag: 'OpenPanel', kind: 'terminal', params: { thread: '{threadId}' }, toggle: true })
  })
})
