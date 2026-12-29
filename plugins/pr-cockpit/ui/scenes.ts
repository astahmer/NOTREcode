import type { Schema } from 'effect'
import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { SceneFixtureEntry } from '@notrecode/ui-scenes/contracts'

type Json = Schema.Json

/**
 * The PR Cockpit plugin's four islands: the Pull requests list (`plugins/pr-cockpit/src/ui/pull-requests`), the Pull
 * request detail with its discussion or changed files (`plugins/pr-cockpit/src/ui/pull-request-detail`), a thread's
 * Linked pull requests (`plugins/pr-cockpit/src/ui/thread-pull-requests`), and the thread row badge
 * (`plugins/pr-cockpit/src/ui/thread-pull-request-badge`). Every fixture is invented data in `example/billing` and
 * `example/storefront`: no account, repository or pull request of a person appears here.
 *
 * The detail scenes open on the Summary view and press the Discussion or Files changed tab, as a person would, so the
 * real panel draws its discussion or its diff through the same commands a live page uses. The list's loading scene
 * declares no fixture on purpose: its reads never settle, which is the state it proves. Phone scenes draw the same
 * fixtures at 390 px.
 */

const at = 1_796_490_000_000
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

const iso = (millis: number) => new Date(millis).toISOString().replace(/\.000Z$/u, 'Z')

const ok = (output: Json) => ({ ok: true as const, output })

const author1 = { login: 'author1', avatarUrl: 'https://avatars.example/author1' }
const reviewer1 = { login: 'reviewer1', avatarUrl: 'https://avatars.example/reviewer1' }
const reviewer2 = { login: 'reviewer2', avatarUrl: 'https://avatars.example/reviewer2' }
const author2 = { login: 'author2', avatarUrl: 'https://avatars.example/author2' }

const billing = { host: 'github.com', owner: 'example', name: 'billing' }
const storefront = { host: 'github.com', owner: 'example', name: 'storefront' }

const headSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

const target = { host: 'github.com', repository: 'example/billing', number: 42 }

const billingLabels = [
  { name: 'billing', color: '0e8a16' },
  { name: 'ready', color: '1d76db' },
]

const billingEntry = (number: number, title: string, overrides: Readonly<Record<string, Json>> = {}): Json => ({
  repository: billing,
  number,
  title,
  url: `https://github.com/example/billing/pull/${number}`,
  state: 'open',
  isDraft: false,
  author: author1,
  headBranch: `work-${number}`,
  baseBranch: 'main',
  isCrossRepository: false,
  headRepositoryOwner: 'example',
  labels: [],
  checksState: 'none',
  reviewDecision: 'none',
  mergeability: 'mergeable',
  changeSize: { additions: 12, deletions: 3, changedFiles: 2 },
  createdAt: iso(at - 5 * day),
  updatedAt: iso(at - day),
  involvement: 'other',
  ...overrides,
})

const authoredRounding = billingEntry(42, 'Round invoice totals once, on the invoice', {
  labels: billingLabels,
  checksState: 'passing',
  reviewDecision: 'approved',
  changeSize: { additions: 128, deletions: 24, changedFiles: 4 },
  headBranch: 'round-totals',
  updatedAt: iso(at - 2 * hour),
  involvement: 'authored',
})

const authoredReminders = billingEntry(17, 'Split the overdue reminder into its own job', {
  labels: [
    { name: 'billing', color: '0e8a16' },
    { name: 'needs tests', color: 'd73a4a' },
  ],
  checksState: 'failing',
  reviewDecision: 'changes-requested',
  changeSize: { additions: 64, deletions: 12, changedFiles: 3 },
  headBranch: 'split-reminders',
  updatedAt: iso(at - 5 * hour),
  involvement: 'authored',
})

const taxCreditNotes = billingEntry(53, 'Tax line on credit notes', {
  author: author2,
  labels: [
    { name: 'billing', color: '0e8a16' },
    { name: 'tax', color: 'fbca04' },
  ],
  checksState: 'passing',
  reviewDecision: 'review-required',
  changeSize: { additions: 90, deletions: 10, changedFiles: 5 },
  headBranch: 'tax-credit-notes',
  updatedAt: iso(at - 30 * minute),
  involvement: 'review-requested',
})

