import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { StatusRow, StatusRows } from '@notrecode/runtime-contracts/status-items'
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

/**
 * The status bar's "N at work" list (`runsStatusItem.rows`, `threads.atWork`): one thread, an ordinary five, and forty.
 */
const claude = { model: 'claude-code/opus', account: 'Claude work' }
const codex = { model: 'codex/gpt', account: 'Codex' }
const vibe = { model: 'vibe/devstral', account: 'Vibe' }

const row = (id: string, title: string, state: StatusRow['state'], detail: string, minutes: number, over: Partial<StatusRow> = {}): StatusRow => ({
  id,
  title,
  detail,
  at: null,
  since: at - minutes * minute,
  state,
  ...claude,
  depth: 0,
  parent: '',
  command: { command: 'page.thread.open', input: { threadId: id, title } },
  ...over,
})

const lead = 'Land the round-28 line'

const oneRow = [row('w-1', 'Fix the flaky login test', 'working', 'Editing files', 4)]

const fiveRows = [
  row('a-1', 'Rename the billing table', 'asks', 'Asks to run a command', 6, codex),
  row('w-1', lead, 'working', 'Reading files', 2),
  row('w-2', 'Check the phone layout of the thread list', 'working', 'Thinking', 3, { depth: 1, parent: lead, ...vibe }),
  row('w-3', 'Fix the flaky login test', 'working', 'Editing files', 14),
  row('p-1', 'Compare the three queue designs', 'waiting', 'Waits for 2 background jobs', 38, codex),
]

const topics = [
  'Speed up the first page load',
  'Move the settings search into the palette',
  'Read the crash report from build 412',
  'Write the release notes for December',
  'Trim the web bundle under its budget',
  'Keep drafts when the server restarts',
  'Show who is typing in a shared thread',
  'Explain the memory growth on the build machine',
  'Port the diff viewer keyboard shortcuts',
  'Make the calendar sync survive a lost connection and a second sign-in',
]
const topic = (index: number) => topics[index % topics.length] ?? ''
const agents = [claude, codex, vibe]
const many = (options: {
  readonly prefix: string
  readonly count: number
  readonly state: StatusRow['state']
  readonly from: number
  readonly details: ReadonlyArray<string>
}) =>
  Array.from({ length: options.count }, (_, index) =>
    row(
      `${options.prefix}-${index}`,
      topic(options.from + index),
      options.state,
      options.details[index % options.details.length] ?? '',
      3 + index * 7,
      agents[index % agents.length],
    ),
  )

const fortyRows = [
  ...fiveRows,
  ...many({ prefix: 'more-w', count: 7, state: 'working', from: 0, details: ['Running a command', 'Thinking', 'Searching', 'Editing files'] }),
  ...many({ prefix: 'more-l', count: 6, state: 'inLine', from: 7, details: ['Next to start', '1 ahead', '2 ahead', '3 ahead', '4 ahead', '5 ahead'] }),
  row('q-1', 'Rebuild the search index', 'waiting', 'Quota spent, resumes', 51, { at: at + 95 * minute }),
  ...many({
    prefix: 'more-p',
    count: 18,
    state: 'waiting',
    from: 3,
    details: ['Waits for its subagents', 'Waits for: Run the unit tests', 'Waits for a background job', 'Until PR acme/app#12 merged'],
  }),
]

const loose = ['Weekly digest', 'Backup', 'Index the docs'].map((title, index) =>
  row(`run-${index}`, title, 'working', 'Running', 1 + index, {
    model: '',
    account: '',
    command: { command: 'page.panel.open', input: { kind: 'runs', params: { runId: `run-${index}` } } },
  }),
)

const listOf = (rows: ReadonlyArray<StatusRow>, outside: ReadonlyArray<StatusRow> = []): StatusRows => ({
  groups: [
    ...(
      [
        ['asks', 'Needs you'],
        ['working', 'Working'],
        ['inLine', 'In line'],
        ['waiting', 'Waiting'],
      ] as const
    ).map(([id, title]) => ({ id, title, folded: false, rows: rows.filter(each => each.state === id) })),
    { id: 'loose', title: 'Not in a thread', folded: true, rows: outside },
  ].filter(group => group.rows.length > 0),
})

/** The bar's own answer beside the list's: the counts its chip says. */
const chip = (rows: ReadonlyArray<StatusRow>) => {
  const working = rows.filter(each => each.state === 'working').length
  const inLine = rows.filter(each => each.state === 'inLine').length
  return {
    operation: 'runs.statusLines',
    reply: {
      ok: true as const,
      output: { lines: rows.map(each => each.title), count: rows.length, ...(working === 0 ? {} : { working }), ...(inLine === 0 ? {} : { inLine }) },
    },
  }
}

const atWork = (rows: ReadonlyArray<StatusRow>, outside?: ReadonlyArray<StatusRow>) => [
  chip(rows),
  { operation: 'threads.atWork', reply: { ok: true as const, output: listOf(rows, outside) } },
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
    { id: 'runs-at-work-one', label: 'The status bar list: one thread works', state: 'populated', viewport: 'desktop', fixtures: atWork(oneRow) },
    {
      id: 'runs-at-work-five',
      label: 'The status bar list: one asks, three work (one a subagent), one waits',
      state: 'populated',
      viewport: 'desktop',
      fixtures: atWork(fiveRows),
    },
    { id: 'runs-at-work-forty', label: 'The status bar list: forty rows', state: 'populated', viewport: 'desktop', fixtures: atWork(fortyRows, loose) },
    {
      id: 'runs-at-work-error',
      label: 'The status bar list could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [chip(oneRow), { operation: 'threads.atWork', reply: { ok: false, error: 'database is locked' } }],
    },
  ],
})
