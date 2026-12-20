import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s watchtower rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'watchtower.sources',
    render: {
      _tag: 'Table',
      rows: '',
      columns: [
        { label: 'SOURCE', value: '{source.id}' },
        { label: 'NAME', value: '{source.name}' },
        { label: 'COHORT', value: '{source.cohort|default:default}' },
        { label: 'LAST SCAN', value: '{lastScanAt|time|head:10|default:never}' },
        { label: 'HEAD', value: '{lastHead|head:12|default:none}' },
      ],
      empty: 'no watched projects; next: notre watchtower scan --offline',
    },
  },

  {
    _tag: 'Tool',
    operation: 'watchtower.scan',
    cli: { capabilities: ['watchtower', 'models'], flags: { sources: 'source' } },
    render: {
      _tag: 'Text',
      lines: [
        'scan {scanId}',
        {
          each: 'sources',
          lines: [
            '{sourceId}\t{head|head:12|default:no git head}\t{commits|count} new commit(s)\t+{featuresAdded|count}/-{featuresRemoved|count} features\t{signalCount} signals',
            { each: 'featuresAdded', lines: ['  + {.}'] },
            { each: 'featuresRemoved', lines: ['  - {.}'] },
          ],
        },
        { each: 'sources', lines: [{ each: 'warnings', lines: [{ status: '{sourceId}: {.}' }] }] },
      ],
    },
  },

  { _tag: 'Tool', operation: 'watchtower.featuremap' },

  {
    _tag: 'Internal',
    operation: 'watchtower.watch',
    reason: 'subscription: a live view follows it to read watchtower.diff again; watchtower.diff is the exposed read',
  },

  {
    _tag: 'Tool',
    operation: 'watchtower.report',
    cli: { capabilities: ['watchtower'], flags: { writeTo: 'write' } },
    render: {
      _tag: 'Text',
      lines: [
        { when: '{written|missing:1}', lines: ['{markdown|chomp}'] },
        '{written}',
        { status: 'report {reportId} recorded; `notre watchtower diff` compares the next scans against it.' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'watchtower.diff',
    cli: { capabilities: ['watchtower'] },
    render: {
      _tag: 'Text',
      lines: [
        '{sinceReportId|missing:no report recorded yet: everything scanned counts as new.}[[since report {sinceReportId}]]',
        {
          each: 'sources',
          lines: [
            '{sourceId}\t{commits|count} commit(s)\t+{featuresAdded|count}/-{featuresRemoved|count} features',
            { each: 'commits', take: 5, lines: ['  {hash|head:12} {subject}'] },
          ],
        },
        { each: 'statusChanges', lines: ['{featureId}\t{projectId}\t{before} → {after}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'watchtower.runs',
    cli: { capabilities: ['watchtower'] },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'STARTED', value: '{startedAt|time}' },
        { label: 'FINISHED', value: '{finishedAt|time|default:still running}' },
        { label: 'SOURCES', value: '{sourcesScanned}' },
        { label: 'NEW', value: '{newItems}' },
        { label: 'ERROR', value: '{error|firstLine|brief:60|default:}' },
      ],
      empty: 'no run recorded yet; `notre watchtower scan` scans now, and an installation with the weekly schedule enabled records one per firing.',
    },
  },
]
