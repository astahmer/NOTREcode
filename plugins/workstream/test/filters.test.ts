import { assert, describe, it } from '@effect/vitest'
import { WorkstreamBoard, WorkstreamFilters, WorkstreamMarkdown, type WorkFile } from '@notrecode/workstream'

/**
 * The board's filters are its operation input, not a CLI trick (owner 2026-12-08): the same stage, needs-you, kind,
 * workstream, plan, project, query and limit narrow `workstream.board` for every channel, and the answer says where the
 * person's own work is (`next`) and the command that does it. Groups put what the person owes first, then one group per
 * stage, so the CLI and the TUI render the same projection.
 */

const hour = 3_600_000
const now = Date.UTC(2026, 11, 7, 12, 0, 0)
const project = '/dev/notrecode'

const parse = (path: string, text: string): WorkFile => {
  const file = WorkstreamMarkdown.parse({ path, text })
  if (file === undefined) throw new Error(`${path} is not a work file`)
  return file
}

const workstream = parse('plans/work/files.md', ['---', 'work: workstream', 'id: ws000001', '---', '', '# Files panel', ''].join('\n'))
const plan = parse(
  'plans/work/files-plan.md',
  [
    '---',
    'work: plan',
    'id: pn000001',
    'workstream: ws000001',
    '---',
    '',
    '# Highlighting',
    '',
    '- [ ] Landed line ^tm000001',
    '- [ ] Built line ^tm000002',
    '- [ ] Advanced line ^tm000003',
    '- [ ] Untouched line ^tm000004',
    '- [ ] Threaded line ^tm000005',
    '- [x] Ticked line ^tm000006',
    '- [ ] **NOT STARTED** Status line ^tm000007',
    '',
  ].join('\n'),
)
const asks = parse(
  'plans/work/asks.md',
  [
    '---',
    'work: workstream',
    'id: ws000002',
    '---',
    '',
    '# Asks',
    '',
    '- [ ] Open ask ^ak000001 state:open seen:#1',
    '- [ ] Answered ask ^ak000002 state:answered seen:#2 answer:#3',
    '- [ ] Built ask ^ak000003 state:built seen:#4 rev:bbbbbbbb',
    '- [ ] Landed ask ^ak000004 state:landed seen:#5 rev:cccccccc',
    '- [ ] Declined ask ^ak000005 state:declined seen:#6 reason:"not now"',
    '- [ ] Duplicate ask ^ak000006 state:open seen:#7 dupe:ak000001',
    '- [ ] Decide ask ^ak000007 state:decided seen:#8 answer:#9 owner:person',
    '- [ ] Answered for the person ^ak000009 state:answered seen:#11 answer:#12 owner:person',
    '- [ ] **IN FLIGHT** Status ask ^ak000008 state:open seen:#10',
    '',
  ].join('\n'),
)

const revision = (over: { commit: string; onTrunk: boolean; at: number; description: string }) => ({ change: `ch${over.commit}`, ...over })

const revisions = [
  revision({
    commit: 'aaaaaaaa1111',
    onTrunk: true,
    at: now - 30 * hour,
    description: 'feat: highlight\n\nWork-Done: tm000001\nChangelog: Highlighted lines stay lit',
  }),
  revision({ commit: 'dddddddd1111', onTrunk: true, at: now - 20 * hour, description: 'feat: half\n\nWork-Item: tm000003\nChangelog: none' }),
  revision({ commit: 'bbbbbbbb1111', onTrunk: false, at: now - 26 * hour, description: 'feat: built\n\nWork-Done: tm000002' }),
  revision({ commit: 'cccccccc1111', onTrunk: true, at: now - 50 * hour, description: 'feat: ask landed\n\nChangelog: Reveal a Finder' }),
]

const threads = new Map([
  ['tm000005', [{ id: 't-1', title: 'Highlight' }]],
  ['ak000003', [{ id: 't-2', title: 'Finder' }]],
])
const queue = new Map([['t-2', { position: 2, status: 'queued' }]])

const compute = (filter?: Parameters<typeof WorkstreamBoard.compute>[0]['filter']) =>
  WorkstreamBoard.compute({ project, files: [workstream, plan, asks], revisions, threads, queue, now, since: now - 7 * 24 * hour, filter })

const ids = (rows: ReadonlyArray<{ readonly id: string }>): ReadonlyArray<string> => rows.map(row => row.id)

