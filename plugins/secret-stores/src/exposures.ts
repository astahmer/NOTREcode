import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s secret-stores rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'secrets.backends',
    render: {
      _tag: 'Text',
      lines: [
        // The id column keeps one literal space after its padding: `pad` stops at the column, so a 14-character backend
        // (`secret-service`) would otherwise run into the writes cell and read `secret-serviceyes`.
        'BACKEND       WRITES  STATE    WHERE',
        {
          each: 'backends',
          lines: ['{id|pad:13} {writable|yes:yes|default:-|pad:8}{state|pad:9}{location}', '[[  next: {next}]]'],
        },
        '',
        'a new secret is written to {writeTo|default:nothing: no store takes a write}',
      ],
    },
  },
]
