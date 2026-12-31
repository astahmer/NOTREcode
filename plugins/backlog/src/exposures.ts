import type { Exposure } from '@notrecode/runtime-contracts/exposure'

const backlogItemLine = 'b:{id}\t{status}\t{priority|unless:none|default:-}\t{claim.holder.id|default:-}\t{title}'

/** The harness catalog’s backlog rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'backlog.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'columns',
          lines: [
            '{name} ({id})',
            {
              each: 'items',
              where: { field: 'status', equals: '{id}' },
              lines: [
                '  b:{id}\t{priority|unless:none|default:-}\t{claim.holder.id|default:-}\t[[!{attention|unless:none}]]{attention|unless:none|missing:-}\t{title}',
              ],
              empty: '  -',
            },
          ],
        },
        { status: '{items|count} item(s); `notre backlog get <id>` shows one, `notre backlog move <id> --status <column>` moves it.' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'backlog.get',
    complete: { id: { list: 'backlog.list', rows: 'items' } },
    render: {
      _tag: 'Text',
      lines: [
        'b:{item.id}  {item.title}',
        '{item.status} · {item.priority|unless:none|default:no priority} · {item.claim.holder.id|default:unclaimed}[[ · ! {item.attention|unless:none}[[: {item.attentionNote}]]]][[ · tags {item.tags|join}]]',
        'spent {spent.costMicros|dollars} · {spent.calls} calls · {spent.tokens} tokens[[ · last: {activity|last|pick:kind} {activity|last|pick:at|time}]]',
        '[[children {children|join}]]',
        '[[\n{item.body}]]',
        { each: 'comments', lines: ['', '{author.id} · {at|time}', '{body}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'backlog.move',
    complete: { id: { list: 'backlog.list', rows: 'items' }, status: { list: 'backlog.list', rows: 'columns' } },
    render: { _tag: 'Text', lines: ['b:{id} → {status}[[ (revision {revision})]]'] },
  },

  {
    _tag: 'Tool',
    operation: 'backlog.capture',
    render: { _tag: 'Text', lines: [{ each: '', lines: ['b:{id}\t{status}\t{title}'] }] },
  },

  {
    _tag: 'Tool',
    operation: 'backlog.triage',
    complete: { ids: { list: 'backlog.list', rows: 'items' } },
    render: { _tag: 'Text', lines: [{ each: '', lines: ['b:{id}\t{outcome}\t{reason}'], empty: 'the inbox is empty' }] },
  },

  {
    _tag: 'Tool',
    operation: 'backlog.reorder',
    complete: { ids: { list: 'backlog.list', rows: 'items' }, after: { list: 'backlog.list', rows: 'items' } },
    render: { _tag: 'Text', lines: [{ each: '', lines: ['b:{id}\t{status}\t{title}'], empty: 'already in that order' }] },
  },

  {
    _tag: 'Tool',
    operation: 'backlog.sync',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [
            '{source}\timported {imported|count} · updated {updated|count} · pushed {pushed|count} · flagged {flagged|count}[[ · error: {error}]]',
            { each: 'flagged', lines: ['  b:{id}\t{reason}'] },
          ],
          empty: 'no tracker configured; add one under plugins.builtin.backlog.config.sources.',
        },
      ],
    },
  },

  { _tag: 'Tool', operation: 'backlog.create', render: { _tag: 'Text', lines: [backlogItemLine] } },

  {
    _tag: 'Tool',
    operation: 'backlog.comment',
    complete: { id: { list: 'backlog.list', rows: 'items' } },
    render: { _tag: 'Text', lines: ['commented on b:{item} as {author.id}'] },
  },

  {
    _tag: 'Tool',
    operation: 'backlog.start',
    complete: { id: { list: 'backlog.list', rows: 'items' } },
    render: {
      _tag: 'Text',
      lines: [
        'b:{item.id} {item.status}: run {runId} on thread {threadId}',
        '[[workspace {workspace}]]',
        { status: 'next: `notre runs show {runId}` (a parked run: `notre runs approve {runId}`), then `notre review list` (review: {reviewMode})' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'backlog.startSelection',
    complete: { ids: { list: 'backlog.list', rows: 'items' } },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'threads', lines: ['thread {threadId} run {runId}: {items|join}'] },
        { each: 'failed', lines: ['b:{id} did not start: {message} — {hint}'] },
        '{started|count} item(s) started, {failed|count} did not.',
        'next: `notre review list` when a run reaches review.',
      ],
    },
  },

  { _tag: 'Tool', operation: 'backlog.remove', complete: { ids: { list: 'backlog.list', rows: 'items' } } },

  { _tag: 'Internal', operation: 'backlog.watch', reason: 'subscription: the board follows it; backlog.list is the exposed read' },

  { _tag: 'Internal', operation: 'backlog.tracker.fetch', reason: 'tracker adapter seam a tracker plugin implements; backlog.sync drives it' },

  { _tag: 'Internal', operation: 'backlog.tracker.push', reason: 'tracker adapter seam a tracker plugin implements; backlog.sync drives it' },

  // `update`, `claim` and `release` answer one item, so they declare the item line and the id completion once.
  ...['backlog.update' as const, 'backlog.claim' as const, 'backlog.release' as const].map((operation): Exposure => ({
    _tag: 'Tool',
    operation,
    complete: { id: { list: 'backlog.list', rows: 'items' } },
    render: { _tag: 'Text', lines: [backlogItemLine] },
  })),

  // The three backlog mutations share one line and the `id` completion of `backlog.list`'s rows (composition wave 6c).
  ...['backlog.update', 'backlog.claim', 'backlog.release'].map((operation): Exposure => ({
    _tag: 'Tool',
    operation,
    complete: { id: { list: 'backlog.list', rows: 'items' } },
    render: { _tag: 'Text', lines: [backlogItemLine] },
  })),
]