const storefrontEntry = billingEntry(8, 'Keep the cart total when a coupon is removed', {
  repository: storefront,
  number: 8,
  url: 'https://github.com/example/storefront/pull/8',
  author: reviewer1,
  headBranch: 'fix-cart-coupon',
  isCrossRepository: true,
  headRepositoryOwner: 'reviewer1',
  labels: [
    { name: 'storefront', color: '1d76db' },
    { name: 'bug', color: 'd73a4a' },
  ],
  checksState: 'pending',
  reviewDecision: 'review-required',
  changeSize: { additions: 40, deletions: 7, changedFiles: 2 },
  updatedAt: iso(at - hour),
  involvement: 'review-requested',
})

const docsEntry = billingEntry(21, 'Docs: how refunds are settled', {
  repository: storefront,
  number: 21,
  url: 'https://github.com/example/storefront/pull/21',
  author: reviewer2,
  isDraft: true,
  headBranch: 'docs-refunds',
  labels: [{ name: 'docs', color: '0e8a16' }],
  checksState: 'none',
  reviewDecision: 'none',
  changeSize: { additions: 15, deletions: 0, changedFiles: 1 },
  updatedAt: iso(at - day),
  involvement: 'other',
})

const populatedList: ReadonlyArray<Json> = [authoredRounding, authoredReminders, storefrontEntry, taxCreditNotes, docsEntry]

const repositoriesInScope = [
  { repository: billing, projects: [{ path: '/work/billing', name: 'billing' }], forkParent: null },
  { repository: storefront, projects: [{ path: '/work/storefront', name: 'storefront' }], forkParent: null },
]

const listed = (entries: ReadonlyArray<Json>): Json => ({
  _tag: 'Listed',
  entries,
  repositories: repositoriesInScope,
  problems: [],
  totalCount: entries.length,
  hasMore: false,
  cursor: null,
  rateLimits: [],
  fetchedAt: iso(at),
  readEnds: [{ read: 'list', repositories: [billing, storefront], end: { _tag: 'Everything' } }],
})

const projects: Json = {
  projects: [
    { path: '/work/billing', name: 'billing' },
    { path: '/work/storefront', name: 'storefront' },
  ],
  workingFolders: [],
}

const listFixtures = (answer: Json): ReadonlyArray<SceneFixtureEntry> => [
  { operation: 'prCockpit.projects.list', reply: ok(projects) },
  { operation: 'prCockpit.pullRequests.list', reply: ok(answer) },
]

const signedOut: Json = {
  _tag: 'SignInRequired',
  forges: [
    {
      host: 'github.com',
      forgeName: 'GitHub',
      reason: 'signed-out',
      message: 'Nobody is signed in to GitHub with the GitHub CLI.',
      hint: 'Run `gh auth login --hostname github.com`.',
    },
  ],
  problems: [],
}

const detail: Json = {
  repository: billing,
  number: 42,
  title: 'Round invoice totals once, on the invoice',
  url: 'https://github.com/example/billing/pull/42',
  state: 'open',
  isDraft: false,
  author: author1,
  headBranch: 'round-totals',
  baseBranch: 'main',
  isCrossRepository: false,
  headRepositoryOwner: 'example',
  labels: billingLabels,
  checksState: 'passing',
  reviewDecision: 'approved',
  mergeability: 'mergeable',
  changeSize: { additions: 128, deletions: 24, changedFiles: 4 },
  createdAt: iso(at - 3 * day),
  updatedAt: iso(at - 2 * hour),
  involvement: 'authored',
  body: [
    '## Summary',
    '',
    'Rounds the tax line and the invoice total once, so the printed total always matches the sum of its lines.',
    '',
    '- [x] Round the tax line',
    '- [x] Add the half-cent test',
    '- [ ] Update the changelog',
  ].join('\n'),
  viewerMayEdit: true,
  reviewers: [
    { login: 'reviewer1', kind: 'person', state: 'approved', commitSha: headSha },
    { login: 'reviewer2', kind: 'person', state: 'pending-request', commitSha: null },
  ],
  commentCount: 2,
  commitCount: 1,
  headSha,
  mergedAt: null,
  closedAt: null,
  merge: {
    status: 'clean',
    allowedMergeMethods: ['merge', 'squash', 'rebase'],
    defaultMergeMethod: 'squash',
    viewerPermissions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'delete-branch', 'revert'],
    autoMergeAllowed: true,
  },
  viewerMayLabel: true,
  autoMerge: null,
  headRepository: 'example/billing',
  headBranchExists: true,
}

