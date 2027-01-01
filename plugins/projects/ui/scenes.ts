import type { KnownProject } from '@notrecode/threads/projects'
import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { PartValue, SummaryPart } from '../src/contracts.ts'

/**
 * The Projects panel (`plugins/projects/src/ui/projects.ts`): no project yet, the list still being read, a refused read,
 * and three projects in the order the panel gives them (a change to review first, a failing pull request, a quiet one
 * outside any repository), on a desktop and on a phone.
 */

const at = 1_796_490_000_000
const minute = 60_000

const project = (name: string, minutesAgo: number, threads: number): KnownProject => ({
  path: `/work/${name}`,
  name,
  addedAt: at - 3000 * minute,
  lastUsedAt: at - minutesAgo * minute,
  threads,
  position: null,
  image: null,
  imageSource: null,
  pinnedAt: null,
  archivedAt: null,
})

const projects = [project('billing', 4, 3), project('web-shop', 35, 2), project('notes', 900, 1)]

const paths = projects.map(each => each.path)

const pullRequest = {
  number: 12,
  title: 'Round totals once, on the invoice',
  url: 'https://github.com/example/web-shop/pull/12',
  state: 'open',
  draft: false,
  author: 'example',
  head: 'round-totals',
  base: 'main',
  headCommit: null,
  mergeCommit: null,
  additions: 48,
  deletions: 12,
  checks: 'failing',
  failingChecks: ['unit tests'],
  reviewDecision: null,
  updatedAt: at - 20 * minute,
  mergedAt: null,
} as const

const quietThreads: PartValue = { _tag: 'Threads', working: 0, waiting: 0, failed: 0, waitingIds: [], items: [] }
const noReviews: PartValue = { _tag: 'Reviews', waiting: 0, newest: null, capped: false, threadIds: [] }
const noPullRequests: PartValue = { _tag: 'PullRequests', open: 0, failing: 0, newest: [], capped: false }
const notRepository: PartValue = {
  _tag: 'Unknown',
  reason: 'notRepository',
  message: '/work/notes is not in a repository',
  hint: 'Run `git init` in it to follow its history.',
}

const revision = (description: string, minutesAgo: number): PartValue => ({
  _tag: 'History',
  last: { commitId: 'c0ffee12', shortId: 'c0ffee12', description, at: at - minutesAgo * minute, author: 'Demo', bookmarks: [] },
  fetchedAt: at - 5 * minute,
})

/** What each part answers, one value per project in the list's order. */
const summaries: ReadonlyArray<readonly [part: SummaryPart, values: ReadonlyArray<PartValue>]> = [
  [
    'threads',
    [
      {
        _tag: 'Threads',
        working: 1,
        waiting: 1,
        failed: 0,
        waitingIds: ['t1'],
        items: [
          { id: 't1', title: 'Round the totals', state: 'waiting' },
          { id: 't2', title: 'Export invoices as CSV', state: 'working' },
        ],
      },
      quietThreads,
      quietThreads,
    ],
  ],
  [
    'reviews',
    [
      {
        _tag: 'Reviews',
        waiting: 1,
        newest: { reviewId: 'r1', threadId: 't1', title: 'Round the totals', files: 1, commits: [] },
        capped: false,
        threadIds: ['t1'],
      },
      noReviews,
      noReviews,
    ],
  ],
  ['pullRequests', [noPullRequests, { _tag: 'PullRequests', open: 1, failing: 1, newest: [pullRequest], capped: false }, notRepository]],
  ['history', [revision('fix: round each total once', 12), revision('feat: keep the basket between visits', 95), notRepository]],
]

const list = (rows: ReadonlyArray<KnownProject>) => ({ operation: 'projects.list', reply: { ok: true as const, output: { projects: rows } } })

const populated = [
  list(projects),
  ...summaries.map(([part, values]) => ({
    operation: 'projects.summary',
    input: { part, projects: paths },
    reply: {
      ok: true as const,
      output: { part, rows: paths.flatMap((path, index) => values.slice(index, index + 1).map(value => ({ project: path, value }))) },
    },
  })),
]

export default defineScenes({
  plugin: 'projects',
  scenes: [
    { id: 'projects-empty', label: 'No project yet', state: 'empty', viewport: 'desktop', fixtures: [list([])] },
    { id: 'projects-loading', label: 'The projects are still being read', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'projects-error',
      label: 'The projects could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'projects.list', reply: { ok: false, error: 'ThreadsStorageFailure: the thread store is not open' } }],
    },
    {
      id: 'projects-populated',
      label: 'A change to review, a failing pull request and a quiet folder outside any repository',
      state: 'populated',
      viewport: 'desktop',
      fixtures: populated,
    },
    { id: 'projects-phone', label: 'The same projects on a phone', state: 'phone', viewport: 'phone', fixtures: populated },
  ],
})
