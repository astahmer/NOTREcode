import { questionsList } from '@notrecode/agent-loop/questions'
import { delegationRunning } from '@notrecode/delegation/contracts'
import { landingQueue } from '@notrecode/integration-queue/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { runsList } from '@notrecode/runs/contracts'
import { vcsLog } from '@notrecode/workspace/contracts'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { branchMapCounts, branchMapRead } from '../src/contracts.ts'
import { branchMapPlugin } from '../src/index.ts'
import { countsOf } from '../src/model.ts'

/**
 * `branchMap.read` joins four owners' reads. These fixtures stand in for the workspace, runs, agent-loop and
 * integration-queue plugins: each contributes the `impl` of its own operation, so the join, the window and what a
 * missing owner leaves unknown are tested through the kernel without a repository.
 */

const hour = 3_600_000
const now = 400 * hour

type LogOutput = typeof vcsLog.output.Type
type Revision = LogOutput['revisions'][number]

const graph = { lane: 0, color: 0, laneCount: 1, incoming: [], passing: [], outgoing: [] }
const revision = (commitId: string, parent: string, hours: number, fields: Partial<Revision> = {}): Revision => ({
  changeId: `change-${commitId}`,
  shortId: commitId.slice(0, 4),
  uniquePrefix: commitId.slice(0, 2),
  commitId,
  description: `feat: ${commitId}`,
  empty: false,
  author: 'agent',
  timestamp: hours * hour,
  parents: [parent],
  bookmarks: [],
  tags: [],
  workspaces: [],
  workingCopy: false,
  conflict: false,
  immutable: false,
  graph,
  ...fields,
})
const workspace = (thread: string, label: string) => [{ name: `thread-${thread}`, label, thread }]

const log = (vcs: 'jj' | 'git'): LogOutput => ({
  root: '/repo',
  vcs,
  revset: 'work',
  truncated: false,
  landmarks: [{ id: 'trunk', label: 'main', changeId: 'change-aa01' }],
  checkout: { kind: 'root', name: 'default', repository: '/repo' },
  workspaceRemoved: null,
  revisions: [
    revision('aa01', 'root', 300, { immutable: true, bookmarks: [{ name: 'main', remote: null }] }),
    revision('ab01', 'aa01', 390, { workspaces: workspace('t-ask', 'Palette row plate') }),
    revision('ac01', 'ab01', 395, { workspaces: workspace('t-work', 'Stacked work') }),
    revision('ad01', 'aa01', 396, { bookmarks: [{ name: 'l-land-me', remote: null }], workspaces: workspace('t-land', 'Land me') }),
    revision('ae01', 'aa01', 10, { bookmarks: [{ name: 'keep/old', remote: null }] }),
  ],
})

const run = (threadId: string) => ({
  runId: `run-${threadId}`,
  kind: 'agent-turn',
  threadId,
  state: 'running' as const,
  reason: null,
  pendingApproval: null,
  pendingWait: null,
  createdAt: now,
  updatedAt: now,
})

/** A lead's running subagent; `threadId` is null for a CLI's own, which has no thread. */
const subagent = (threadId: string | null) => ({
  source: threadId === null ? ('cli' as const) : ('notrecode' as const),
  id: `child-${String(threadId)}`,
  name: 'suite',
  task: 'Run the suite',
  state: 'running' as const,
  result: null,
  detail: null,
  current: null,
  steps: [],
  model: null,
  startedAt: now,
  finishedAt: null,
  threadId,
  callId: null,
  retryBlockedBy: null,
  parent: null,
  depth: 0,
})

const question = (threadId: string, text: string) => ({
  id: `q-${threadId}`,
  askedBy: 'agent',
  recipient: 'person',
  threadId,
  question: text,
  options: [],
  multiSelect: false,
  allowCustom: true,
  preview: null,
  status: 'open' as const,
  answer: null,
  links: [],
  createdAt: now,
  expiresAt: now + hour,
})

const queued = (bookmark: string) => ({
  position: 1,
  id: '',
  bookmark,
  status: 'running' as const,
  since: '2026-12-17 10:00:00',
  sinceAt: null,
  seq: null,
  detail: null,
  lane: 1,
  lander: 'cascade',
  gate: null,
  firstRed: null,
  sha: null,
  reds: [],
  by: null,
  attention: null,
})

