import type { Schema } from 'effect'
import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Landing queue (`plugins/integration-queue/src/ui/landing.ts`): nothing queued, the queue still read, a ledger that
 * cannot be read, and an afternoon with two stopped lines main does not have, one line running and one waiting.
 */

const at = Date.parse('2026-12-24T12:00:00Z')

const line = (input: { readonly position: number; readonly id: string; readonly bookmark: string; readonly status: 'running' | 'queued' }) => ({
  since: '2026-12-24 12:00:00',
  sinceAt: at,
  seq: null,
  detail: null,
  lane: input.status === 'running' ? 1 : null,
  lander: input.status === 'running' ? 'builder-1' : null,
  gate: null,
  firstRed: null,
  sha: null,
  reds: [],
  by: 'lead',
  attention: null,
  ...input,
})

const afternoon = {
  entries: [
    line({ position: 1, id: 'd8162c4a9f70', bookmark: 'l-palette-scope', status: 'running' }),
    line({ position: 2, id: '4f1c9a2b7d10', bookmark: 'l-reader-fix', status: 'queued' }),
  ],
  open: [
    {
      seq: 41,
      bookmark: 'l-files-wrap',
      state: 'cancelled',
      stoppedAt: '2026-12-24 09:40:00',
      reason: 'by lead, hold: replaced by a smaller line',
      by: 'lead',
      thread: null,
      commits: [
        { sha: '580dc13054ee'.padEnd(40, '0'), title: 'feat(files): wrap long lines', carriedBy: null },
        { sha: '98440aef6251'.padEnd(40, '0'), title: 'fix(files): a wrapped line keeps its number on the first row', carriedBy: null },
      ],
    },
    {
      seq: 42,
      bookmark: 'l-reader',
      state: 'refused',
      stoppedAt: '2026-12-24 11:30:00',
      reason: 'gate=tests',
      by: 'lead',
      thread: null,
      commits: [{ sha: 'cb805a8cccda'.padEnd(40, '0'), title: 'feat(reader): folded parts open where you left them', carriedBy: 43 }],
    },
  ],
}

const answers = (operation: string, output: typeof Schema.Json.Type) => ({ operation, reply: { ok: true as const, output } })

const around = [
  answers('integrations.list', []),
  answers('landing.fleetSetup', { queue: '', ledger: '', queues: [] }),
  answers('landing.history', { rows: [], total: 0, landed: [] }),
]

export default defineScenes({
  plugin: 'integration-queue',
  scenes: [
    {
      id: 'integration-queue-empty',
      label: 'Nothing waits, runs or was lost',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [answers('landing.queue', { entries: [], open: [] }), ...around],
    },
    { id: 'integration-queue-loading', label: 'Reading the queue', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'integration-queue-error',
      label: 'The ledger cannot be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'landing.queue', reply: { ok: false, error: 'LandingQueueUnavailable: the ledger could not be read' } }, ...around],
    },
    {
      id: 'integration-queue-populated',
      label: 'Two stopped lines main does not have, one line running and one waiting',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [answers('landing.queue', afternoon), ...around],
    },
    {
      id: 'integration-queue-phone',
      label: 'The same queue on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [answers('landing.queue', afternoon), ...around],
    },
  ],
})
