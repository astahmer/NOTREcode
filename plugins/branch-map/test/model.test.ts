import { assert, describe, it } from '@effect/vitest'
import { deriveBranches, type GraphRevision, type ThreadFacts, withinWindow } from '../src/model.ts'

const hour = 3_600_000

/**
 * A `vcs.log` answer in the shape the repository's agents leave it: main, a bookmarked stack with a thread workspace's
 * fresh working copy on top of its second branch, a conflicted workspace on main, a bookmark forking from the middle of
 * the first stack, an agent's workspace with no work yet, and a parked bookmark from last month.
 */
const revision = (
  commitId: string,
  parent: string,
  hours: number,
  fields: Partial<Pick<GraphRevision, 'description' | 'empty' | 'conflict' | 'immutable' | 'bookmarks' | 'workspaces'>> = {},
): GraphRevision => ({
  changeId: `change-${commitId}`,
  uniquePrefix: commitId.slice(0, 2),
  commitId,
  description: fields.description ?? `feat: ${commitId}`,
  timestamp: hours * hour,
  parents: [parent],
  bookmarks: fields.bookmarks ?? [],
  workspaces: fields.workspaces ?? [],
  empty: fields.empty ?? false,
  conflict: fields.conflict ?? false,
  immutable: fields.immutable ?? false,
})
const local = (name: string) => [{ name, remote: null }]
const workspace = (thread: string, label: string) => [{ name: `thread-${thread}`, label, thread }]

const graph: ReadonlyArray<GraphRevision> = [
  revision('aa01', 'root', 100, { immutable: true, bookmarks: [...local('main'), { name: 'main', remote: 'origin' }] }),
  revision('ab01', 'aa01', 101),
  revision('ab02', 'ab01', 102, { bookmarks: local('palette-scope') }),
  revision('ac01', 'ab02', 103),
  revision('ac02', 'ac01', 104, { workspaces: workspace('t-row', 'Palette row plate') }),
  revision('ac03', 'ac02', 105, { description: '', empty: true, workspaces: workspace('t-row', 'Palette row plate') }),
  revision('ad01', 'aa01', 103, { conflict: true, workspaces: workspace('t-jj', 'Rebase vcs-jj') }),
  revision('ae01', 'ab01', 104, { bookmarks: local('fix-scope-chip') }),
  revision('af01', 'aa01', 106, { description: '', empty: true, workspaces: workspace('t-new', 'Fresh thread') }),
  revision('ag01', 'aa01', 1, { bookmarks: local('keep/old-idea') }),
]

const facts: ThreadFacts = {
  working: new Set(['t-jj']),
  waiting: new Map([['t-row', 'Land on main now or wait for the palette stack?']]),
  landing: new Map(),
}