/** With `behind`, the repository has a `main@origin` that many revisions ahead of local main, and answers the two ranges. */
const logFor = (options: { readonly vcs: 'jj' | 'git'; readonly behind?: number; readonly landedUnder?: boolean }, revset: string | undefined): LogOutput => {
  const base = log(options.vcs)
  if (revset?.startsWith('working_copies()') === true)
    return {
      ...base,
      revset,
      revisions: options.landedUnder === true ? [revision('a901', 'root', 200, { immutable: true, workspaces: workspace('t-work', 'Megaland') })] : [],
    }
  if (options.behind === undefined) return base
  const withRemote = {
    ...base,
    landmarks: [...base.landmarks, { id: 'trunk-remote' as const, label: 'main@origin', changeId: 'change-zz01' }],
    revisions: [revision('zz01', 'aa01', 390, { bookmarks: [{ name: 'main', remote: 'origin' }] }), ...base.revisions],
  }
  if (revset === 'main..main@origin') return { ...withRemote, revset, revisions: base.revisions.slice(0, options.behind) }
  if (revset === 'main@origin..main') return { ...withRemote, revset, revisions: [] }
  return withRemote
}

/** The owners of the four reads; `owners` names the ones present, as plugins a person turned on. */
const ownersPlugin = (options: {
  readonly vcs: 'jj' | 'git'
  readonly owners: ReadonlyArray<'runs' | 'questions' | 'landing'>
  readonly behind?: number
  /** A working workspace whose working copy already landed deeper in main than the work read lists. */
  readonly landedUnder?: boolean
  /** The subagents at work, by the thread that started them; present turns the delegation owner on. */
  readonly subagents?: Readonly<Record<string, ReadonlyArray<ReturnType<typeof subagent>>>>
  /** Counts the repository reads, to tell an answer from the last read from a new one. */
  readonly reads?: { count: number }
  /** Keeps each repository read's input. */
  readonly asked?: Array<typeof vcsLog.input.Type>
}) =>
  definePlugin({
    id: 'branch-map-owners',
    version: '1.0.0',
    operations: [
      vcsLog,
      ...(options.owners.includes('runs') ? [runsList] : []),
      ...(options.owners.includes('questions') ? [questionsList] : []),
      ...(options.owners.includes('landing') ? [landingQueue] : []),
      ...(options.subagents === undefined ? [] : [delegationRunning]),
    ],
    setup: Effect.sync(() => [
      whenLoaded(
        contribute(vcsLog).impl({
          name: 'fixture',
          run: input =>
            Effect.sync(() => {
              options.asked?.push(input)
              if (options.reads !== undefined && input.revset === undefined) options.reads.count += 1
              return logFor(options, input.revset)
            }),
        }),
      ),
      ...(options.owners.includes('runs') ? [whenLoaded(contribute(runsList).impl({ name: 'fixture', run: () => Effect.succeed([run('t-work')]) }))] : []),
      ...(options.owners.includes('questions')
        ? [whenLoaded(contribute(questionsList).impl({ name: 'fixture', run: () => Effect.succeed([question('t-ask', 'Keep the old row height?')]) }))]
        : []),
      ...(options.owners.includes('landing')
        ? [whenLoaded(contribute(landingQueue).impl({ name: 'fixture', run: () => Effect.succeed({ entries: [queued('l-land-me')], open: [] }) }))]
        : []),
      ...(options.subagents === undefined
        ? []
        : [
            whenLoaded(
              contribute(delegationRunning).impl({
                name: 'fixture',
                run: input =>
                  Effect.succeed(
                    input.threads.flatMap(threadId => {
                      const children = options.subagents?.[threadId]
                      return children === undefined ? [] : [{ threadId, runId: `run-${threadId}`, children }]
                    }),
                  ),
              }),
            ),
          ]),
    ]),
  })

const readWith = (options: Parameters<typeof ownersPlugin>[0], input: typeof branchMapRead.input.Type = {}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now)
    const kernel = yield* makeKernel([ownersPlugin(options), branchMapPlugin()])
    return yield* kernel.invoke(branchMapRead, input)
  })

