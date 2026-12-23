import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { RunSummary } from '../src/contracts.ts'

/**
 * The Runs panel's scenes (`plugins/runs/src/ui/runs.ts`, owner round 29 item 8): no run yet, the read in flight, a read
 * that failed, and a working day's runs — two running (one nothing moved for a while), one waiting for approval, one
 * failed with a multi-line error, the rest completed — named by the threads they drive (`threads.list`).
 *
 * Ages read against the browser's clock, so a capture's "2h ago" moves with the day it was taken; the order, the names,
 * the states and the error line do not.
 */

/** 2026-12-05T17:00:00Z: the afternoon these runs ran. */
const at = 1_796_490_000_000
const minute = 60_000

const run = (runId: string, over: Partial<RunSummary>): RunSummary => ({
  runId,
  kind: 'agent.turn',
  threadId: null,
  state: 'completed',
  reason: null,
  pendingApproval: null,
  pendingWait: null,
  createdAt: at - 10 * minute,
  updatedAt: at - 8 * minute,
  ...over,
})

/** One row of `threads.list`. */
const thread = (id: string, title: string) => ({
  id,
  title,
  project: '/Users/me/dev/notrecode',
  createdBy: { id: 'local', kind: 'human' as const, installation: null },
  createdAt: at - 400 * minute,
  updatedAt: at,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const threads = [
  thread('th-login', 'Fix the flaky login test'),
  thread('th-dweb', 'dogfood d-web: what colour is the focus ring'),
  thread('th-gq56', 'gq56 health hint width'),
  thread('th-land', 'Land the round-28 integrated line'),
]

const day: ReadonlyArray<RunSummary> = [
  run('3b6d30d8-e9a6-4d4f-9704-bf0389a7dca0', { threadId: 'th-login', state: 'running', createdAt: at - 6 * minute, updatedAt: at - minute }),
  run('faad3d2e-eb7a-4e22-b801-29e5bfb6da1c', {
    threadId: 'th-dweb',
    kind: 'agent.external.vibe',
    state: 'running',
    createdAt: at - 52 * minute,
    updatedAt: at - 41 * minute,
  }),
  run('integration:8737c177-5dc9-4b40-bde8-724a5563bf87:1', {
    threadId: 'th-land',
    kind: 'integrations.batch',
    state: 'waitingApproval',
    pendingApproval: { key: 'land-push', reason: 'push to main@origin' },
    createdAt: at - 30 * minute,
    updatedAt: at - 12 * minute,
  }),
  run('c41f0e92-7a1d-4c55-9a0e-58d2b6f1a7c3', {
    threadId: 'th-gq56',
    state: 'failed',
    reason: 'ProviderError: 529 overloaded — the model provider is at capacity\n    at retry (agent-loop.ts:88)',
    createdAt: at - 95 * minute,
    updatedAt: at - 93 * minute,
  }),
  run('9e2b77c1-0d43-4f8e-b1c2-6a7d5e3f2b10', { threadId: 'th-login', createdAt: at - 140 * minute, updatedAt: at - 133 * minute }),
  run('watchtower-weekly:2026-12-05', { kind: 'watchtower.weekly', createdAt: at - 300 * minute, updatedAt: at - 297 * minute }),
  run('5d8a1e44-2b6c-4a90-8f17-3c9e0d2a6b58', {
    threadId: 'th-dweb',
    kind: 'agent.external.vibe',
    state: 'cancelled',
    createdAt: at - 360 * minute,
    updatedAt: at - 352 * minute,
  }),
]

const titles = { operation: 'threads.list', reply: { ok: true as const, output: { threads, next: null, empty: [] } } }

export default defineScenes({
  plugin: 'runs',
  scenes: [
    {
      id: 'runs-empty',
      label: 'No run recorded yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'runs.list', reply: { ok: true, output: [] } }],
    },
    { id: 'runs-loading', label: 'Reading the runs', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'runs-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'runs.list', reply: { ok: false, error: 'RunStoreError: database is locked — check the SQLite file' } }],
    },
    {
      id: 'runs-populated',
      label: 'An afternoon: two running (one quiet for 40 minutes), one waiting for approval, one failed, three done',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'runs.list', reply: { ok: true, output: [...day] } }, titles],
    },
    {
      id: 'runs-phone',
      label: 'The same afternoon on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'runs.list', reply: { ok: true, output: [...day] } }, titles],
    },
  ],
})
