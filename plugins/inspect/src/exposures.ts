import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { inspectHide, uiProvenance } from './contracts.ts'

const itemLine =
  '{itemId}\t{plugin.id}@{plugin.version|default:?}\t{plugin.hash|head:8|default:-}\ton by {plugin.enabledBy|default:?}\t{loads}\thidden {layout.hidden}'

/** The inspector's reads and its one write, on every channel: `notre ui provenance <region>`, MCP, agents and the palette. */
export const inspectExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: uiProvenance.id,
    cli: { path: ['ui', 'provenance'], positional: ['regionId'], capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'items', lines: [itemLine], empty: 'no plugin item in {regionId}; only the shell draws there.' }],
    },
  },
  { _tag: 'Tool', operation: inspectHide.id, cli: { positional: ['regionId', 'itemId'], capabilities: [] } },
]
