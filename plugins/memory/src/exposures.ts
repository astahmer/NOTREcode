import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s memory rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'memory.note' },

  {
    _tag: 'Tool',
    operation: 'memory.search',
    cli: { positional: ['query'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [
            '{score|fixed:3}\tn:{note.id} [{note.kind}, {note.scope}] {note.text}',
            '\t{note.createdAt|time} · {note.project|default:(no project)}[[ · {note.tags|join}]]',
          ],
          empty: 'no notes matched.',
        },
      ],
    },
  },

  { _tag: 'Tool', operation: 'memory.list' },

  { _tag: 'Tool', operation: 'memory.history' },

  { _tag: 'Tool', operation: 'memory.forget', destructive: true },

  {
    _tag: 'Tool',
    operation: 'memory.archive',
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: ['archived n:{id} [{kind}, {scope}] {text}'] }, { status: '`notre memory unarchive --ids <id>` brings a note back.' }],
    },
  },

  { _tag: 'Tool', operation: 'memory.pin' },

  { _tag: 'Tool', operation: 'memory.unarchive', render: { _tag: 'Text', lines: [{ each: '', lines: ['back n:{id} [{kind}, {scope}] {text}'] }] } },

  {
    _tag: 'Tool',
    operation: 'memory.propose',
    render: {
      _tag: 'Text',
      lines: [
        'proposal {id}: {title} ({source}), {items|count} change(s) waiting for review',
        { each: 'items', lines: ['  {id}\t{action}\t{reason}'] },
        { status: 'Review it in the Memory panel’s Review tab, or `notre memory apply {id} --yes` (or `--items <id>` for one).' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'memory.clean',
    render: {
      _tag: 'Text',
      lines: ['{hint}', { each: 'proposal.items', lines: ['  {id}\t{action}\t{reason}'] }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'memory.purify',
    render: {
      _tag: 'Text',
      lines: ['{hint}', { each: 'proposal.items', lines: ['  {id}\t{action}\t{reason}'] }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'memory.distill',
    render: {
      _tag: 'Text',
      lines: ['{hint}', { each: 'inventory', lines: ['  n:{id}\t{kind}\t{scope}\t{text}'] }, { each: 'proposal.items', lines: ['  {id}\t{action}\t{reason}'] }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'memory.reconcile',
    render: {
      _tag: 'Text',
      lines: ['reconciled: {archived|count} archived, {returned|count} returned, {moving|count} moving'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'memory.proposals',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [
            '{id}\t{title} · {source} · {proposedBy.kind} {proposedBy.id} · {createdAt|time}',
            { each: 'items', lines: ['  {id}\t{state}\t{action}\t{reason}'] },
          ],
          empty: 'no proposal waits for review.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'memory.import',
    render: {
      _tag: 'Text',
      lines: [
        'imported {imported} note(s), skipped {skipped}, redacted {redacted} secret(s)',
        { each: 'changedUpstream', lines: ['  changed upstream: source {sourceId} → n:{noteId} (kept as imported)'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'memory.apply',
    cli: { positional: ['proposal'] },
    render: {
      _tag: 'Text',
      lines: [
        'applied {applied}, not applied because the note changed since {stale}',
        { each: 'proposal.items', lines: ['  {id}\t{state}\t{action}\t{reason}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'memory.dismiss',
    cli: { positional: ['proposal'] },
    render: { _tag: 'Text', lines: ['{title}', { each: 'items', lines: ['  {id}\t{state}\t{action}\t{reason}'] }] },
  },

  { _tag: 'Internal', operation: 'memory.digest', reason: 'prompt assembly for the agent loop; memory.search and memory.list are the exposed reads' },
]
