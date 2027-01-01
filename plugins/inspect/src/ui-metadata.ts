import type { UiContribution, UiDeclaration } from '@notrecode/runtime-contracts/ui'

/**
 * The inspector in `shell.overlays`: it listens for Alt+click (and, in inspect mode, any click or tap) anywhere on the
 * page, outlines the hovered item, and opens the Inspect panel on the item picked. It loads only while the plugin is on.
 */
const inspector = {
  _tag: 'SlotItem',
  plugin: 'inspect',
  slot: 'shell.overlays',
  id: 'inspect.panel',
  title: 'Inspect',
  rank: 450,
  source: { _tag: 'Island', module: '@notrecode/inspect/ui/inspector' },
} satisfies UiContribution

/**
 * The Inspect panel: one tab of the right dock, so the page moves aside for it as it does for docked DevTools. The
 * picker opens it on the item picked (`regionId`, `itemId`, `nth`); picking again retargets it.
 */
const panel = {
  _tag: 'PanelKind',
  plugin: 'inspect',
  id: 'inspect',
  title: 'Inspect',
  category: 'code',
  icon: 'search',
  multiple: false,
  retargets: true,
  params: ['regionId', 'itemId', 'nth'],
  opensIn: 'right',
  description: 'Which plugin, contribution and config layer put an item of the page there.',
  keywords: 'inspect why devtools provenance slot plugin',
  // The picker and its options are the top, as in docked DevTools.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/inspect/ui/inspect-panel' },
} satisfies UiContribution

/**
 * Inspect mode as a typed page command: the palette's "Inspect UI" and an agent's `page.inspect.mode { on }` tell this
 * page's inspect islands (`notre:inspect-mode`, `PageSlots.modeEvent`). The mode is the page's own, so it flips at once
 * even while the host is busy.
 */
const modeCommand = {
  _tag: 'PageCommand',
  plugin: 'inspect',
  id: 'page.inspect.mode',
  title: 'Inspect UI',
  description:
    'Turns inspect mode on or off: the item under the pointer is outlined with its plugin and slot, and a click or tap pins it in the Inspect panel (which plugin put it there, through which contribution and config layer). Alt+click pins with the mode off; Escape ends it. Runs only when the person asked.',
  input: {
    type: 'object',
    properties: { on: { type: 'boolean', description: '`true` turns inspect mode on, `false` off.' } },
    required: ['on'],
    additionalProperties: false,
  },
  authority: 'any',
  run: { _tag: 'PageEvent', event: 'notre:inspect-mode', input: { on: '{input.on}' } },
  palette: [
    { label: 'Inspect UI', icon: 'eye', keywords: 'inspect why devtools provenance outline plugin', input: { on: true } },
    { label: 'Stop inspecting UI', icon: 'close', keywords: 'inspect why devtools provenance outline plugin', input: { on: false }, onQuery: true },
  ],
} satisfies UiContribution

export const inspectEntries: ReadonlyArray<UiDeclaration> = [inspector, panel, modeCommand]
