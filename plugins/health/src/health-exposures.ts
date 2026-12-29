import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog's health rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'View', operation: 'health.pageStall', reason: 'Only the enabled browser recorder submits a freeze.' },
  {
    _tag: 'Tool',
    operation: 'health.pageStalls',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'reports',
          empty: 'No page freezes recorded.',
          lines: [
            '{at|time} · {durationMs} ms · {build} · {view} · {command} · {panels} panels · {actions} actions',
            '[[  {frame.script} {frame.fn} {frame.ms} ms]]',
          ],
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'health.list',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'entries',
          empty: 'healthy: no background failure recorded.',
          lines: [
            '{state|map:failing=FAILING,unconfirmed=not seen since restart,*=recovered} {source} ×{count} since {firstAt|time} (last {lastAt|time})',
            '  {problem}',
            '  fix: {hint}',
            '[[  last error: {lastError|firstLine}]]',
            '  dismiss: notre health dismiss --key "{key}"',
          ],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'health.dismiss',
    cli: { capabilities: [] },
    render: { _tag: 'Text', lines: ['{removed|yes:dismissed}{removed|no:no such entry}'] },
  },

  {
    _tag: 'Tool',
    operation: 'health.startThread',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        '{existed|yes:thread already open for it: {threadId} {title}}{existed|no:started {threadId} {title}: its message is written, not sent}',
        '{text}',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'health.threads',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'links',
          empty: 'no thread was started from a failure or a doctor check.',
          lines: ['{target}  {threadId}  {title}'],
        },
      ],
    },
  },

  { _tag: 'Internal', operation: 'health.report', reason: 'plugins report their own background failures; health.list is the exposed read' },
]
