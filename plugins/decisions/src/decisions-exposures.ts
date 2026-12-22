import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog's decisions rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'decisions.recent',
    cli: { capabilities: [], path: ['decisions'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'entries',
          lines: ['{at|time}\t{verdict._tag}[[{verdict.reason|guard}: {verdict.reason}]]\t{operationId}\t{contribution}\t{correlationId}'],
          empty: 'no guard verdicts yet; one is recorded whenever a call is asked, deferred or denied, by any notre process on this installation.',
        },
      ],
    },
  },
]
