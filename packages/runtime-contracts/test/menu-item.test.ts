import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { UiContribution } from '../src/ui-contribution.ts'

/**
 * An entry a plugin adds to one of the page's context menus (VS Code's `menus`, opencode's `MenuItem`): data only, so the
 * TUI and an agent read what each entry does (golden rule 12).
 */

const addToBacklog = {
  _tag: 'MenuItem',
  plugin: 'backlog',
  id: 'add-message',
  menu: 'message',
  title: 'Add to backlog',
  icon: 'board',
  command: 'page.backlog.add',
  input: { title: '{title}', body: '{text}' },
} as const

const decode = Schema.decodeUnknownResult(UiContribution)

describe('MenuItem', () => {
  it('is a UI contribution any client decodes', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(addToBacklog), addToBacklog)
  })

  it('runs a page command, in one of the menus the page draws', () => {
    assert.isTrue(decode({ ...addToBacklog, command: 'x' })._tag === 'Failure', 'an entry runs a page.* command')
    assert.isTrue(decode({ ...addToBacklog, menu: 'composer' })._tag === 'Failure', 'the page draws four menus')
    assert.isTrue(decode({ ...addToBacklog, group: 'share' })._tag === 'Failure', 'a group is one of the four the menus sort by')
    assert.isTrue(decode({ ...addToBacklog, group: 'copy', rank: 2 })._tag === 'Success')
  })

  it('names only the facts its menu has in its input templates', () => {
    assert.isTrue(decode({ ...addToBacklog, input: { path: '{path}' } })._tag === 'Failure', 'a message menu has no path')
    assert.isTrue(decode({ ...addToBacklog, menu: 'file', input: { path: '{path}', threadId: '{threadId}' } })._tag === 'Success')
    assert.isTrue(decode({ ...addToBacklog, menu: 'tab', input: { panel: '{panel}', note: 'in {threadId}' } })._tag === 'Success')
  })

  it('fills a revision row with its commit, repository and trunk, and a pull request row with its number and thread', () => {
    const viewer = { ...addToBacklog, plugin: 'code-viewer', id: 'open', command: 'page.codeviewer.open' }
    assert.isTrue(
      decode({ ...viewer, menu: 'revision', input: { source: { _tag: 'Range', root: '{root}', from: '{trunk}', to: '{revision}' } } })._tag === 'Success',
    )
    assert.isTrue(decode({ ...viewer, menu: 'revision', input: { thread: '{threadId}' } })._tag === 'Failure', 'a revision row has no thread')
    assert.isTrue(decode({ ...viewer, menu: 'pull-request', input: { number: '{number}', thread: '{threadId}' } })._tag === 'Success')
    assert.isTrue(decode({ ...viewer, menu: 'pull-request', input: { path: '{path}' } })._tag === 'Failure', 'a pull request row has no path')
  })
})
