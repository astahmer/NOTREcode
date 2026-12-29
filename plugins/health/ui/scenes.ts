import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Health island's scenes (`src/ui/health.ts`, plans/sandbox.md chunk A): each state
 * a person can meet — nothing failing, the read still in flight, the read failed, and real background failures — as the
 * outputs `health.list` and `installation.doctor` send. A scene answers an operation with those outputs, so the `.effect`
 * tests, the browser showcase and the screenshot runner all render the same values through the real component.
 *
 * A moment in a capture never moves: the fixtures were written against one fixed clock. `health-loading` declares no
 * fixture on purpose — its read never settles, which is what the loading scene shows. `health-phone` draws the populated
 * scene at 390 px.
 */

const now = 1_796_490_000_000

const failure = (input: {
  readonly key: string
  readonly source: string
  readonly problem: string
  readonly hint: string
  readonly state: 'failing' | 'unconfirmed' | 'recovered'
  readonly count: number
  readonly notifiedAt: number | null
  readonly lastError: string | null
}) => ({
  key: input.key,
  source: input.source,
  problem: input.problem,
  hint: input.hint,
  state: input.state,
  count: input.count,
  firstAt: now - 86_400_000,
  lastAt: now - (input.state === 'unconfirmed' ? 86_400_000 : 60_000),
  lastError: input.lastError,
  notifiedAt: input.notifiedAt,
})

const usage = failure({
  key: 'usage.record|the usage write failed',
  source: 'usage.record',
  problem: 'the usage write failed',
  hint: 'Check that the SQLite database under NOTRECODE_HOME is writable, then retry.',
  state: 'failing',
  count: 3,
  notifiedAt: now - 86_000_000,
  lastError: 'SqlError: database is locked',
})

const inbox = failure({
  key: 'inbox.observer|the observer threw',
  source: 'inbox.observer',
  problem: 'the observer threw',
  hint: 'Run `notre doctor` for the check that failed, then retry the delivery from Settings › Health.',
  state: 'recovered',
  count: 1,
  notifiedAt: null,
  lastError: null,
})

// The doctor's report in the shape `installation.doctor` sends: the kernel decodes it against that operation's Schema.
const doctor = {
  worst: 'warn',
  findings: [
    { check: 'home', status: 'ok', summary: 'the home directory is writable', hint: null },
    { check: 'database', status: 'warn', summary: 'the database is 1 800 MB', hint: 'Run `notre installation backup`, then prune settled runs.' },
    { check: 'trust', status: 'skipped', summary: 'the project is not trusted', hint: null },
  ],
}

// The cache warning of the Usage plugin, with the text its alert gives: invented figures and thread titles.
const cacheFell = failure({
  key: 'usage.cache|The cache hit of example-ai/atlas-1 fell',
  source: 'usage.cache',
  problem: 'The cache hit of example-ai/atlas-1 fell',
  hint: 'Open Usage and look at "Cache hit ratio" and "Cache misses". Change "Cache alert" in Settings, under Usage, to move or stop this warning.',
  state: 'failing',
  count: 1,
  notifiedAt: now - 60_000,
  lastError:
    '76.4% of the prompt came from the cache on 23 Dec (UTC), 90.5% is usual (compared with example-ai/atlas-0, the model used before it). Largest cause: cache expired. Most affected: "Refactor the billing tables", "Draft the release notes".',
})

/** Five current failures, one last seen before restart and twenty-one recoveries. */
const busyTrace = [
  'SqlError: database is locked',
  '    at Statement.run (db/statement.ts:41:9)',
  '    at UsageStore.write (usage/store.ts:118:7)',
  '    at async recordUsage (usage/record.ts:64:5)',
  '    at async flushBatch (usage/batch.ts:27:3)',
  '    at async Scheduler.tick (runtime/scheduler.ts:203:11)',
  '    at async main (cli/main.ts:12:3)',
].join('\n')

const failingMany = [
  failure({
    key: 'usage.record|the usage write failed',
    source: 'usage.record',
    problem: 'the usage write failed',
    hint: 'Check that the SQLite database under NOTRECODE_HOME is writable, then retry.',
    state: 'failing',
    count: 3,
    notifiedAt: now - 86_000_000,
    lastError: busyTrace,
  }),
  failure({
    key: 'inbox.observer|the observer threw',
    source: 'inbox.observer',
    problem: 'the observer threw',
    hint: 'Run `notre doctor` for the check that failed, then retry the delivery from Settings › Health.',
    state: 'failing',
    count: 2,
    notifiedAt: now - 3_600_000,
    lastError: 'TypeError: observer.handle is not a function',
  }),
  failure({
    key: 'trace.export|the trace export was refused',
    source: 'trace.export',
    problem: 'the trace export was refused',
    hint: 'Check the collector address in the tracing settings, then retry.',
    state: 'unconfirmed',
    count: 5,
    notifiedAt: now - 7_200_000,
    lastError: 'HttpError: 503 Service Unavailable',
  }),
  failure({
    key: 'delivery.send|the delivery timed out',
    source: 'delivery.send',
    problem: 'the delivery timed out',
    hint: 'Retry the delivery from Settings › Health.',
    state: 'failing',
    count: 2,
    notifiedAt: null,
    lastError: 'TimeoutError: no answer in 30 s',
  }),
  failure({
    key: 'index.refresh|the index refresh failed',
    source: 'index.refresh',
    problem: 'the index refresh failed',
    hint: 'Run `notre doctor` for the check that failed, then retry the refresh.',
    state: 'failing',
    count: 1,
    notifiedAt: null,
    lastError: 'Error: index file is missing',
  }),
  failure({
    key: 'backup.write|the backup write failed',
    source: 'backup.write',
    problem: 'the backup write failed',
    hint: 'Run `notre installation backup`, then retry.',
    state: 'failing',
    count: 4,
    notifiedAt: now - 1_800_000,
    lastError: 'ENOSPC: no space left on the backup volume',
  }),
]