const checks: Json = {
  headSha,
  checks: [
    {
      name: 'unit tests',
      workflow: 'CI',
      status: 'success',
      detailsUrl: 'https://ci.example/runs/1042',
      isRequired: true,
      startedAt: iso(at - 3 * hour),
      completedAt: iso(at - 3 * hour + 4 * minute),
    },
    {
      name: 'typecheck',
      workflow: 'CI',
      status: 'success',
      detailsUrl: 'https://ci.example/runs/1043',
      isRequired: true,
      startedAt: iso(at - 3 * hour),
      completedAt: iso(at - 3 * hour + 2 * minute),
    },
  ],
  rollup: 'passing',
}

const remark = (id: string, author: typeof author1, body: string, createdAt: string, url: string, viewerCanEdit = false) => ({
  id,
  author,
  body,
  createdAt,
  editedAt: null,
  url,
  isHidden: false,
  reactions: [],
  viewerCanEdit,
})

const discussion: Json = {
  headSha,
  comments: [
    remark(
      'comment-1',
      reviewer2,
      'Should the rounding happen before tax or after it?',
      iso(at - 6 * hour),
      'https://github.com/example/billing/pull/42#issuecomment-1',
    ),
    remark(
      'comment-2',
      author1,
      'Rounded both lines and added a test for 0.005.',
      iso(at - 4 * hour),
      'https://github.com/example/billing/pull/42#issuecomment-2',
      true,
    ),
  ],
  reviews: [
    {
      ...remark(
        'review-1',
        reviewer1,
        'Looks right to me. The test covers the half-cent case.',
        iso(at - 2 * hour),
        'https://github.com/example/billing/pull/42#pullrequestreview-1',
      ),
      state: 'approved',
      commitSha: headSha,
      viewerDidAuthor: false,
    },
  ],
  threads: [
    {
      id: 'thread-1',
      path: 'src/invoice.ts',
      side: 'new',
      line: 24,
      startLine: null,
      diffHunk:
        '@@ -20,6 +20,8 @@ export function roundInvoice(total: number): number {\n   const subtotal = sumLines(invoice.lines)\n-  const tax = subtotal * invoice.taxRate\n-  return subtotal + tax',
      isResolved: false,
      isOutdated: false,
      viewerCanReply: true,
      viewerCanToggleResolved: true,
      comments: [
        remark(
          'discussion-comment-1',
          reviewer2,
          'Can we cover the half-cent case here?',
          iso(at - 5 * hour),
          'https://github.com/example/billing/pull/42#discussion_r1',
        ),
      ],
      nextCommentsCursor: null,
    },
  ],
  reactions: [],
  permissions: { comment: true, verdicts: ['comment', 'approve', 'request-changes'], requestReviewers: true, approvalCounts: true },
  truncated: false,
  commentsTruncated: false,
  threadsTruncated: false,
  reviewsTruncated: false,
  commentsTotalCount: 2,
  reviewsTotalCount: 1,
  threadsTotalCount: 1,
}

const timeline: Json = {
  events: [],
  hasEarlier: false,
  earlierCursor: null,
}

const files: Json = {
  files: [
    {
      path: 'src/invoice.ts',
      previousPath: null,
      status: 'modified',
      additions: 3,
      deletions: 2,
      patch:
        '@@ -18,6 +18,7 @@ export function roundInvoice(total: number): number {\n' +
        '   const subtotal = sumLines(invoice.lines)\n' +
        '-  const tax = subtotal * invoice.taxRate\n' +
        '-  return subtotal + tax\n' +
        '+  const tax = roundCents(subtotal * invoice.taxRate)\n' +
        '+  const total = roundCents(subtotal + tax)\n' +
        '+  return total\n' +
        ' }',
    },
    {
      path: 'src/invoice.test.ts',
      previousPath: null,
      status: 'modified',
      additions: 3,
      deletions: 0,
      patch:
        '@@ -40,3 +40,6 @@ describe("roundInvoice", () => {\n' +
        '   it("rounds the tax line", () => {\n' +
        '     expect(roundInvoice(invoice(100, 0.0825))).toEqual({ tax: 8, total: 108 })\n' +
        '   })\n' +
        '+  it("rounds half a cent up once", () => {\n' +
        '+    expect(roundCents(0.005)).toBe(0.01)\n' +
        '+  })',
    },
    {
      path: 'src/format.ts',
      previousPath: null,
      status: 'modified',
      additions: 3,
      deletions: 2,
      patch:
        '@@ -7,5 +7,6 @@ export const formatCents = (cents: number): string => {\n' +
        '-  const whole = Math.floor(cents / 100)\n' +
        '+  const sign = cents < 0 ? "-" : ""\n' +
        '+  const whole = Math.floor(Math.abs(cents) / 100)\n' +
        '   const rest = String(Math.abs(cents) % 100).padStart(2, "0")\n' +
        '-  return `${whole}.${rest}`\n' +
        '+  return `${sign}${whole}.${rest}`',
    },
    {
      path: 'CHANGELOG.md',
      previousPath: null,
      status: 'added',
      additions: 3,
      deletions: 0,
      patch: '@@ -0,0 +1,3 @@\n+# Changelog\n+\n+- Round invoice totals once, on the invoice.',
    },
  ],
  truncated: false,
  headSha,
}

