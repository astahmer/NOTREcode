import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s config rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'config.get' },

  { _tag: 'Tool', operation: 'config.set' },

  { _tag: 'Tool', operation: 'config.unset' },

  { _tag: 'Tool', operation: 'config.undo' },

  {
    _tag: 'Tool',
    operation: 'config.revert',
    cli: { positional: ['id'] },
    render: { _tag: 'Text', lines: ['{reverted.key} = {reverted.value|default:(unset)}  [{reverted.scope}]', { status: '{hint}' }] },
  },

  {
    _tag: 'Tool',
    operation: 'config.history',
    cli: { positional: ['key'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [
            '{at|time}\t{key}\t{before|default:(unset)} → {after|default:(unset)}\t{scope}[[ {profile}]]\t{via} by {by.kind} {by.id}[[\treverted by {revertedBy}]]',
            '\t{id}',
          ],
          empty: 'no settings change is remembered yet: `notre config set <key> <value>` makes one.',
        },
      ],
    },
  },

  { _tag: 'Tool', operation: 'config.diff' },

  { _tag: 'Tool', operation: 'config.search' },

  { _tag: 'Tool', operation: 'config.schema' },

  { _tag: 'Tool', operation: 'config.export' },

  { _tag: 'Tool', operation: 'config.import' },

  {
    _tag: 'Tool',
    operation: 'config.location',
    // Where the scope's settings live and what the file holds: a key/value block a person reads, the document itself
    // through `--json` (and `notre config export`, whose document is data). The path stays whole on its own line.
    render: {
      _tag: 'Text',
      lines: ['scope  {scope}', 'file   {location}', 'next: notre config get — every setting, its value and where it comes from'],
    },
  },

  {
    _tag: 'Internal',
    operation: 'config.changes',
    reason: 'subscription: live readers and live-applying plugins follow it; the exposed read shows what differs',
  },

  { _tag: 'Internal', operation: 'config.values', reason: 'the page reads its declared settings together. Use config.get for one setting.' },

  { _tag: 'Internal', operation: 'config.write', reason: 'the `notre config edit` editor flow; config.set, config.unset and config.import change settings' },
]
