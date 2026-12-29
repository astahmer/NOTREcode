import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** Who reaches the shared panels: agents read values once with a tool; only an open panel follows and writes them. */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'sharedPanels.get',
    title: 'Read the shared panels of a thread',
    render: {
      _tag: 'Table',
      rows: 'panels',
      columns: [
        { label: 'KIND', value: '{kind}' },
        { label: 'PANEL', value: '{panel}' },
        { label: 'UPDATED', value: '{updatedAt|time}' },
        { label: 'VALUES', value: '{values|json}' },
      ],
      empty: 'nothing is set in the shared panels of this thread',
    },
  },
  {
    _tag: 'Tool',
    operation: 'sharedPanels.kinds',
    title: 'List the kinds of shared panels',
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: ['{kind}  {plugin}  written by {writers}'], empty: 'no plugin shares a panel' }],
    },
  },
  {
    _tag: 'View',
    operation: 'sharedPanels.watch',
    reason: 'an open panel follows its values to redraw on every device; an agent reads them once with sharedPanels.get',
  },
  {
    _tag: 'View',
    operation: 'sharedPanels.set',
    reason: 'an open panel writes what people set in it; an agent writing it would change the panel behind their back',
  },
  { _tag: 'Internal', operation: 'sharedPanels.check', reason: 'asks the plugin that owns a kind which panel an id stands for, before a read or a write' },
  { _tag: 'Internal', operation: 'sharedPanels.refresh', reason: 'the plugin that owns a kind calls it after an id came to stand for another panel' },
]
