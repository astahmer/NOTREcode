import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog's health rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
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
            '{state|map:failing=FAILING,*=recovered} {source} ×{count} since {firstAt|time} (last {lastAt|time})',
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

  { _tag: 'Internal', operation: 'health.report', reason: 'plugins report their own background failures; health.list is the exposed read' },
]
