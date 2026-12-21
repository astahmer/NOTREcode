import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { LandingProject, LandingRow, LandingState } from '../src/contracts.ts'
import { LandingModel } from '../src/landing-model.ts'

/**
 * The Workspaces landing board's scenes (`plugins/workspace/src/ui/workspaces.ts`, owner round 50): no workspace yet,
 * the first read in flight, a read that failed, and the board a person meets — two projects, one waiting on the person,
 * ready, blocked and stale rows, one with nothing to land. Each answers `workspaces.landing` with the output it sends.
 */

const now = 1_766_000_000_000
const hour = 3_600_000

const row = (thread: string, title: string, state: LandingState, extra: Partial<LandingRow> = {}): LandingRow => ({
  thread,
  title,
  workspace: `thread-${thread}`,
  path: `/home/dev/notrecode-threads/thread-${thread}`,
  base: 'main',
  pending: state === 'clean' ? 0 : 2,
  behind: 0,
  state,
  reason: '',
  changedAt: now - hour,
  ...extra,
})

const project = (path: string, rows: ReadonlyArray<LandingRow>): LandingProject => ({
  project: path,
  name: path.split('/').at(-1) ?? path,
  counts: LandingModel.counts(rows),
  autoLand: false,
  rows: [...rows],
})

const projects: ReadonlyArray<LandingProject> = [
  project('/home/dev/notrecode', [
    row('ask1', 'Rename the queue panel', 'needs-you', { reason: 'Waiting for your answer', pending: 1 }),
    row('rdy1', 'Add the landing board to Workspaces', 'ready', { behind: 3 }),
    row('rdy2', 'Fix the login redirect after sign-in', 'ready', { pending: 1 }),
    row('cfl1', 'Split the settings search', 'blocked', { reason: '1 conflicted revision against main', behind: 6 }),
    row('old1', 'Theme tokens audit', 'stale', { reason: 'No change in 9 days; main moved 40 ahead', behind: 40, changedAt: now - 9 * 24 * hour }),
    row('cln1', 'Settings search experiment', 'clean', { changedAt: null }),
  ]),
  project('/home/dev/dshfiles', [
    row('rdy3', 'Port the Usage page', 'ready'),
    row('wrk1', 'Bundle size report', 'blocked', { reason: 'The agent is still working' }),
  ]),
]

const board = (list: ReadonlyArray<LandingProject>) => ({ ok: true as const, output: { projects: list, activity: 'known' } })

export default defineScenes({
  plugin: 'workspace',
  scenes: [
    {
      id: 'workspace-empty',
      label: 'No thread workspace yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'workspaces.landing', reply: board([]) }],
    },
    { id: 'workspace-loading', label: 'Reading the workspaces', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'workspace-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'workspaces.landing', reply: { ok: false, error: 'WorkspaceStorageFailure: database is locked — check the SQLite file' } }],
    },
    {
      id: 'workspace-populated',
      label: 'Two projects with what needs you, what is ready, blocked or stale',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'workspaces.landing', reply: board(projects) }],
    },
    {
      id: 'workspace-phone',
      label: 'The landing board on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'workspaces.landing', reply: board(projects) }],
    },
  ],
})
