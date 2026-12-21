import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { fsMentions } from '../src/contracts.ts'
import { filesPaletteScope, openPathFallback, searchFilesFallback } from '../src/ui-metadata.ts'

describe('the files palette scope', () => {
  it('searches the focused thread’s files with fs.mentions, and a pick mentions the file in its message box', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(filesPaletteScope), filesPaletteScope)
    assert.isTrue(Schema.is(fsMentions.input)({ query: 'main', limit: 6 }))
    assert.deepStrictEqual(filesPaletteScope.search.input, { query: '{query}', limit: '{limit}' })
    assert.deepStrictEqual(filesPaletteScope.open, { command: 'page.composer.type', input: { text: ' @file:{target} ', append: true } })
    assert.isTrue(filesPaletteScope.needsThread)
  })
})

describe('the files no-match fallbacks', () => {
  it('decode as UI contributions: a dead query searches the files, and opens it when it spells a path', () => {
    for (const fallback of [searchFilesFallback, openPathFallback]) assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(fallback), fallback)
    assert.deepStrictEqual(searchFilesFallback.input, { query: 'f:{query}' }, '`f:` opens the Files scope on the query')
    assert.deepStrictEqual([openPathFallback.when, openPathFallback.input], ['path', { path: '{query}' }])
    const pattern = new RegExp(openPathFallback.pattern, 'u')
    for (const query of ['src/web/views/palette.ts', '~/notes.md', 'a\\b', 'README.md', 'dir/']) assert.isTrue(pattern.test(query), query)
    for (const query of ['zzz', 'plan the palette', 'thread 42']) assert.isFalse(pattern.test(query), query)
    assert.isAbove(openPathFallback.rank, searchFilesFallback.rank, 'the path row comes after what could be searched')
  })
})
