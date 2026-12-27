import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { LandingProject, LandingRow, LandingState } from '../src/contracts.ts'
import { LandingModel } from '../src/landing-model.ts'
import type { PullRequestListItem } from '../src/vcs-source-contracts.ts'

/**
 * The Workspaces landing board's scenes (`plugins/workspace/src/ui/workspaces.ts`, owner round 50): no workspace yet,
 * the first read in flight, a read that failed, and the board a person meets — two projects, one waiting on the person,
 * ready, blocked and stale rows, one with nothing to land. Each answers `workspaces.landing` with the output it sends.
 * Then the Pull requests page (`src/ui/pull-requests.ts`): its list, the GitHub plugin off, a sign-in to make, none open.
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
    row('unk1', 'Import the old themes', 'blocked', { reason: LandingModel.unread, pending: null, behind: null, changedAt: null }),
  ]),
]

const board = (list: ReadonlyArray<LandingProject>) => ({ ok: true as const, output: { projects: list, activity: 'known' } })

const pull = (number: number, title: string, author: string, extra: Partial<PullRequestListItem> = {}): PullRequestListItem => ({
  number,
  title,
  url: `https://github.com/acme/storefront/pull/${number}`,
  state: 'open',
  draft: false,
  author,
  headName: `change-${number}`,
  review: null,
  updatedAt: now - number * 60_000,
  ...extra,
})

const pulls = [
  pull(148, 'Keep the cart after a sign-in', 'mona', { review: 'review-required', headName: 'cart/keep-after-sign-in' }),
  pull(146, 'Show the delivery date on the order page, with the time zone of the shop and not of the visitor', 'octocat', { review: 'approved' }),
  pull(141, 'Checkout: one address form', 'hubot', { review: 'changes-requested' }),
  pull(139, 'Try the new search index', 'mona', { draft: true }),
  pull(132, 'Update the payment library', 'dependabot'),
]

const server = {
  operation: 'runtime.info',
  reply: {
    ok: true as const,
    output: {
      profile: 'server',
      home: '/home/dev/.notrecode',
      project: '/home/dev/storefront',
      participant: { id: 'local', kind: 'human' },
      sqlite: '/home/dev/.notrecode/notrecode.sqlite',
      plugins: { load: 'watch', sources: [], builtin: ['workspace', 'workstream-github'] },
      approvals: 'ask',
      trust: null,
      bootMillis: 420,
      server: { url: 'http://127.0.0.1:7340', wsUrl: 'ws://127.0.0.1:7340' },
      uptime: { since: now - 60_000, restarts: 0, reloads: 0 },
      pendingRestart: [],
      hot: null,
    },
  },
}

const listed = (list: ReadonlyArray<PullRequestListItem>) => [
  server,
  {
    operation: 'vcs.pullRequest.list',
    reply: { ok: true as const, output: { repository: 'acme/storefront', pullRequests: [...list], truncated: false, readAt: now } },
  },
]

/** A workspace whose removal run is taking it apart: its row is blocked, says so, and offers no Remove. */
const removing: ReadonlyArray<LandingProject> = [
  project('/home/dev/notrecode', [
    row('rmv1', 'Delete the old screenshots', 'blocked', { reason: 'Being deleted', pending: 1, removal: { runId: 'rmv-4c1a', startedAt: now } }),
    row('rdy1', 'Add the landing board to Workspaces', 'ready', { behind: 3 }),
    row('cfl1', 'Split the settings search', 'blocked', { reason: '1 conflicted revision against main', behind: 6 }),
  ]),
]

/**
 * The same folder after that removal failed with `rm`: the record is still here, and the repository forgot the workspace
 * before `rm` ran, so the folder can no longer say what it holds — blocked, its revisions unreadable, no Land on offer —
 * and the row says what stopped it in a person's words, with Remove offered again.
 */
const removalFailed: ReadonlyArray<LandingProject> = [
  project('/home/dev/notrecode', [
    row('rmv1', 'Delete the old screenshots', 'blocked', {
      reason: LandingModel.unread,
      pending: null,
      behind: null,
      changedAt: null,
      removalFailure: {
        runId: 'rmv-4c1a',
        message:
          'Could not delete the folder: directory not empty. Check that no process holds a file open inside the folder and that this user may delete it, then ask for the removal again.',
      },
    }),
    row('rdy1', 'Add the landing board to Workspaces', 'ready', { behind: 3 }),
  ]),
]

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
    {
      id: 'workspace-removing',
      label: 'A workspace its removal run is deleting: blocked, saying so, no Remove',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'workspaces.landing', reply: board(removing) }],
    },
    {
      id: 'workspace-removing-phone',
      label: 'The same row on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'workspaces.landing', reply: board(removing) }],
    },
    {
      id: 'workspace-removal-failed',
      label: 'A removal that failed: the row says why, and Remove is offered again',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'workspaces.landing', reply: board(removalFailed) }],
    },
    {
      id: 'workspace-removal-failed-phone',
      label: 'The same failed removal on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'workspaces.landing', reply: board(removalFailed) }],
    },
    { id: 'workspace-pull-requests-empty', label: 'No open pull request', state: 'empty', viewport: 'desktop', fixtures: listed([]) },
    { id: 'workspace-pull-requests-loading', label: 'Reading the pull requests', state: 'loading', viewport: 'desktop', fixtures: [server] },
    {
      id: 'workspace-pull-requests-error',
      label: 'The list could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [server, { operation: 'vcs.pullRequest.list', reply: { ok: false, error: 'GitHub did not answer: check the network, then press Retry.' } }],
    },
    {
      id: 'workspace-pull-requests-populated',
      label: 'Open pull requests with where each stands',
      state: 'populated',
      viewport: 'desktop',
      fixtures: listed(pulls),
    },
    { id: 'workspace-pull-requests-phone', label: 'The same list on a phone', state: 'phone', viewport: 'phone', fixtures: listed(pulls) },
  ],
})
