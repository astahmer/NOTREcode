import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Record, Schema } from 'effect'
import { threadsList, threadsSearch } from '../src/contracts.ts'
import { threadsFacts } from '../src/facts-contracts.ts'
import { draftThreadFallback, messagesPaletteScope, searchMessagesFallback, threadsPaletteScope } from '../src/ui-metadata.ts'

/** The palette's Threads and Messages tabs: each query the page fills in is one these operations take. */

const filled = (input: Record.ReadonlyRecord<string, Schema.Json>) =>
  Record.map(input, value => (value === '{limit}' ? 6 : value === '{targets}' ? ['t1'] : value === '{query}' ? 'release' : value))

describe('the threads plugin’s palette scopes', () => {
  it('decode as UI contributions, and every query they name takes the input the palette sends', () => {
    for (const scope of [threadsPaletteScope, messagesPaletteScope]) assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(scope), scope)
    assert.isTrue(Schema.is(threadsSearch.input)(filled(threadsPaletteScope.search.input)))
    assert.isTrue(Schema.is(threadsList.input)(filled(threadsPaletteScope.recent.input)))
    assert.isTrue(Schema.is(threadsFacts.input)(filled(threadsPaletteScope.facts.input)))
    assert.isTrue(Schema.is(threadsSearch.input)(filled(messagesPaletteScope.search.input)))
    assert.deepStrictEqual(
      [threadsPaletteScope.prefix, messagesPaletteScope.prefix, threadsPaletteScope.open.command],
      ['t', 'm', 'page.thread.open'],
      '`t:` and `m:` open the tabs, and a pick opens the thread',
    )
    assert.deepStrictEqual(messagesPaletteScope.search.open, { message: '{message}' }, 'a message row opens its thread at that message')
  })

  // Council 2026-12-14: a thread row reads project and age; the state word is added only while the thread is not idle,
  // so an idle thread does not print "Idle" beside a mark that draws nothing.
  it('keeps the state out of the row’s line, and declares the word the palette appends when it is not idle', () => {
    // The line's source leads it, with the machine as the fallback: a thread with no project never reads an age alone.
    assert.deepStrictEqual([threadsPaletteScope.recent.source, threadsPaletteScope.recent.detail], [['{project|name}', 'This machine'], ['{updatedAt|ago}']])
    assert.deepStrictEqual(
      [threadsPaletteScope.search.source, threadsPaletteScope.search.detail, messagesPaletteScope.search.source],
      [['{thread.project|name}', 'This machine'], ['{thread.updatedAt|ago}'], ['{thread.project|name}', 'This machine']],
    )
    assert.deepStrictEqual(threadsPaletteScope.state, ['{facts.state}'])
    // The archived state travels with the row: its ⌘K page offers Unarchive rather than a second Archive (council r4).
    assert.deepStrictEqual(
      [threadsPaletteScope.search.archived, threadsPaletteScope.recent.archived, messagesPaletteScope.search.archived],
      ['{thread.archivedAt}', '{archivedAt}', '{thread.archivedAt}'],
    )
    assert.deepStrictEqual(
      [threadsPaletteScope.kind, threadsPaletteScope.tone, messagesPaletteScope.kind, messagesPaletteScope.icon],
      ['Thread', 'thread', 'Message', 'mail'],
      'a message draws its own glyph, apart from a thread',
    )
  })
})

describe('the threads plugin’s no-match fallbacks', () => {
  it('decode as UI contributions: a dead query drafts a new thread first, then searches the messages', () => {
    for (const fallback of [draftThreadFallback, searchMessagesFallback]) assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(fallback), fallback)
    assert.deepStrictEqual(
      [draftThreadFallback.rank, draftThreadFallback.when, draftThreadFallback.command, draftThreadFallback.input],
      [10, 'noMatches', 'page.thread.new', { draft: '{query}' }],
      'the draft is the row Enter runs, and it never sends on its own',
    )
    assert.isBelow(draftThreadFallback.rank, searchMessagesFallback.rank)
    assert.deepStrictEqual(searchMessagesFallback.input, { query: 'm:{query}' }, '`m:` opens the Messages scope on the query')
  })
})