const recoveredMany = Array.from({ length: 21 }, (_, index) =>
  failure({
    key: `job.run|the check ${index + 1} timed out`,
    source: 'job.run',
    problem: `the check ${index + 1} timed out`,
    hint: 'Run `notre doctor` for the check that failed, then retry the delivery from Settings › Health.',
    state: 'recovered',
    count: 1 + (index % 3),
    notifiedAt: null,
    lastError: null,
  }),
)

// Six warnings and seventeen passed checks, in the order the doctor found them: the report a busy installation shows.
const busyDoctor = {
  worst: 'warn',
  findings: [
    { check: 'backup', status: 'warn', summary: 'the last backup is 9 days old', hint: 'Run `notre installation backup`, then prune settled runs.' },
    { check: 'database', status: 'warn', summary: 'the database is 1 800 MB', hint: 'Run `notre installation backup`, then prune settled runs.' },
    { check: 'disk', status: 'warn', summary: 'the disk has 4 GB free', hint: 'Free space on the NOTRECODE_HOME volume, then re-check.' },
    { check: 'queue', status: 'warn', summary: 'two landing runs waited over an hour', hint: 'Run `notre landing queue`, then cancel the stale run.' },
    { check: 'accounts', status: 'warn', summary: 'a provider key expires in 3 days', hint: 'Run `notre accounts list`, then sign in again.' },
    { check: 'trust', status: 'warn', summary: 'the project trust file was edited by hand', hint: null },
    { check: 'home', status: 'ok', summary: 'the home directory is writable', hint: null },
    { check: 'config', status: 'ok', summary: 'the configuration parses', hint: null },
    { check: 'git', status: 'ok', summary: 'git is on the path', hint: null },
    { check: 'jj', status: 'ok', summary: 'jj is on the path', hint: null },
    { check: 'node', status: 'ok', summary: 'the Node version matches .node-version', hint: null },
    { check: 'cache', status: 'ok', summary: 'the cache folder is writable', hint: null },
    { check: 'tracing', status: 'ok', summary: 'the trace exporter is configured', hint: null },
    { check: 'otlp', status: 'ok', summary: 'the collector answers', hint: null },
    { check: 'plugins', status: 'ok', summary: 'every enabled plugin loads', hint: null },
    { check: 'workspaces', status: 'ok', summary: 'every workspace points at a checkout', hint: null },
    { check: 'threads', status: 'ok', summary: 'the thread store opens', hint: null },
    { check: 'runs', status: 'ok', summary: 'the run store opens', hint: null },
    { check: 'usage', status: 'ok', summary: 'the usage store opens', hint: null },
    { check: 'network', status: 'ok', summary: 'the network answers', hint: null },
    { check: 'keys', status: 'ok', summary: 'the keys store opens', hint: null },
    { check: 'locks', status: 'ok', summary: 'no stale lock file is left', hint: null },
    { check: 'clock', status: 'ok', summary: 'the clock is in step', hint: null },
  ],
}

const list = (entries: ReadonlyArray<ReturnType<typeof failure>>) => ({ ok: true as const, output: { entries } })

/** A thread that is still open for a row: the link `health.threads` lists for the row's target. */
const openThread = (key: string) => ({ target: `row:${key}`, threadId: '7f3c2a10-0000-4000-8000-000000000001', title: 'The usage write failed' })

/**
 * The terminal pairs itself on connect, so every scene answers that lease too, with a fixed id: the frame masks the id
 * of a lease, and a capture that showed a random one could never be reproduced.
 */
const lease = {
  ok: true as const,
  output: { _tag: 'Opened' as const, pairing: '11111111-2222-3333-4444-555555555555', expiresAt: now + 300_000, participant: 'owner' },
}

export default defineScenes({
  plugin: 'health',
  scenes: [
    {
      id: 'health-empty',
      label: 'No background failure',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'health.list', reply: list([]) },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'health-loading',
      label: 'Reading the background failures',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [{ operation: 'tui.pair', reply: lease }],
    },
    {
      id: 'health-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'health.list', reply: { ok: false, error: 'HealthStoreError: database is locked — check the SQLite file' } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'health-populated',
      label: 'Background failures, one of them recovered',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'health.list', reply: list([usage, inbox]) },
        { operation: 'installation.doctor', reply: { ok: true, output: doctor } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'health-populated-doctor',
      label: 'What Run doctor found, worst first',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'health.list', reply: list([usage, inbox]) },
        { operation: 'installation.doctor', reply: { ok: true, output: doctor } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'health-many',
      label: 'Twenty-seven background failures, with Run doctor pressed',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'health.list', reply: list([...failingMany, ...recoveredMany]) },
        { operation: 'installation.doctor', reply: { ok: true, output: busyDoctor } },
        // The first failing row already has its thread open: its button says Open thread, the others say Start a thread.
        { operation: 'health.threads', reply: { ok: true, output: { available: true, links: [openThread(failingMany[0]?.key ?? '')] } } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'health-phone',
      label: 'Background failures on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'health.list', reply: list([usage, inbox]) },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'health-cache-alert',
      label: 'A model’s cache hit fell: the warning names the day, the hit, the cause and the threads',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'health.list', reply: list([cacheFell]) },
        { operation: 'installation.doctor', reply: { ok: true, output: doctor } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'health-cache-alert-phone',
      label: 'A model’s cache hit fell, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'health.list', reply: list([cacheFell]) },
        { operation: 'tui.pair', reply: lease },
      ],
    },
  ],
})
