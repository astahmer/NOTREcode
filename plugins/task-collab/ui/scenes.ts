import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { Task, TaskDetail } from '../src/contracts.ts'

/**
 * The Tasks panel's scenes (`plugins/task-collab/src/ui/tasks.ts`): nothing published, the read in flight, a read that
 * failed, and three tasks in three states with the first one's contributions and verification. A scene answers
 * `tasks.list` and `tasks.get` with the outputs they send. `tasks-loading` declares no fixture on purpose: its read
 * never settles. The fixtures were written against one fixed clock, so a capture never moves.
 */

const now = 1_766_000_000_000
const hour = 3_600_000

const task = (input: {
  readonly id: string
  readonly title: string
  readonly state: Task['state']
  readonly activeContributors: number
  readonly contributions: number
  readonly lastVerification: Task['lastVerification']
}): Task => ({
  id: input.id,
  title: input.title,
  pool: ['agent:alpha', 'agent:beta'],
  verification: { _tag: 'Command', command: 'pnpm test' },
  maxContributors: 4,
  doneWhen: 'review',
  state: input.state,
  publishedBy: { id: 'alice', kind: 'person' },
  publishedAt: now - 3 * hour,
  completedAt: input.state === 'completed' ? now - hour : null,
  activeContributors: input.activeContributors,
  contributions: input.contributions,
  lastVerification: input.lastVerification,
})

const opened = task({
  id: 'k3f9',
  title: 'Port the release notes generator',
  state: 'open',
  activeContributors: 2,
  contributions: 1,
  lastVerification: 'failed',
})

const rows: ReadonlyArray<Task> = [
  opened,
  task({ id: 'p7q2', title: 'Cover the receipt signature check', state: 'verifying', activeContributors: 1, contributions: 2, lastVerification: null }),
  task({ id: 'z1m8', title: 'Rename the pool setting', state: 'completed', activeContributors: 0, contributions: 3, lastVerification: 'passed' }),
]

const receipt = (input: { readonly id: string; readonly kind: 'contribution' | 'verification'; readonly text: string; readonly verified: boolean }) => ({
  id: input.id,
  task: 'k3f9',
  kind: input.kind,
  subject: input.id,
  participant: { id: 'agent:alpha', kind: 'agent' },
  text: input.text,
  at: now - 2 * hour,
  signer: 'installation:4f2a',
  signature: 'c2lnbmF0dXJl',
  verified: input.verified,
})

const detail: TaskDetail = {
  task: opened,
  contributors: [
    { task: 'k3f9', participant: { id: 'agent:alpha', kind: 'agent' }, claimedAt: now - 2 * hour, until: now + hour },
    { task: 'k3f9', participant: { id: 'agent:beta', kind: 'agent' }, claimedAt: now - hour, until: now + 2 * hour },
  ],
  contributions: [
    {
      id: 'c1',
      task: 'k3f9',
      participant: { id: 'agent:alpha', kind: 'agent' },
      summary: 'Moved the generator into the changelog plugin',
      ref: null,
      at: now - 2 * hour,
      receipt: receipt({ id: 'c1', kind: 'contribution', text: 'Moved the generator into the changelog plugin', verified: true }),
    },
  ],
  verifications: [
    {
      id: 'v1',
      task: 'k3f9',
      attempt: 1,
      passed: false,
      output: '1 failed',
      thread: null,
      at: now - hour,
      receipt: receipt({ id: 'v1', kind: 'verification', text: 'failed', verified: true }),
    },
  ],
}

const listed = (each: ReadonlyArray<Task>) => ({ ok: true as const, output: each })

export default defineScenes({
  plugin: 'task-collab',
  scenes: [
    { id: 'task-collab-empty', label: 'No task published', state: 'empty', viewport: 'desktop', fixtures: [{ operation: 'tasks.list', reply: listed([]) }] },
    { id: 'task-collab-loading', label: 'Reading the published tasks', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'task-collab-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'tasks.list', reply: { ok: false, error: 'TaskFailure: database is locked — retry' } }],
    },
    {
      id: 'task-collab-populated',
      label: 'Three tasks — open, verifying, completed — with the first one’s contributions',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'tasks.list', reply: listed(rows) },
        { operation: 'tasks.get', reply: { ok: true, output: detail } },
      ],
    },
    {
      id: 'task-collab-phone',
      label: 'The published tasks on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'tasks.list', reply: listed(rows) },
        { operation: 'tasks.get', reply: { ok: true, output: detail } },
      ],
    },
  ],
})
