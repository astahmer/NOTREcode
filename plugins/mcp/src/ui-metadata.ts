import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Settings › MCP servers: the servers that give agents tools, configured where tools are chosen. Listed while mcp is on. */
export const mcpServersSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'mcp',
  id: 'mcp-servers',
  title: 'MCP servers',
  group: 'harness',
  category: 'models',
  icon: 'settings',
  keywords: 'mcp servers tools add edit refresh remove',
  description: 'MCP servers that give agents tools.',
  rank: 4,
  source: { _tag: 'Island', module: '@notrecode/mcp/ui/servers' },
} satisfies UiContribution

/**
 * DSH's composer quick panel (dshfiles' `mcp-quick-panel.tsx`, owner round 35 item 7): the same view hung above the
 * message box (`thread.composer.popover`), drawn only while `page.composer.popover` names it.
 */
export const mcpServersPopover = {
  _tag: 'SlotItem',
  plugin: 'mcp',
  slot: 'thread.composer.popover',
  id: 'mcp.servers',
  title: 'MCP servers',
  when: [{ param: 'popover', equals: 'mcp.servers' }],
  source: { _tag: 'Island', module: '@notrecode/mcp/ui/servers' },
} satisfies UiContribution

/**
 * The MCP servers tab of Customize (`customize.tab`): the same servers view as Settings and the composer quick panel, with
 * its slot item id as the tab value a link carries.
 */
export const mcpCustomizeTab = {
  _tag: 'SlotItem',
  plugin: 'mcp',
  slot: 'customize.tab',
  id: 'mcp.customize.connectors',
  title: 'MCP servers',
  rank: 100,
  when: [{ param: 'tab', equals: 'mcp.customize.connectors' }],
  source: { _tag: 'Island', module: '@notrecode/mcp/ui/servers' },
} satisfies UiContribution

/** `/mcp-servers` in the composer's `/` and `+` menus: the quick panel above the draft, which stays as it was. */
export const mcpServersCommand = {
  _tag: 'ComposerCommand',
  plugin: 'mcp',
  id: 'mcp.servers',
  slash: 'mcp-servers',
  title: 'MCP servers',
  description: 'See, fix and add the MCP servers that give agents tools.',
  icon: 'wrench',
  section: 'mcp',
  run: { _tag: 'Page', command: 'page.composer.popover', input: { item: mcpServersPopover.id } },
} satisfies UiContribution
