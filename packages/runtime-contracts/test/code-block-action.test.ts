import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { slotCatalog } from '../src/slot-catalog.ts'
import { UiContribution } from '../src/ui-contribution.ts'

/**
 * A button on a fenced code block (opencode's `CodeBlockAction`, a page command instead of a function), and the slot a
 * plugin draws a whole block of one language in, so no shell code names the plugin that runs or draws a block.
 */

const run = {
  _tag: 'CodeBlockAction',
  plugin: 'terminal',
  id: 'run',
  title: 'Run in terminal',
  icon: 'terminal',
  languages: ['sh', 'bash'],
  command: 'page.terminal.run',
  input: { thread: '{threadId}', text: '{text}' },
} as const

const decode = Schema.decodeUnknownResult(UiContribution)

describe('CodeBlockAction', () => {
  it('is a UI contribution any client decodes', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(run), run)
    const ranked = { ...run, id: 'explain', rank: -1, input: { language: '{language}' } }
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(ranked), ranked)
  })

  it('runs a page command on named lowercase languages and fills only a text, a language and a thread', () => {
    assert.isTrue(decode({ ...run, command: 'terminal.input' })._tag === 'Failure', 'an action runs a page.* command')
    assert.isTrue(decode({ ...run, languages: [] })._tag === 'Failure', 'an action names at least one language')
    assert.isTrue(decode({ ...run, languages: ['Bash'] })._tag === 'Failure', 'a language is written as the lowercase fence word')
    assert.isTrue(decode({ ...run, input: { path: '{path}' } })._tag === 'Failure', 'a code block has no path to fill')
  })

  it('names the code block slot family with the params its items get', () => {
    assert.deepStrictEqual(slotCatalog.find(entry => entry.name === 'markdown.code:<language>')?.params, ['threadId', 'language', 'text'])
  })
})