describe('deriveBranches', () => {
  const branches = deriveBranches({ revisions: graph, facts })
  const byName = new Map(branches.map(branch => [branch.name, branch]))

  it('ends a branch at each bookmark or workspace and leaves main and empty workspaces out', () => {
    assert.deepStrictEqual(branches.map(branch => branch.name).toSorted(), [
      'Palette row plate',
      'Rebase vcs-jj',
      'fix-scope-chip',
      'keep/old-idea',
      'palette-scope',
    ])
  })

  it('moves a workspace off its fresh working copy onto the work under it', () => {
    const row = byName.get('Palette row plate')
    assert.strictEqual(row?.id, 'change-ac02')
    assert.deepStrictEqual(
      row?.revisions.map(each => each.commitId),
      ['ac02', 'ac01'],
    )
    assert.deepStrictEqual(row?.thread, { id: 't-row', title: 'Palette row plate' })
  })

  it('keeps a working or waiting workspace with no work yet on main as a live branch', () => {
    const started = (live: ThreadFacts) =>
      deriveBranches({
        revisions: [...graph.slice(0, 1), revision('ah01', 'aa01', 107, { description: '', empty: true, workspaces: workspace('t-exec', 'Executor') })],
        facts: live,
      })
    const working = started({ ...facts, working: new Set(['t-exec']) })
    assert.deepStrictEqual(
      working.map(branch => [branch.name, branch.state, branch.revisions.length]),
      [['Executor', 'working', 1]],
    )
    assert.deepStrictEqual(
      started({ ...facts, waiting: new Map([['t-exec', 'Which file?']]) }).map(branch => branch.state),
      ['question'],
    )
    assert.deepStrictEqual(started(facts), [])
  })

  it('keeps a working workspace whose working copy already landed in main as a live branch at that revision', () => {
    const landedUnder = (live: ThreadFacts) =>
      deriveBranches({
        revisions: [
          revision('ai01', 'root', 90, { immutable: true, description: 'style: format', workspaces: workspace('t-mega', 'Megaland') }),
          revision('aa01', 'ai01', 100, { immutable: true, bookmarks: local('main') }),
        ],
        facts: live,
      })
    assert.deepStrictEqual(
      landedUnder({ ...facts, working: new Set(['t-mega']) }).map(branch => [branch.name, branch.state, branch.revisions.map(each => each.commitId)]),
      [['Megaland', 'working', ['ai01']]],
    )
    assert.deepStrictEqual(landedUnder(facts), [])
  })

  it('stacks a branch on the branch its revisions continue', () => {
    assert.strictEqual(byName.get('Palette row plate')?.parent, 'change-ab02')
    assert.strictEqual(byName.get('palette-scope')?.parent, null)
    assert.deepStrictEqual(
      byName.get('palette-scope')?.revisions.map(each => each.commitId),
      ['ab02', 'ab01'],
    )
  })

  it('stacks a branch forking from the middle of another on that branch, never sharing a revision', () => {
    assert.strictEqual(byName.get('fix-scope-chip')?.parent, 'change-ab02')
    const owners = branches.flatMap(branch => branch.revisions.map(each => each.commitId))
    assert.strictEqual(new Set(owners).size, owners.length)
  })

  it('colours each branch by state: the question first, then the conflict, then work', () => {
    assert.strictEqual(byName.get('Palette row plate')?.state, 'question')
    assert.strictEqual(byName.get('Palette row plate')?.question, 'Land on main now or wait for the palette stack?')
    assert.strictEqual(byName.get('Rebase vcs-jj')?.state, 'conflict')
    assert.strictEqual(byName.get('palette-scope')?.state, 'idle')
  })

  it('reads a queued bookmark as landing and a landing settled after its tip as landed, whatever thread holds it', () => {
    const queued = deriveBranches({ revisions: graph, facts: { ...facts, landing: new Map([['palette-scope', { status: 'queued', at: 0 }]]) } })
    assert.strictEqual(queued.find(branch => branch.name === 'palette-scope')?.state, 'landing')
    const landed = deriveBranches({
      revisions: graph,
      facts: {
        working: null,
        waiting: null,
        landing: new Map([
          ['fix-scope-chip', { status: 'landed', at: 200 * hour }],
          ['palette-scope', { status: 'landed', at: 101 * hour }],
        ]),
      },
    })
    assert.strictEqual(landed.find(branch => branch.name === 'fix-scope-chip')?.state, 'landed')
    // Work added after the landing is not what landed: the branch stays idle.
    assert.strictEqual(landed.find(branch => branch.name === 'palette-scope')?.state, 'idle')
  })

  it('times a branch from its oldest to its newest revision', () => {
    const row = byName.get('Palette row plate')
    assert.strictEqual(row?.forkAt, 103 * hour)
    assert.strictEqual(row?.tipAt, 104 * hour)
  })

  it('keeps work off main even when the repository makes other workspaces immutable', () => {
    // `immutable_heads()` with `working_copies() ~ @`: every other workspace's working copy and its ancestors read immutable.
    const elsewhere = graph.map(each => (each.commitId === 'ag01' ? each : { ...each, immutable: true }))
    const names = (revisions: ReadonlyArray<GraphRevision>) =>
      deriveBranches({ revisions, facts })
        .map(branch => [branch.name, branch.state, branch.thread?.id ?? null])
        .toSorted()
    assert.deepStrictEqual(names(elsewhere), names(graph))
  })
})

describe('withinWindow', () => {
  const branches = deriveBranches({ revisions: graph, facts })

  it('drops parked branches older than the window, keeps live ones and the stacks they stand on', () => {
    const kept = withinWindow(branches, 103.5 * hour).map(branch => branch.name)
    assert.notInclude(kept, 'keep/old-idea')
    assert.include(kept, 'Rebase vcs-jj')
    // `palette-scope` is older than the window, but a branch in the window stands on it.
    assert.include(kept, 'palette-scope')
  })
})
