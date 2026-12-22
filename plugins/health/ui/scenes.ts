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
  readonly state: 'failing' | 'recovered'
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
  lastAt: now - 60_000,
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

const list = (entries: ReadonlyArray<ReturnType<typeof failure>>) => ({ ok: true as const, output: { entries } })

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
      id: 'health-phone',
      label: 'Background failures on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'health.list', reply: list([usage, inbox]) },
        { operation: 'tui.pair', reply: lease },
      ],
    },
  ],
})