describe('WorkstreamFilters', () => {
  it('narrows the board by stage, kind, workstream, plan, project and a text query', () => {
    assert.deepStrictEqual(ids(compute({ stage: ['built'] }).rows), ['tm000002', 'ak000003'])
    assert.deepStrictEqual(ids(compute({ kind: 'ask' }).rows).includes('tm000001'), false, 'kind ask drops every item')
    assert.deepStrictEqual(ids(compute({ kind: 'item' }).rows), ['tm000001', 'tm000002', 'tm000003', 'tm000004', 'tm000005', 'tm000006', 'tm000007'])
    assert.deepStrictEqual(ids(compute({ workstream: 'ws000002' }).rows), [
      'ak000001',
      'ak000002',
      'ak000003',
      'ak000004',
      'ak000005',
      'ak000007',
      'ak000009',
      'ak000008',
    ])
    assert.deepStrictEqual(ids(compute({ workstream: 'Asks' }).rows), ids(compute({ workstream: 'ws000002' }).rows), 'a workstream title narrows like its id')
    assert.deepStrictEqual(ids(compute({ plan: 'pn000001' }).rows), ['tm000001', 'tm000002', 'tm000003', 'tm000004', 'tm000005', 'tm000006', 'tm000007'])
    assert.strictEqual(ids(compute({ project: 'notrecode' }).rows).length, 15, 'the project name narrows like its root')
    assert.deepStrictEqual(ids(compute({ project: '/elsewhere' }).rows), [])
    assert.deepStrictEqual(ids(compute({ query: 'built ask' }).rows), ['ak000003'], 'the query reads the title, the id and the crumbs')
    assert.deepStrictEqual(ids(compute({ query: 'ak000004' }).rows), ['ak000004'], 'an id is a query')
  })

  it('needs-you keeps what the person owes, and the groups put it first without repeating a row', () => {
    const all = compute({ needsYou: true })
    assert.deepStrictEqual(ids(all.rows), ['ak000009'], 'only the decision waits for the person; a landed ask is done for them')
    assert.deepStrictEqual(
      all.groups.map(group => [group.id, ids(group.rows)]),
      [['needs-you', ['ak000009']]],
      'the narrow answer is one needs-you group',
    )
    const board = compute()
    assert.deepStrictEqual(
      board.groups.map(group => group.id),
      ['needs-you', 'queued', 'in-progress', 'built', 'landed', 'closed'],
      'needs you first, then one group per stage in pipeline order',
    )
    const flattened = board.groups.flatMap(group => ids(group.rows))
    assert.deepStrictEqual([...flattened].sort(), [...ids(board.rows)].sort(), 'every row is in exactly one group')
    assert.deepStrictEqual(ids(board.groups.find(group => group.id === 'needs-you')?.rows ?? []), ['ak000009'])
    assert.deepStrictEqual(ids(board.groups.find(group => group.id === 'built')?.rows ?? []), ['tm000002', 'ak000003'])
  })

  it('names the next action and the command that does it', () => {
    const rows = compute().rows
    const landed = rows.find(row => row.id === 'ak000004')
    const decide = rows.find(row => row.id === 'ak000009')
    assert.isNull(landed?.next, 'a landed ask owes the person nothing')
    assert.strictEqual(decide?.next, 'decide')
    assert.match(decide?.command ?? '', /^notre workstream asks decide ak000009 --words/u)
    assert.isNull(rows.find(row => row.id === 'tm000004')?.next, 'an item that waits on nobody owes the person nothing')
    assert.isNull(rows.find(row => row.id === 'tm000004')?.command)
  })

  it('calls a project by its repository, apart from a second clone, and finds it by that name', () => {
    const named = WorkstreamFilters.nameProjects([
      { root: '/dev/checkout', repository: 'acme/NOTREcode' },
      { root: '/dev/site', repository: null },
      { root: '/dev/fork', repository: 'other/NOTREcode' },
    ])
    assert.deepStrictEqual(
      named.map(project => project.name),
      ['NOTREcode (checkout)', 'site', 'NOTREcode (fork)'],
    )
    const one = WorkstreamFilters.nameProjects([{ root: '/dev/checkout', repository: 'acme/NOTREcode' }])
    for (const project of ['NOTREcode', 'acme/notrecode']) assert.strictEqual(WorkstreamFilters.byRoot({ project }, one).project, '/dev/checkout')
    assert.strictEqual(WorkstreamFilters.byRoot({ project: 'checkout' }, one).project, 'checkout', 'a folder name is left to the filter')
  })

  it('limits after filtering, never before', () => {
    const limited = compute({ kind: 'ask', limit: 2 })
    assert.deepStrictEqual(ids(limited.rows), ['ak000001', 'ak000002'])
    assert.strictEqual(limited.groups.flatMap(group => group.rows).length, 2)
    assert.strictEqual(ids(compute({ stage: ['built'], limit: 1 }).rows).length, 1, 'a stage filter runs before the limit')
  })

  it('reads the TUI typed filter into the same input the flags set', () => {
    assert.deepStrictEqual(WorkstreamFilters.parse('stage:built,landed needs-you kind:ask finder limit:5'), {
      stage: ['built', 'landed'],
      needsYou: true,
      kind: 'ask',
      query: 'finder',
      limit: 5,
    })
    assert.deepStrictEqual(WorkstreamFilters.parse('workstream:ws000002 plan:pn000001 project:notrecode'), {
      workstream: 'ws000002',
      plan: 'pn000001',
      project: 'notrecode',
    })
    assert.deepStrictEqual(WorkstreamFilters.parse('diffs flat or folder tree'), { query: 'diffs flat or folder tree' })
    assert.deepStrictEqual(WorkstreamFilters.parse(''), {}, 'an empty filter narrows nothing')
  })
})

describe('work titles', () => {
  it('drops the roadmap status mark from a checklist title', () => {
    const roadmap = parse(
      'plans/work/open-work.md',
      [
        '---',
        'work: workstream',
        'id: ws000003',
        '---',
        '',
        '# Roadmap',
        '',
        '- [ ] **NOT STARTED** Images reach Claude Code ^tm000008',
        '- [ ] **IN FLIGHT** Starters off by default ^tm000009',
        '- [ ] **LANDED** A widget nobody opened ^tm000010',
        '',
      ].join('\n'),
    )
    assert.deepStrictEqual(
      roadmap.items.map(item => item.title),
      ['Images reach Claude Code', 'Starters off by default', 'A widget nobody opened'],
      'the title drops the roadmap status word',
    )
    assert.deepStrictEqual(
      roadmap.items.map(item => item.text),
      ['**NOT STARTED** Images reach Claude Code', '**IN FLIGHT** Starters off by default', '**LANDED** A widget nobody opened'],
      'the line as written stays searchable',
    )
    assert.deepStrictEqual(asks.asks.find(ask => ask.id === 'ak000008')?.title, 'Status ask', 'an ask title drops it too')
  })
})