const viewedFiles: Json = {
  headSha,
  states: { 'src/invoice.ts': 'viewed' },
  truncated: false,
}

const detailFixtures = (extra: ReadonlyArray<SceneFixtureEntry>): ReadonlyArray<SceneFixtureEntry> => [
  {
    operation: 'prCockpit.pullRequests.detail',
    reply: ok({
      _tag: 'Found',
      detail,
      forgeName: 'GitHub',
      capabilities: { actions: ['merge', 'ready', 'close', 'reopen', 'revert'], mergeMethods: ['merge', 'squash', 'rebase'] },
      fetchedAt: iso(at),
    }),
  },
  { operation: 'prCockpit.pullRequests.checks', reply: ok({ _tag: 'Found', checks, fetchedAt: iso(at) }) },
  { operation: 'prCockpit.pullRequests.linkedThreads', reply: ok({ threads: [] }) },
  ...extra,
]

const discussionFixtures = [
  ...detailFixtures([
    { operation: 'prCockpit.pullRequests.activity', reply: ok({ _tag: 'Found', activity: discussion, fetchedAt: iso(at) }) },
    { operation: 'prCockpit.pullRequests.timeline', reply: ok({ _tag: 'Found', timeline, fetchedAt: iso(at) }) },
  ]),
]

const filesFixtures = [
  ...detailFixtures([
    {
      operation: 'prCockpit.pullRequests.activity',
      reply: ok({
        _tag: 'Found',
        activity: {
          headSha,
          comments: [],
          reviews: [],
          threads: [],
          reactions: [],
          permissions: { comment: true, verdicts: ['comment', 'approve', 'request-changes'], requestReviewers: true, approvalCounts: true },
          truncated: false,
          commentsTruncated: false,
          threadsTruncated: false,
          reviewsTruncated: false,
          commentsTotalCount: 0,
          reviewsTotalCount: 0,
          threadsTotalCount: 0,
        },
        fetchedAt: iso(at),
      }),
    },
    { operation: 'prCockpit.pullRequests.files', reply: ok({ _tag: 'Found', files, fetchedAt: iso(at) }) },
    { operation: 'prCockpit.pullRequests.viewedFiles', reply: ok({ _tag: 'Found', viewedFiles, fetchedAt: iso(at) }) },
  ]),
]

const snapshot = (overrides: Readonly<Record<string, Json>> = {}): Json => ({
  title: 'Round invoice totals once, on the invoice',
  state: 'open',
  isDraft: false,
  author: author1,
  headBranch: 'round-totals',
  baseBranch: 'main',
  checksState: 'passing',
  reviewDecision: 'approved',
  mergeability: 'mergeable',
  headSha,
  changeSize: { additions: 128, deletions: 24, changedFiles: 4 },
  merge: {
    status: 'clean',
    allowedMergeMethods: ['merge', 'squash', 'rebase'],
    defaultMergeMethod: 'squash',
    viewerPermissions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'delete-branch', 'revert'],
    autoMergeAllowed: true,
  },
  updatedAt: iso(at - 2 * hour),
  closedAt: null,
  syncedAt: iso(at),
  ...overrides,
})

const forge = { forgeName: 'GitHub', capabilities: { actions: ['merge', 'ready', 'close', 'reopen', 'revert'], mergeMethods: ['merge', 'squash', 'rebase'] } }

const threadLink = (number: number, source: 'manual' | 'branch', linkSnapshot: Json, linkedAt: number): Json => ({
  link: {
    threadId: 'thread-1',
    pullRequest: { host: 'github.com', repository: 'example/billing', number },
    url: `https://github.com/example/billing/pull/${number}`,
    source,
    linkedAt: iso(linkedAt),
    snapshot: linkSnapshot,
  },
  forge,
})

