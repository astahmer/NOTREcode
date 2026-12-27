import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { Thread } from '../src/contracts.ts'
import type { ThreadCounts, ThreadFacts } from '../src/facts-contracts.ts'
import type { KnownProject } from '../src/projects-contracts.ts'
import { ThreadSections } from '../src/thread-sections.ts'

/**
 * The thread list's scenes (`plugins/threads/src/ui/thread-list.ts`): no thread yet, the first read in flight, a read that
 * failed, and the list a person comes back to, with a thread that asks, one running and an unread answer over two projects.
 * On a phone the list has its row of one-tap filters.
 */

const now = 1_796_490_000_000
const minute = 60_000

const thread = (id: string, title: string, project: string, minutesAgo: number): Thread => ({
  id,
  title,
  project: `/home/dev/${project}`,
  createdBy: { id: 'person', kind: 'human', installation: null },
  createdAt: now - 3 * 60 * minute,
  updatedAt: now - minutesAgo * minute,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const fact = (id: string, extra: Partial<ThreadFacts> = {}): ThreadFacts => ({
  thread: id,
  unread: false,
  state: 'idle',
  activity: '',
  notified: 0,
  jobs: 0,
  backgroundJobs: 0,
  waitReason: '',
  subagents: 0,
  pinned: false,
  done: false,
  snoozedUntil: null,
  settled: false,
  parent: null,
  empty: false,
  host: '',
  waitingOn: '',
  inLine: false,
  wake: null,
  resumesAt: null,
  startedAt: null,
  endedAt: null,
  model: '',
  account: '',
  ...extra,
})

const project = (name: string, threads: number): KnownProject => ({
  path: `/home/dev/${name}`,
  name,
  addedAt: null,
  lastUsedAt: now,
  threads,
  position: null,
  image: null,
  imageSource: null,
})

const counts = (extra: Partial<ThreadCounts> = {}): ThreadCounts => {
  const sections = { 'needs-you': 0, pinned: 0, active: 0, waiting: 0, failed: 0, idle: 0, done: 0, ...extra.sections }

  return {
    all: 0,
    archived: 0,
    pinned: 0,
    done: 0,
    unread: 0,
    answered: 0,
    working: 0,
    inLine: 0,
    waiting: 0,
    elsewhere: [],
    attention: 0,
    settleAfter: 24 * 60 * minute,
    waitingAfter: 2 * 60_000,
    activeSubagents: [],
    runningThreads: [],
    subagents: [],
    ...extra,
    sections,
    needsYou: extra.needsYou ?? ThreadSections.needsYouOf(sections),
  }
}

/** What the list reads on its own: the page of threads, their facts, the counts and the projects behind the picker. */
const answers = (input: {
  readonly threads: ReadonlyArray<Thread>
  readonly facts: ReadonlyArray<ThreadFacts>
  readonly counts: ThreadCounts
  readonly projects: ReadonlyArray<KnownProject>
}) => [
  { operation: 'threads.list', reply: { ok: true as const, output: { threads: [...input.threads], next: null, empty: [] } } },
  { operation: 'threads.facts', reply: { ok: true as const, output: { facts: [...input.facts] } } },
  { operation: 'threads.countsWatch', reply: { ok: true as const, output: input.counts } },
  { operation: 'projects.list', reply: { ok: true as const, output: { projects: [...input.projects] } } },
]

const listed = answers({
  threads: [
    thread('t1', 'Fix the login redirect after sign-in', 'shop', 2),
    thread('t2', 'Port the Usage page', 'shop', 4),
    thread('t3', 'Draft the release notes', 'website', 18),
    thread('t4', 'Theme tokens audit', 'website', 55),
    thread('t5', 'Split the settings search', 'shop', 90),
  ],
  facts: [
    fact('t1', { state: 'waiting', waitingOn: 'question', notified: 1, unread: true }),
    fact('t2', { state: 'working', activity: 'Using fs.read', startedAt: now - 4 * minute }),
    fact('t3', { unread: true }),
    fact('t4'),
    fact('t5'),
  ],
  counts: counts({
    all: 5,
    unread: 2,
    answered: 1,
    working: 1,
    waiting: 1,
    attention: 1,
    sections: { 'needs-you': 1, pinned: 0, active: 1, waiting: 0, failed: 0, idle: 3, done: 0 },
  }),
  projects: [project('shop', 3), project('website', 2)],
})

/** A `threads.atWork` row: a thread by its name, what it does or waits for, and what a press opens. */
const atWorkRow = (id: string, title: string, detail: string, state: 'asks' | 'working', minutesAgo: number) => ({
  id,
  title,
  detail,
  at: null,
  since: now - minutesAgo * minute,
  state,
  model: 'claude-code/opus',
  account: '',
  depth: 0,
  parent: '',
  command: { command: 'page.thread.open', input: { threadId: id, title } },
})

/** The groups a folded rail draws: what needs the person (a question, a failed turn), then what runs. */
const rail = (options: { readonly needs: number; readonly failed: number; readonly running: number }) => ({
  groups: [
    ...(options.needs === 0
      ? []
      : [
          {
            id: 'asks',
            title: 'Needs you',
            folded: false,
            rows: Array.from({ length: options.needs }, (_, at) =>
              atWorkRow(
                `rail-asks-${String(at)}`,
                ['Land the collapsed rail', 'Check the phone layout', 'Answer the council', 'Tidy the plan'][at % 4] ?? 'A thread that asks',
                'Asks you a question',
                'asks',
                at * 3 + 1,
              ),
            ),
          },
        ]),
    ...(options.failed === 0
      ? []
      : [
          {
            id: 'failed',
            title: 'Failed',
            folded: false,
            rows: Array.from({ length: options.failed }, (_, at) =>
              atWorkRow(
                `rail-failed-${String(at)}`,
                ['The unit run that stopped', 'A turn that lost its provider', 'Rebase that gave up', 'Build that broke'][at % 4] ?? 'A thread that failed',
                'The last turn failed',
                'asks',
                at * 4 + 2,
              ),
            ),
          },
        ]),
    ...(options.running === 0
      ? []
      : [
          {
            id: 'working',
            title: 'Working',
            folded: false,
            rows: Array.from({ length: options.running }, (_, at) =>
              atWorkRow(
                `rail-running-${String(at)}`,
                ['Write the rail test', 'Read the design rules', 'Measure the bundle', 'Name the words'][at % 4] ?? 'A thread that runs',
                'Using Read',
                'working',
                at * 2 + 1,
              ),
            ),
          },
        ]),
  ],
})

export default defineScenes({
  plugin: 'threads',
  scenes: [
    {
      id: 'threads-empty',
      label: 'No thread yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: answers({ threads: [], facts: [], counts: counts(), projects: [] }),
    },
    { id: 'threads-loading', label: 'Reading the threads', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'threads-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'threads.list', reply: { ok: false, error: 'ThreadsStorageFailure: database is locked. Check the SQLite file.' } }],
    },
    {
      id: 'threads-populated',
      label: 'A thread that asks, one running and an unread answer',
      state: 'populated',
      viewport: 'desktop',
      fixtures: listed,
    },
    { id: 'threads-phone', label: 'The same list on a phone, under its one-tap filters', state: 'phone', viewport: 'phone', fixtures: listed },
    // Over a folded sidebar's rail (`plugins/threads/src/ui/rail-threads.ts`): what a person loses sight of when the list
    // folds away, in 0, 3 and 12 threads — the last one showing how the rail says how many it leaves out.
    {
      id: 'threads-rail-none',
      label: 'Folded sidebar with nothing running and nothing waiting',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'threads.atWork', input: { includeFailed: true }, reply: { ok: true, output: { groups: [] } } }],
      drawsNothing: 'no thread runs and none needs the person, so the rail keeps its views alone',
    },
    {
      id: 'threads-rail-three',
      label: 'Folded sidebar with a question, a failed turn and a running turn',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'threads.atWork', input: { includeFailed: true }, reply: { ok: true, output: rail({ needs: 1, failed: 1, running: 1 }) } }],
    },
    {
      id: 'threads-rail-twelve',
      label: 'Folded sidebar with twelve threads that run or need you',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'threads.atWork', input: { includeFailed: true }, reply: { ok: true, output: rail({ needs: 4, failed: 4, running: 4 }) } }],
    },
  ],
})
