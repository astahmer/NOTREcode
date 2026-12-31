import { defineScenes, type PluginScenes } from '@notrecode/ui-scenes/contracts'
import type { LandingProject, LandingRow, LandingSpare, LandingState } from '../src/contracts.ts'
import { LandingModel } from '../src/landing-model.ts'
import type { PullRequestListItem } from '../src/vcs-source-contracts.ts'
import type { PullRequestRow } from '../src/repository-pull-request-contracts.ts'
import type { VcsRevision } from '../src/vcs-contracts.ts'
import { layoutGraph } from '../src/vcs-graph.ts'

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
  spare: null,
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

const [first, ...others] = projects
const heldText = 'Less than 8 GB free: free some space, or a new thread makes its own workspace the usual way.'
/** One project that keeps spare workspaces; `held` is why one is missing. */
const withSpare = (spare: LandingSpare) => (first === undefined ? [] : [{ ...first, spare }, ...others])
/** The same, under a name too long for a phone's line: it is cut, and a press reads it whole. */
const withLongName = (spare: LandingSpare) =>
  first === undefined
    ? []
    : [
        {
          ...first,
          project: '/home/dev/a-quite-long-project-directory-name-for-a-phone-that-definitely-exceeds-the-width-of-the-phone',
          name: 'a-quite-long-project-directory-name-for-a-phone-that-definitely-exceeds-the-width-of-the-phone',
          spare,
        },
        ...others,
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
      plugins: { load: 'watch', sources: [], builtin: ['workspace', 'pull-requests-github'] },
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

/**
 * The project page's Pull requests tab, pull request detail panel and History tab (mockups 34, 35 and 38): one
 * repository's open and merged pull requests, one pull request with its checks and files, and the revision graph with
 * its last fetch age and pull request chips. Their paths name a repository on no machine: the fake kernel answers
 * every read from the fixtures, never a file or the network.
 */

const scRoot = '/dev/potager'
/** The instant the capture runner freezes the page at (`sceneClock`), so every age in the picture stays the same. */
const scNow = 1_796_490_000_000
const minuteMs = 60_000
const hourMs = 3_600_000
const dayMs = 86_400_000

const pullRequest = (
  fields: Pick<PullRequestRow, 'number' | 'title' | 'state' | 'head' | 'headCommit' | 'updatedAt'> & Partial<PullRequestRow>,
): PullRequestRow => ({
  url: `https://github.com/example/potager/pull/${fields.number}`,
  draft: false,
  author: 'Claude Work',
  base: 'main',
  mergeCommit: null,
  additions: 12,
  deletions: 4,
  checks: 'passing',
  failingChecks: [],
  reviewDecision: 'REVIEW_REQUIRED',
  mergedAt: null,
  ...fields,
})

const openPullRequests: ReadonlyArray<PullRequestRow> = [
  pullRequest({
    number: 42,
    title: 'Count tax once in the cart',
    state: 'open',
    head: 'cart-tax',
    headCommit: 'commit-42',
    additions: 22,
    deletions: 4,
    updatedAt: scNow - 4 * minuteMs,
  }),
  pullRequest({
    number: 41,
    title: 'Seed calendar in French',
    state: 'open',
    head: 'calendar-fr',
    headCommit: 'commit-41',
    additions: 31,
    deletions: 31,
    updatedAt: scNow - hourMs,
  }),
  pullRequest({
    number: 39,
    title: 'Update the payment library',
    state: 'open',
    author: 'Codex 1',
    head: 'payment-lib',
    headCommit: 'commit-39',
    additions: 8,
    deletions: 8,
    checks: 'failing',
    failingChecks: ['Build'],
    reviewDecision: null,
    updatedAt: scNow - 2 * dayMs,
  }),
]

const mergedPullRequests: ReadonlyArray<PullRequestRow> = [
  pullRequest({
    number: 38,
    title: 'Resize product photos on upload',
    state: 'merged',
    head: 'photos',
    headCommit: 'head-38',
    mergeCommit: 'commit-38',
    checks: 'passing',
    reviewDecision: 'APPROVED',
    updatedAt: scNow - dayMs,
    mergedAt: scNow - dayMs,
  }),
  pullRequest({
    number: 36,
    title: 'Show stock on the product page',
    state: 'merged',
    head: 'stock',
    headCommit: 'head-36',
    mergeCommit: 'commit-36',
    checks: 'passing',
    reviewDecision: 'APPROVED',
    updatedAt: scNow - 2 * dayMs,
    mergedAt: scNow - 2 * dayMs,
  }),
]

const pullRequestList = (rows: ReadonlyArray<PullRequestRow>) => ({
  ok: true as const,
  output: { root: scRoot, readAt: scNow - minuteMs, slug: 'example/potager', rows: [...rows] },
})

const pullRequestsFixtures: Scene['fixtures'] = [
  {
    operation: 'vcs.pullRequest.overview',
    input: { root: scRoot, state: 'open' },
    reply: pullRequestList(openPullRequests),
  },
  {
    operation: 'vcs.pullRequest.overview',
    input: { root: scRoot, state: 'closed' },
    reply: pullRequestList(mergedPullRequests),
  },
  {
    operation: 'vcs.pullRequest.overview',
    input: { root: scRoot, state: 'all' },
    reply: pullRequestList([...openPullRequests, ...mergedPullRequests]),
  },
]

const beforePicture = 'https://github.com/user-attachments/assets/cart-before'
const afterPicture = 'https://github.com/user-attachments/assets/cart-after'

/** The two pictures #42 shows, a drawn cart without and with its tax line, as the forge read answers them. */
const pullRequestPictures = [
  {
    operation: 'vcs.pullRequest.image',
    input: { root: scRoot, url: beforePicture },
    reply: {
      ok: true as const,
      output: {
        mediaType: 'image/png',
        base64:
          'iVBORw0KGgoAAAANSUhEUgAAAoAAAAFoAgMAAAC6XKLCAAAADFBMVEX6+vooLDTIzNRaeNxNTbUSAAABGUlEQVR42u3dsRGDMBBFQTpwa07ozzFNmtARMMaj87/RbgHMC6WTgGUNtwgUKFCgQIECBQosCNxOCRQoUKBAgQKtZgQKFChQoECBAgWOCQQAAAAAZvc5vBYoMCEwcMotUKDA8MDLBwucLLCeQIECBWYFntxYfkUs+QUKFCjQbEagQIEAAAA2TQIFHgTeeUn0KVCgwKkDR976ENgxsJ5AgQIFZgU6cRcoUODsgWYzAgX2CwQAALBpEijwl+PYwV/WEChQYHhgwa0Pga0C6wkUKFBgVqATd4ECBc4eaDYjUGC/QAAAAID7tkC9AgEAAAAAAACgyON9QaBAgd8E/uHHPAIFChQoUKBAgQKDAq2oBQoUKBAAAAAA2tkBOrIcv73Tz9kAAAAASUVORK5CYII=',
      },
    },
  },
  {
    operation: 'vcs.pullRequest.image',
    input: { root: scRoot, url: afterPicture },
    reply: {
      ok: true as const,
      output: {
        mediaType: 'image/png',
        base64:
          'iVBORw0KGgoAAAANSUhEUgAAAoAAAAFoAgMAAAC6XKLCAAAADFBMVEX6+vooLDTIzNRaeNxNTbUSAAABKElEQVR42u3dsRGCQBCGUTqwNRP7M6ZJDY2EAeeOf933FcC8jOXugOUR3gIICAgICAgICDgBuG4GCAgICAgIaJoBBAQEBAQEBAQcA5QkSZIkSZLUvc/mNSBgAjBwlRsQEDAcuHthwGbA+QECAgJmATdOLD8jRn5AQEBAazOAgICSJEmS5KEJEPAL8MxLondAQMDWwJGnPgArAucHCAgImAW04w4ICNgdaG0GELAeUJIkSZI8NAEC/rIdO/jLGoCAgOHACac+AEsB5wcICAiYBbTjDggI2B1obQYQsB5QkiRJkiTpfGtgtYCSJEkyUV8+Kx6YqAEBAQEB294tJEmSJEn/0e21EyAg4BHgBT/mAQQEBAQEBAQEDAKaqAEBAQElSZIkSZKkcr0B8oTj992xE3oAAAAASUVORK5CYII=',
      },
    },
  },
]

/** #42, the pull request of mockup 35: its description with two pictures, its checks with durations, the merge its repository allows and its files by folder. */
const pullRequestDetail = {
  row: openPullRequests[0]!,
  body: [
    'Each line already had its tax and the total added it again. Tax now has its own line.',
    '',
    '| Before | After |',
    '| --- | --- |',
    `| <img width="640" alt="Cart before" src="${beforePicture}" /> | <img width="640" alt="Cart after" src="${afterPicture}" /> |`,
    '',
    '<details><summary>How it was checked</summary>',
    '',
    '- `cartTotal` against three carts',
    '- the page, on a phone too',
    '',
    '</details>',
  ].join('\n'),
  files: [
    { path: 'src/cart/cart-total.ts', status: 'modified', additions: 3, deletions: 1 },
    { path: 'src/cart/cart-summary.ts', status: 'modified', additions: 4, deletions: 0 },
    { path: 'src/cart/legacy-tax.ts', status: 'deleted', additions: 0, deletions: 2 },
    { path: 'test/cart-total.test.ts', status: 'added', additions: 14, deletions: 0 },
    { path: 'README.md', status: 'modified', additions: 1, deletions: 1 },
  ],
  filesCapped: false,
  merge: { state: 'ready', reason: null, methods: ['squash', 'merge', 'rebase'] },
  checks: [
    { name: 'Unit tests', state: 'passing', startedAt: scNow - 41_000, completedAt: scNow, url: null },
    { name: 'Type check', state: 'passing', startedAt: scNow - 18_000, completedAt: scNow, url: null },
    { name: 'Build', state: 'passing', startedAt: scNow - 52_000, completedAt: scNow, url: null },
  ],
}

/** The same pull request while one check fails, one runs and one waits, which its base branch does not let in. */
const blockedPullRequest = {
  ...pullRequestDetail,
  row: { ...pullRequestDetail.row, checks: 'failing', failingChecks: ['Unit tests'] },
  checks: [
    { name: 'Type check', state: 'passing', startedAt: scNow - 48_000, completedAt: scNow - 30_000, url: null },
    { name: 'Build', state: 'pending', startedAt: scNow - 72_000, completedAt: null, url: null },
    { name: 'Unit tests', state: 'failing', startedAt: scNow - 71_000, completedAt: scNow - 30_000, url: null },
    { name: 'Browser tests', state: 'pending', startedAt: null, completedAt: null, url: null },
  ],
  merge: { state: 'blocked', reason: 'main needs its required checks to pass first.', methods: ['squash'] },
}

interface HistorySeed {
  readonly changeId: string
  readonly commitId: string
  readonly description: string
  readonly bookmarks: ReadonlyArray<{ readonly name: string; readonly remote: string | null }>
  readonly timestamp: number
  readonly pullRequest: number | null
  readonly open?: boolean
}

const historySeeds: ReadonlyArray<HistorySeed> = [
  {
    changeId: 'qzkmovnw',
    commitId: 'commit-42',
    description: 'Count tax once in the cart',
    bookmarks: [{ name: 'cart-tax', remote: null }],
    timestamp: scNow - 4 * minuteMs,
    pullRequest: 42,
    open: true,
  },
  {
    changeId: 'tnlqrwpm',
    commitId: 'commit-41',
    description: 'Seed calendar in French',
    bookmarks: [{ name: 'calendar-fr', remote: null }],
    timestamp: scNow - hourMs,
    pullRequest: 41,
    open: true,
  },
  {
    changeId: 'mkysuxnv',
    commitId: 'commit-38',
    description: 'Resize product photos on upload',
    bookmarks: [{ name: 'main', remote: null }],
    timestamp: scNow - dayMs,
    pullRequest: 38,
  },
  {
    changeId: 'hxovndqr',
    commitId: 'commit-39',
    description: 'Update the payment library',
    bookmarks: [{ name: 'payment-lib', remote: null }],
    timestamp: scNow - 2 * dayMs,
    pullRequest: 39,
    open: true,
  },
  { changeId: 'pvzoqkmt', commitId: 'commit-36', description: 'Show stock on the product page', bookmarks: [], timestamp: scNow - 2 * dayMs, pullRequest: 36 },
  { changeId: 'lywmntqr', commitId: 'commit-35', description: 'Move prices to cents', bookmarks: [], timestamp: scNow - 3 * dayMs, pullRequest: 35 },
  { changeId: 'sorkxumv', commitId: 'commit-33', description: 'Checkout works offline', bookmarks: [], timestamp: scNow - 5 * dayMs, pullRequest: 33 },
  { changeId: 'ukmqvznt', commitId: 'commit-30', description: 'First version of the shop', bookmarks: [], timestamp: scNow - 14 * dayMs, pullRequest: null },
]

const historyRows = layoutGraph(
  historySeeds.map((seed, index) => ({
    commitId: seed.commitId,
    parents: index + 1 < historySeeds.length ? [historySeeds[index + 1]!.commitId] : [],
    bookmarks: seed.bookmarks.filter(bookmark => bookmark.remote === null).map(bookmark => bookmark.name),
  })),
)

const historyRevisions: ReadonlyArray<VcsRevision> = historySeeds.flatMap((seed, index) => {
  const row = historyRows.find(found => found.commitId === seed.commitId)
  const next = historySeeds[index + 1]
  return row === undefined
    ? []
    : [
        {
          changeId: seed.changeId,
          shortId: seed.changeId.slice(0, 4),
          uniquePrefix: seed.changeId.slice(0, 2),
          commitId: seed.commitId,
          description: seed.description,
          empty: false,
          author: 'Claude Work',
          timestamp: seed.timestamp,
          parents: next === undefined ? [] : [next.commitId],
          bookmarks: [...seed.bookmarks],
          tags: [],
          workspaces: [],
          workingCopy: false,
          conflict: false,
          immutable: false,
          graph: row.graph,
        },
      ]
})

const historyLog = {
  root: scRoot,
  vcs: 'jj',
  workspaceRemoved: null,
  revset: '',
  revisions: historyRevisions,
  truncated: false,
  landedHidden: 0,
  landmarks: [
    { id: 'current', label: 'Current', changeId: 'qzkmovnw' },
    { id: 'trunk-remote', label: 'main@origin', changeId: null },
    { id: 'trunk', label: 'main', changeId: 'mkysuxnv' },
    { id: 'default', label: 'Default', changeId: 'qzkmovnw' },
  ],
  checkout: { kind: 'root', name: 'potager', repository: scRoot },
}

const historyPullRequests: ReadonlyArray<PullRequestRow> = historySeeds.flatMap(seed =>
  seed.pullRequest === null
    ? []
    : [
        pullRequest({
          number: seed.pullRequest,
          title: seed.description,
          state: seed.open === true ? 'open' : 'merged',
          head: seed.bookmarks.find(bookmark => bookmark.remote === null)?.name ?? 'topic',
          headCommit: seed.commitId,
          mergeCommit: seed.open === true ? null : seed.commitId,
          updatedAt: seed.timestamp,
          mergedAt: seed.open === true ? null : seed.timestamp,
        }),
      ],
)

const historyFixtures: Scene['fixtures'] = [
  {
    operation: 'vcs.log',
    input: { root: scRoot, hideEmpty: true, hideLanded: true, limit: 200 },
    reply: { ok: true as const, output: historyLog },
  },
  {
    operation: 'vcs.lastFetch',
    input: { root: scRoot },
    reply: { ok: true as const, output: { root: scRoot, vcs: 'jj', at: scNow - 2 * minuteMs, source: 'jj-op-log' } },
  },
  {
    operation: 'vcs.pullRequest.overview',
    input: { root: scRoot, state: 'all', maxAge: 60_000 },
    reply: pullRequestList(historyPullRequests),
  },
]

type Scene = PluginScenes['scenes'][number]

const projectScenes: ReadonlyArray<Scene> = [
  {
    id: 'workspace-project-pull-requests-populated',
    label: 'A project’s open and merged pull requests',
    state: 'populated',
    viewport: 'desktop',
    fixtures: pullRequestsFixtures,
  },
  {
    id: 'workspace-project-pull-requests-phone',
    label: 'A project’s pull requests on a phone',
    state: 'phone',
    viewport: 'phone',
    fixtures: pullRequestsFixtures,
  },
  {
    id: 'workspace-pull-request-populated',
    label: 'One pull request with its checks and files',
    state: 'populated',
    viewport: 'desktop',
    fixtures: [
      {
        operation: 'vcs.pullRequest.get',
        input: { root: scRoot, number: 42 },
        reply: { ok: true as const, output: pullRequestDetail },
      },
      ...pullRequestPictures,
    ],
  },
  {
    id: 'workspace-pull-request-phone',
    label: 'One pull request on a phone',
    state: 'phone',
    viewport: 'phone',
    fixtures: [
      {
        operation: 'vcs.pullRequest.get',
        input: { root: scRoot, number: 42 },
        reply: { ok: true as const, output: pullRequestDetail },
      },
      ...pullRequestPictures,
    ],
  },
  {
    id: 'workspace-pull-request-blocked',
    label: 'One pull request a failing check keeps from merging on a phone',
    state: 'populated',
    viewport: 'phone',
    fixtures: [
      {
        operation: 'vcs.pullRequest.get',
        input: { root: scRoot, number: 42 },
        reply: { ok: true as const, output: blockedPullRequest },
      },
      ...pullRequestPictures,
    ],
  },
  {
    id: 'workspace-history-populated',
    label: 'A project’s history with its fetch age and pull request chips',
    state: 'populated',
    viewport: 'desktop',
    fixtures: historyFixtures,
  },
  {
    id: 'workspace-history-phone',
    label: 'A project’s history on a phone',
    state: 'phone',
    viewport: 'phone',
    fixtures: historyFixtures,
  },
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
      label: 'Two projects with what needs you, what is ready, blocked or quiet',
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
      id: 'workspace-spare-all',
      label: 'A project keeps both spare workspaces, and the page says nothing about them',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'workspaces.landing', reply: board(withSpare({ size: 2, ready: 2, held: null })) }],
    },
    {
      id: 'workspace-spare-held',
      label: 'Too little disk space for more spare workspaces, in two words',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'workspaces.landing', reply: board(withSpare({ size: 2, ready: 1, held: { reason: 'disk', text: heldText } })) }],
    },
    {
      id: 'workspace-spare-phone',
      label: 'The same reason on a phone, under the project name',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'workspaces.landing', reply: board(withSpare({ size: 2, ready: 1, held: { reason: 'disk', text: heldText } })) }],
    },
    {
      id: 'workspace-spare-phone-long',
      label: 'A project name too long for a phone, cut above its counts',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'workspaces.landing', reply: board(withLongName({ size: 2, ready: 1, held: { reason: 'disk', text: heldText } })) }],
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
    ...projectScenes,
  ],
})
