import { assert, describe, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { mcpCustomizeTab } from '../src/ui-metadata.ts'

/** The mcp plugin contributes its MCP servers view as a Customize tab declared as data. */
describe('the mcp Customize tab', () => {
  it('the Customize tab decodes as a SlotItem on customize.tab with the tab when filter', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(JSON.parse(JSON.stringify(mcpCustomizeTab))), mcpCustomizeTab)
    assert.deepInclude(mcpCustomizeTab, {
      _tag: 'SlotItem',
      plugin: 'mcp',
      slot: 'customize.tab',
      id: 'mcp.customize.connectors',
      title: 'MCP servers',
      rank: 100,
      when: [{ param: 'tab', equals: 'mcp.customize.connectors' }],
      source: { _tag: 'Island', module: '@notrecode/mcp/ui/servers' },
    })
  })
})