describe('branchMap.read', () => {
  it.effect('joins the graph with who works, who waits and what lands, and keeps the window', () =>
    Effect.gen(function* () {
      const map = yield* readWith({ vcs: 'jj', owners: ['runs', 'questions', 'landing'] })
      const byName = new Map(map.branches.map(branch => [branch.name, branch]))
      assert.strictEqual(map.trunk, 'main')
      assert.deepStrictEqual(map.branches.map(branch => branch.name).toSorted(), ['Palette row plate', 'Stacked work', 'l-land-me'])
      assert.strictEqual(byName.get('Palette row plate')?.state, 'question')
      assert.strictEqual(byName.get('Palette row plate')?.question, 'Keep the old row height?')
      assert.strictEqual(byName.get('Stacked work')?.state, 'working')
      assert.strictEqual(byName.get('Stacked work')?.parent, 'change-ab01')
      assert.strictEqual(byName.get('l-land-me')?.state, 'landing')
      assert.deepStrictEqual(map.sources.map(source => [source.source, source.state]).toSorted(), [
        ['landing', 'ok'],
        ['questions', 'ok'],
        ['runs', 'ok'],
        ['vcs', 'ok'],
      ])
      const wide = yield* readWith({ vcs: 'jj', owners: [] }, { windowDays: 90 })
      assert.include(
        wide.branches.map(branch => branch.name),
        'keep/old',
      )
    }),
  )

  it.effect('shows a working workspace whose working copy already landed deeper in main', () =>
    Effect.gen(function* () {
      const map = yield* readWith({ vcs: 'jj', owners: ['runs'], landedUnder: true })
      assert.deepStrictEqual(
        map.branches.filter(branch => branch.name === 'Megaland').map(branch => [branch.state, branch.revisions.map(each => each.commitId)]),
        [['working', ['a901']]],
      )
    }),
  )

  it.effect('shows a branch as working while a subagent works in its folder, not while one works in a folder of its own', () =>
    Effect.gen(function* () {
      const stateOf = (children: ReadonlyArray<ReturnType<typeof subagent>>) =>
        readWith({ vcs: 'jj', owners: ['runs'], subagents: { 't-land': children } }).pipe(
          Effect.map(map => map.branches.find(branch => branch.name === 'l-land-me')?.state),
        )
      assert.strictEqual(yield* stateOf([subagent('t-child')]), 'working')
      assert.strictEqual(yield* stateOf([subagent(null)]), 'working', "a CLI's own subagent")
      assert.strictEqual(yield* stateOf([subagent('t-work')]), 'idle', 'the subagent has its own branch')
      assert.strictEqual(yield* stateOf([]), 'idle')
    }),
  )

  it.effect('counts where local main stands against main@origin, and leaves it unknown with no remote', () =>
    Effect.gen(function* () {
      const behind = yield* readWith({ vcs: 'jj', owners: [], behind: 2 })
      // The remote head is not in the work read: its time is the newest of the revisions only it holds.
      assert.deepStrictEqual(behind.trunkSync, { remote: 'main@origin', ahead: 0, behind: 2, at: 300 * hour, remoteAt: 390 * hour })
      const local = yield* readWith({ vcs: 'jj', owners: [] })
      assert.isNull(local.trunkSync)
    }),
  )

  it.effect('counts branch changes from the remote trunk head when the log lists it, else the local trunk', () =>
    Effect.gen(function* () {
      const behind = yield* readWith({ vcs: 'jj', owners: [], behind: 2 })
      assert.strictEqual(behind.trunkCommit, 'zz01')
      const local = yield* readWith({ vcs: 'jj', owners: [] })
      assert.strictEqual(local.trunkCommit, 'aa01')
    }),
  )

  it.effect('reports an owner that is off as unknown, never as idle work', () =>
    Effect.gen(function* () {
      const map = yield* readWith({ vcs: 'jj', owners: ['runs'] })
      assert.deepStrictEqual(
        map.sources.filter(source => source.state !== 'ok').toSorted((a, b) => a.source.localeCompare(b.source)),
        [
          { source: 'landing', state: 'unavailable', message: 'landing.queue is off: turn on its plugin to see these states.' },
          { source: 'questions', state: 'unavailable', message: 'questions.list is off: turn on its plugin to see these states.' },
        ],
      )
      assert.strictEqual(map.branches.find(branch => branch.name === 'Stacked work')?.state, 'working')
    }),
  )

  it.effect('withholds a source the caller’s grant does not cover, without reading it', () =>
    Effect.gen(function* () {
      const map = yield* readWith({ vcs: 'jj', owners: ['runs', 'questions', 'landing'] }).pipe(
        Effect.provideService(CallerGrant, new Set(['branchMap.read', 'vcs.log', 'runs.list'])),
      )
      assert.deepStrictEqual(
        map.sources.filter(source => source.state !== 'ok').toSorted((a, b) => a.source.localeCompare(b.source)),
        [
          { source: 'landing', state: 'unavailable', message: 'Your access does not include landing.queue; its states show as unknown.' },
          { source: 'questions', state: 'unavailable', message: 'Your access does not include questions.list; its states show as unknown.' },
        ],
      )
      assert.notStrictEqual(map.branches.find(branch => branch.name === 'Palette row plate')?.state, 'question')
    }),
  )

  it.effect('refuses a git repository with the next step', () =>
    Effect.gen(function* () {
      const error = yield* readWith({ vcs: 'git', owners: [] }).pipe(Effect.flip)
      assert.strictEqual(error._tag, 'BranchMapUnavailable')
      assert.match(error._tag === 'BranchMapUnavailable' ? error.hint : '', /project uses jj/)
    }),
  )

  it.effect('reads only what jj recorded, on every read of the repository', () =>
    Effect.gen(function* () {
      const asked: Array<typeof vcsLog.input.Type> = []
      yield* TestClock.setTime(now)
      const kernel = yield* makeKernel([ownersPlugin({ vcs: 'jj', owners: [], behind: 2, asked }), branchMapPlugin()])
      yield* kernel.invoke(branchMapRead, {})
      assert.deepStrictEqual(
        asked.map(input => input.recordedOnly),
        [true, true, true, true],
        'the work view, the landed working copies and both sides of the trunk count',
      )
    }),
  )

  // 2026-12-27: each count listed both sides of the trunk, up to 500 revisions each, and dropped them.
  it.effect('counts without reading how far the trunk is from its remote, and says the same as the map', () =>
    Effect.gen(function* () {
      const asked: Array<typeof vcsLog.input.Type> = []
      yield* TestClock.setTime(now)
      const kernel = yield* makeKernel([ownersPlugin({ vcs: 'jj', owners: ['runs', 'questions', 'landing'], behind: 2, asked }), branchMapPlugin()])
      const counts = yield* kernel.invoke(branchMapCounts, {})
      assert.deepStrictEqual(
        asked.filter(input => input.revset?.includes('main@origin..') === true || input.revset?.includes('..main@origin') === true),
        [],
      )
      assert.lengthOf(asked, 2, 'the work view and the landed working copies')
      assert.deepStrictEqual(counts, countsOf(yield* kernel.invoke(branchMapRead, {})))
    }),
  )

  it.effect('counts the branches like the chips, answering from the last read for 30 seconds and reading again behind a stale one', () =>
    Effect.gen(function* () {
      const reads = { count: 0 }
      yield* TestClock.setTime(now)
      const kernel = yield* makeKernel([ownersPlugin({ vcs: 'jj', owners: ['runs', 'questions', 'landing'], reads }), branchMapPlugin()])
      const first = yield* kernel.invoke(branchMapCounts, {})
      assert.deepStrictEqual(first, {
        root: '/repo',
        question: 1,
        conflict: 0,
        landing: 1,
        working: 1,
        live: 3,
        parked: 0,
        states: [
          { label: 'Waiting on you', mark: 'waiting', branches: 1 },
          { label: 'Landing', mark: 'running', branches: 1 },
          { label: 'Working', mark: 'running', branches: 1 },
        ],
        readAt: now,
      })
      yield* TestClock.adjust(29_000)
      assert.deepStrictEqual(yield* kernel.invoke(branchMapCounts, {}), first)
      assert.strictEqual(reads.count, 1)
      yield* TestClock.adjust(2_000)
      assert.deepStrictEqual(yield* kernel.invoke(branchMapCounts, {}), first)
      const refreshed = yield* kernel.invoke(branchMapCounts, {}).pipe(Effect.repeat({ until: counts => counts.readAt !== now, times: 1_000 }))
      assert.strictEqual(refreshed.readAt, now + 31_000)
      assert.strictEqual(reads.count, 2)
    }),
  )
})
