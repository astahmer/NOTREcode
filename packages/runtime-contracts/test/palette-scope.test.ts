import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import type { PaletteScope } from '../src/ui.ts'
import { UiContribution } from '../src/ui-contribution.ts'

/** A plugin's tab in the command palette: the rows it searches, the ones it lists at rest, what a pick runs. */

const threads: PaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'threads',
  id: 'threads.threads',
  title: 'Threads',
  prefix: 't',
  rank: 10,
  search: { operation: 'threads.search', input: { query: '{query}', limit: '{limit}' }, list: 'hits', target: 'thread.id', label: ['{thread.title}'] },
  recent: { title: 'Recent threads', operation: 'threads.list', input: { limit: '{limit}' }, list: 'threads', target: 'id', label: ['{title}'] },
  facts: { operation: 'threads.facts', input: { threads: '{targets}' }, list: 'facts', match: 'thread' },
  state: ['{facts.state}'],
  open: { command: 'page.thread.open', input: { threadId: '{target}' } },
}

const decode = Schema.decodeUnknownResult(UiContribution)

/** A fallback row: what the palette lists when a query matches nothing (council 2026-12-14, Raycast’s `Use “…” with…`). */
const fallback = {
  _tag: 'PaletteFallback',
  plugin: 'threads',
  id: 'threads.draft',
  rank: 10,
  when: 'noMatches',
  label: ['Draft new thread'],
  icon: 'pen',
  tone: 'thread',
  command: 'page.thread.new',
  input: { draft: '{query}' },
}

describe('PaletteFallback', () => {
  it('decodes a row that uses the query, and one that opens it as a path', () => {
    assert.isTrue(decode(fallback)._tag === 'Success')
    assert.isTrue(decode({ ...fallback, when: 'path', pattern: '[/.~]' })._tag === 'Success')
    assert.isTrue(decode({ ...fallback, when: 'always' })._tag === 'Failure', 'a fallback shows when nothing matched, or for a path')
    assert.isTrue(decode({ ...fallback, label: [] })._tag === 'Failure', 'a fallback has a line')
    assert.isTrue(decode({ ...fallback, command: 'thread.new' })._tag === 'Failure', 'a fallback runs a page command')
  })
})

describe('PaletteScope', () => {
  it('is a UI contribution any client decodes', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(threads), threads)
  })

  it('takes a one-letter prefix, a page command to open a row, and a search', () => {
    assert.isTrue(decode({ ...threads, prefix: 'th' })._tag === 'Failure', 'a prefix is one letter, as `t:`')
    assert.isTrue(decode({ ...threads, prefix: '>' })._tag === 'Failure', '`>` is the palette’s own commands prefix')
    assert.isTrue(decode({ ...threads, open: { command: 'thread.open', input: {} } })._tag === 'Failure', 'a row opens through a page command')
    const { search: _search, ...withoutSearch } = threads
    assert.isTrue(decode(withoutSearch)._tag === 'Failure', 'a scope searches')
    assert.isTrue(decode({ ...threads, search: { ...threads.search, label: [] } })._tag === 'Failure', 'a row has a label')
    assert.isTrue(
      decode({ ...threads, search: { ...threads.search, open: { message: '{message}' } } })._tag === 'Success',
      'a row may add to the command it opens with',
    )
    const { recent: _recent, facts: _facts, state: _state, prefix: _prefix, ...bare } = threads
    assert.isTrue(decode(bare)._tag === 'Success', 'rows at rest, facts, a state and a prefix are optional')
  })

  it('lets a row be the answer’s text itself: a path list names no target', () => {
    const files = { ...threads, search: { operation: 'fs.mentions', input: { query: '{query}' }, list: 'paths' } }
    assert.isTrue(decode(files)._tag === 'Success')
  })

  // Council 2026-12-14: a plugin declares what its rows *are* (the noun at the row's right edge, its glyph and its plate's
  // identity slot) apart from what a pick does, so the page draws an identity it never hard-wires per plugin.
  it('declares its rows’ noun, glyph, identity tone and the row kind its ⌘K actions come from', () => {
    const declared = { ...threads, kind: 'Thread', tone: 'thread', rowKind: 'thread', icon: 'chat' }
    assert.isTrue(decode(declared)._tag === 'Success')
    const decoded = Schema.decodeUnknownSync(UiContribution)(declared)
    assert.deepStrictEqual([decoded._tag === 'PaletteScope' ? decoded.kind : '', decoded._tag === 'PaletteScope' ? decoded.tone : ''], ['Thread', 'thread'])
    assert.isTrue(decode({ ...threads, tone: 'Agent 1' })._tag === 'Failure', 'a tone names a slot in lower case')
    assert.isTrue(decode({ ...threads, rowKind: '' })._tag === 'Failure', 'a row kind is named')
  })

  it('reaches the palette with the identity its plugin declares, when a command row is declared too', () => {
    const command = {
      _tag: 'PageCommand',
      plugin: 'threads',
      id: 'page.threads.holds',
      title: 'Show the focused thread’s archive holds',
      description: 'Shows what keeps the focused thread from archiving.',
      input: { type: 'object', properties: {} },
      authority: 'any',
      readOnly: true,
      needsThread: true,
      run: { _tag: 'OpenPanel', kind: 'threads.holds', params: { threadId: '{threadId}' } },
      palette: [{ label: 'Archive holds', keywords: 'holds', input: {}, icon: 'archive', kind: 'Setting' }],
    }
    assert.isTrue(decode(command)._tag === 'Success')
    assert.isTrue(decode({ ...command, palette: [{ label: 'Archive holds', input: {}, icon: 'Archive' }] })._tag === 'Failure', 'an icon names a mask')
    // A command about one kind of thing wears that kind's plate, and a row with nothing filled opens the operation's form.
    assert.isTrue(
      decode({ ...command, palette: [{ label: 'Add to backlog', input: {}, tone: 'backlog', form: 'backlog.create' }] })._tag === 'Success',
      'a palette row names its plate tone and the form it opens',
    )
    assert.isTrue(
      decode({ ...command, palette: [{ label: 'Add to backlog', input: {}, tone: 'Backlog' }] })._tag === 'Failure',
      'a tone names a slot in lower case, as a scope’s does',
    )
  })

  it('a row kind declares the glyph and tone its actions page header draws', () => {
    const rowKind = {
      _tag: 'RowKind',
      plugin: 'threads',
      id: 'threads.thread',
      kind: 'thread',
      title: 'Thread',
      attribute: 'data-thread',
      fields: ['threadId'],
      rowActions: ['threads.archive'],
      icon: 'chat',
      tone: 'thread',
    }
    assert.isTrue(decode(rowKind)._tag === 'Success')
  })
})
