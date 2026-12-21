import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { runCodeBlock, runInTerminalCommand, terminalPanel } from '../src/ui-metadata.ts'

/**
 * Run in terminal on a shell block of an answer (additions A6, opencode's `CodeBlockAction`): data the page draws as a
 * button before Copy, running the terminal's own page command, which opens a terminal panel on the thread with the code.
 */
describe('Run in terminal', () => {
  it('decodes as UI any client reads', () => {
    for (const entry of [runCodeBlock, runInTerminalCommand]) assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(entry), entry)
  })

  it('acts on shell blocks with the block and its thread, and opens the terminal panel with them', () => {
    assert.includeMembers([...runCodeBlock.languages], ['sh', 'bash'])
    assert.notInclude([...runCodeBlock.languages], 'console', 'a console transcript holds prompts and output, not a script')
    assert.strictEqual(runCodeBlock.command, runInTerminalCommand.id)
    assert.deepStrictEqual(runCodeBlock.input, { thread: '{threadId}', text: '{text}' })
    assert.deepStrictEqual(runInTerminalCommand.run, { _tag: 'OpenPanel', kind: terminalPanel.id, params: { thread: '{input.thread}', run: '{input.text}' } })
    assert.strictEqual(runInTerminalCommand.authority, 'human')
  })
})
