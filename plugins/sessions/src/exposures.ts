import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s sessions rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'sessions.sources',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'sources',
          lines: [
            '{source}\t{enabled|yes:enabled}{enabled|no:disabled}\t{sessions} sessions\t{lastIndexedAt|time|default:never indexed}',
            { each: 'roots', lines: ['\t{.}'] },
            { status: '  {hint}' },
          ],
        },
      ],
    },
  },

  { _tag: 'Tool', operation: 'sessions.enable' },

  { _tag: 'Tool', operation: 'sessions.importRecent' },

  {
    _tag: 'Tool',
    operation: 'sessions.index',
    render: {
      _tag: 'Text',
      lines: [
        'scanned {scanned} · indexed {indexed} · unchanged {unchanged} · removed {removed} · unsupported {unsupported} · failed {failed|count}',
        { each: 'failed', lines: [{ status: 'failed {path}: {reason}' }] },
        { status: '{unsupported|yes:compressed Codex rollouts (.jsonl.zst) are not read; decompress them to index them.}' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'sessions.search',
    cli: { positional: ['query'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'hits',
          lines: ['{session.id}\t{session.updatedAt|time}\t{session.title}', '\t{snippet}'],
          empty:
            'no sessions matched. `notre sessions index` adds the threads and session files that changed since (a notrecode thread is searchable by its title as soon as it exists); `notre sessions sources` names what is indexed.',
        },
        { status: '{indexing|yes:an index pass is still running; results may grow.}' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'sessions.show',
    render: {
      _tag: 'Text',
      lines: [
        '{session.title}',
        '{session.id} · {session.messages} messages · {session.cwd|default:(no folder)} · {session.path|default:notrecode thread}',
        { each: 'messages', lines: ['\n[{seq}] {role}[[ · {at|time}]]\n{text}'] },
        { status: '[[more: `notre sessions show {session.id} --offset {next}`]]' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'sessions.import',
    render: {
      _tag: 'Text',
      lines: ['imported {@input.id} as thread {id}: {title}', { status: 'continue it with `notre repl --resume {id}`' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'sessions.dshList',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'sessions',
          lines: ['{thread}\t{updatedAt|time}\t{working|yes:working · }{title}', '\t{cwd|default:(no folder)}'],
          empty: 'no DSH sessions on this machine.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'sessions.dshGet',
    render: { _tag: 'Text', lines: ['{title}', '{thread} · {cwd|default:(no folder)}{working|yes: · working}', '{link}'] },
  },

  { _tag: 'Internal', operation: 'sessions.dshWatch', reason: 'subscription: the thread list’s DSH group follows it; tools call sessions.dshList' },

  {
    _tag: 'Tool',
    operation: 'sessions.settings.preview',
    render: {
      _tag: 'Text',
      lines: [
        '{source} settings: {items|count} item(s); `sessions.settings.apply` imports the new ones.',
        { each: 'items', lines: ['{status}\t{kind}\t{name}\t{summary}[[\tsecrets: {secrets|join:, }]]', { status: '{reason}' }] },
        { each: 'skipped', lines: ['skipped\t{key}\t{reason}'] },
        { each: 'files', lines: [{ status: '{path}: {status}[[ — {reason}]]' }] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'sessions.settings.apply',
    destructive: true,
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'applied',
          lines: ['{ok|yes:applied}{ok|no:failed}\t{id}[[\t{error}]]'],
          empty: 'nothing was applied.',
        },
        { each: 'skipped', lines: [{ status: 'skipped {id}: {reason}' }] },
      ],
    },
  },
]