const threadLinks: Json = {
  _tag: 'Listed',
  threadId: 'thread-1',
  entries: [
    threadLink(42, 'branch', snapshot(), at - day),
    threadLink(
      53,
      'manual',
      snapshot({
        title: 'Tax line on credit notes',
        author: author2,
        headBranch: 'tax-credit-notes',
        reviewDecision: 'review-required',
        changeSize: { additions: 90, deletions: 10, changedFiles: 5 },
        updatedAt: iso(at - 30 * minute),
      }),
      at - 3 * hour,
    ),
    threadLink(
      31,
      'branch',
      snapshot({
        title: 'Add the invoice PDF header',
        state: 'merged',
        checksState: 'passing',
        reviewDecision: 'approved',
        changeSize: { additions: 64, deletions: 4, changedFiles: 3 },
        updatedAt: iso(at - 5 * day),
        closedAt: iso(at - 5 * day),
        syncedAt: iso(at - 5 * day),
        merge: {
          status: 'clean',
          allowedMergeMethods: ['merge', 'squash', 'rebase'],
          defaultMergeMethod: 'squash',
          viewerPermissions: ['merge', 'ready', 'close', 'reopen'],
          autoMergeAllowed: true,
        },
      }),
      at - 2 * day,
    ),
  ],
  current: { pullRequest: target, otherOpenCount: 1 },
  signIn: [],
}

const badge: Json = {
  pullRequest: target,
  title: 'Round invoice totals once, on the invoice',
  state: 'open',
  isDraft: false,
  checksState: 'passing',
  otherOpenCount: 1,
}

const threadLinksFixtures = [
  { operation: 'prCockpit.threads.pullRequests', reply: ok(threadLinks) },
  {
    operation: 'prCockpit.threads.pullRequestBadges',
    reply: ok({ _tag: 'Snapshot', badges: [{ threadId: 'thread-1', badge }] }),
  },
]

const badgeFixtures = [
  {
    operation: 'prCockpit.threads.pullRequestBadges',
    reply: ok({ _tag: 'Snapshot', badges: [{ threadId: 'thread-1', badge }] }),
  },
]

export default defineScenes({
  plugin: 'pr-cockpit',
  scenes: [
    {
      id: 'pr-cockpit-list-populated',
      label: 'Pull requests across the billing and storefront projects, grouped by involvement',
      state: 'populated',
      viewport: 'desktop',
      fixtures: listFixtures(listed(populatedList)),
    },
    {
      id: 'pr-cockpit-list-empty',
      label: 'No open pull requests in these projects',
      state: 'empty',
      viewport: 'desktop',
      fixtures: listFixtures(listed([])),
    },
    {
      id: 'pr-cockpit-list-error',
      label: 'GitHub CLI is not signed in',
      state: 'error',
      viewport: 'desktop',
      fixtures: listFixtures(signedOut),
    },
    {
      id: 'pr-cockpit-list-loading',
      label: 'Pull requests still being read',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'pr-cockpit-list-phone',
      label: 'The same pull requests on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: listFixtures(listed(populatedList)),
    },
    {
      id: 'pr-cockpit-detail-discussion',
      label: 'A pull request with its discussion, checks and reviewers',
      state: 'populated',
      viewport: 'desktop',
      fixtures: discussionFixtures,
    },
    {
      id: 'pr-cockpit-detail-files',
      label: 'The changed files of a pull request',
      state: 'populated',
      viewport: 'desktop',
      fixtures: filesFixtures,
    },
    {
      id: 'pr-cockpit-detail-phone',
      label: 'A pull request discussion on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: discussionFixtures,
    },
    {
      id: 'pr-cockpit-thread-links',
      label: 'The pull requests linked to a thread',
      state: 'populated',
      viewport: 'desktop',
      fixtures: threadLinksFixtures,
    },
    {
      id: 'pr-cockpit-thread-links-phone',
      label: 'The linked pull requests of a thread on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: threadLinksFixtures,
    },
    {
      id: 'pr-cockpit-badge',
      label: 'A thread list row badge for its current pull request',
      state: 'populated',
      viewport: 'desktop',
      fixtures: badgeFixtures,
    },
    {
      id: 'pr-cockpit-badge-phone',
      label: 'The thread list row badge on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: badgeFixtures,
    },
  ],
})
