import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The database sizes of Settings › Backup (`src/ui/database-sizes-view.ts`): nothing measured yet, a read that failed, and
 * a real installation's tables, at the desk and on a phone.
 */

const mib = 1024 ** 2
const at = 1_796_490_000_000
const day = 86_400_000

const table = (name: string, rows: number, size: number, perDay: number, indexes: ReadonlyArray<{ readonly name: string; readonly size: number }> = []) => ({
  name,
  rows,
  bytes: Math.round(size * mib),
  indexBytes: indexes.reduce((sum, index) => sum + Math.round(index.size * mib), 0),
  bytesPerDay: Math.round(perDay * mib),
  indexes: indexes.map(index => ({ name: index.name, bytes: Math.round(index.size * mib) })),
})

const measured = {
  measuredAt: at - 5 * 3_600_000,
  since: at - 29 * day,
  fileBytes: 1_890 * mib,
  freeBytes: 310 * mib,
  tables: [
    table('run_events', 2_418_332, 640, 14.2, [
      { name: 'run_events_by_run_and_sequence', size: 118 },
      { name: 'run_events_by_kind', size: 74 },
    ]),
    table('messages', 188_204, 312, 5.1, [{ name: 'messages_by_thread', size: 21 }]),
    table('thread_search_index_segments', 94_118, 171, -3.4),
    table('tool_call_payloads_archived_by_housekeeping', 41_027, 92, 0.8, [{ name: 'tool_call_payloads_archived_by_housekeeping_by_run', size: 6.5 }]),
    table('usage_turns', 60_412, 18, 0.3, [{ name: 'usage_turns_by_day', size: 4 }]),
    table('drafts', 1, 0.004, 0),
  ],
}

const sizes = (output: typeof measured) => [{ operation: 'installation.databaseSizes', reply: { ok: true as const, output } }]

export default defineScenes({
  plugin: 'backup',
  scenes: [
    {
      id: 'backup-empty',
      label: 'No backup measured the database yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'installation.databaseSizes',
          reply: {
            ok: true,
            output: {
              measuredAt: null,
              since: null,
              fileBytes: null,
              freeBytes: null,
              tables: [],
              next: 'Not measured yet: the next automatic backup does it. `notre backup recent --max-age-hours 1` takes one now, unless the newest is under an hour old.',
            },
          },
        },
      ],
    },
    { id: 'backup-loading', label: 'Reading the last measurement', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'backup-error',
      label: 'The last measurement could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'installation.databaseSizes', reply: { ok: false, error: 'BackupFailed: the measurements could not be read' } }],
    },
    { id: 'backup-populated', label: 'Which table takes the space, largest first', state: 'populated', viewport: 'desktop', fixtures: sizes(measured) },
    { id: 'backup-phone', label: 'The same tables on a phone', state: 'phone', viewport: 'phone', fixtures: sizes(measured) },
  ],
})
