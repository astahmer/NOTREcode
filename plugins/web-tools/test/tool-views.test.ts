import { assert, describe, it } from '@effect/vitest'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { webToolViews } from '../src/ui-metadata.ts'

/** A fetch or a search reads as what it reaches and that it goes to the network (the approval card, the timeline row). */

const viewOf = (tool: string) => {
  const found = webToolViews.find(view => view.tool === tool)
  assert.isDefined(found, `${tool} has a view`)
  return found ?? webToolViews[0]
}

describe('web-tools tool views', () => {
  it('declares fetch and search as decodable contributions', () => {
    for (const view of webToolViews) assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(view), view)
  })

  it('a fetch names its address and a search its query, both flagged Network', () => {
    assert.deepStrictEqual(ToolViews.approval({ view: viewOf('web.fetch'), label: 'Tool', input: { url: 'https://example.com/a' }, cwd: null }), {
      verb: 'Fetch',
      noun: 'a web page',
      target: 'https://example.com/a',
      risk: 'Network',
      lines: [],
    })
    assert.deepInclude(ToolViews.approval({ view: viewOf('web.search'), label: 'Tool', input: { query: 'effect schema' }, cwd: null }), {
      verb: 'Search',
      target: 'effect schema',
      risk: 'Network',
    })
    assert.strictEqual(ToolViews.summary(viewOf('web.fetch'), { input: { url: 'https://example.com/a' } }), 'https://example.com/a')
  })
})
