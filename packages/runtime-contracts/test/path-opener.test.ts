import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { UiContribution } from '../src/ui-contribution.ts'

/**
 * What a file path an answer links to opens with (opencode's `LinkHandler`, matched by data): the page command it runs,
 * the extensions it claims and its priority, so no shell code names the plugin that opens files.
 */

const editor = {
  _tag: 'PathOpener',
  plugin: 'host-open',
  id: 'editor',
  title: 'Open in editor',
  command: 'page.hostopen.path',
  input: { thread: '{threadId}', path: '{path}', line: '{line}' },
} as const

const decode = Schema.decodeUnknownResult(UiContribution)

describe('PathOpener', () => {
  it('is a UI contribution any client decodes', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(editor), editor)
    const images = { ...editor, id: 'images', extensions: ['png', 'svg'], priority: 10 }
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(images), images)
  })

  it('runs a page command, claims bare extensions and names only a path, a line and a thread', () => {
    assert.isTrue(decode({ ...editor, command: 'machine.open' })._tag === 'Failure', 'an opener runs a page.* command')
    assert.isTrue(decode({ ...editor, extensions: ['.ts'] })._tag === 'Failure', 'an extension is written without its dot')
    assert.isTrue(decode({ ...editor, input: { path: '{text}' } })._tag === 'Failure', 'a path has no text to fill')
  })

  it('names the page that shows the file, and opens a new tab only when it has one', () => {
    const page = { ...editor, address: { file: '{path}', thread: '{threadId}' }, newTab: true } as const
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(page), page)
    assert.isTrue(decode({ ...editor, newTab: true })._tag === 'Failure', 'a new tab needs an address')
    assert.isTrue(decode({ ...editor, address: { file: '{text}' } })._tag === 'Failure', 'an address is filled from the link too')
  })

  it('names the link facts it needs from the ones a link carries', () => {
    assert.isTrue(decode({ ...editor, needs: ['revision'] })._tag === 'Success')
    assert.isTrue(decode({ ...editor, needs: ['text'] })._tag === 'Failure', 'a link carries no text')
  })
})
