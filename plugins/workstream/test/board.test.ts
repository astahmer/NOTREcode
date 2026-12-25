import { assert, describe, it } from '@effect/vitest'
import { WorkstreamBoard, WorkstreamMarkdown, type WorkFile } from '@notrecode/workstream'

/**
 * `workstream.board` stages every item and ask the same way, from evidence only: an item is landed once a `Work-Done`
 * names it on trunk, built once a commit off trunk names it, in progress once a thread works on it or a trunk commit
 * advanced it; an ask follows its `rev:` commits the same way. What the person owes (decide, close) is a second axis.
 */

const hour = 3_600_000
const now = Date.UTC(2026, 11, 7, 12, 0, 0)
const project = '/repo'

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
    '- [ ] **NOT STARTED** Untouched `line` — queue C ^tm000004',
    '- [ ] Threaded line ^tm000005',
    '- [x] Ticked line ^tm000006',
    '- [ ] **IN FLIGHT** `notre chat --permission-mode` — `typwxyuu` in agent-web-ux ^tm000007',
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
    '  - question: Which one?',
    '  - option A: this',
    '  - option B: that',
    '  - recommended: A',
    '  - decision: B by owner on 2026-12-08',
    '- [ ] Answered for the person ^ak000008 state:answered seen:#10 answer:#11 owner:person',
    '',
  ].join('\n'),
)

const revision = (over: { commit: string; onTrunk: boolean; at: number; description: string }) => ({ change: `ch${over.commit}`, ...over })

const revisions = [
  revision({
    commit: 'aaaaaaaa1111',
    onTrunk: true,
    at: now - 30 * hour,
    description: 'feat(editor): highlight\n\nWork-Done: tm000001\nChangelog: Highlighted lines stay lit',
  }),
  revision({ commit: 'dddddddd1111', onTrunk: true, at: now - 20 * hour, description: 'feat: half\n\nWork-Item: tm000003\nChangelog: none' }),
  revision({ commit: 'bbbbbbbb1111', onTrunk: false, at: now - 26 * hour, description: 'feat: built\n\nWork-Done: tm000002' }),
  revision({
    commit: 'cccccccc1111',
    onTrunk: true,
    at: now - 50 * hour,
    description: 'feat: ask landed\n\nChangelog: Reveal in Finder\nChangelog: Copy path',
  }),
]

const compute = () =>
  WorkstreamBoard.compute({
    project,
    files: [workstream, plan, asks],
    revisions,
    threads: new Map([
      ['tm000005', [{ id: 't-1', title: 'Highlight' }]],
      ['ak000003', [{ id: 't-2', title: 'Finder' }]],
    ]),
    queue: new Map([['t-2', { position: 2, status: 'queued' }]]),
    now,
    since: now - 7 * 24 * hour,
  })

const stageOf = (id: string) => {
  const row = compute().rows.find(each => each.id === id)
  return row === undefined ? undefined : `${row.stage}/${row.state}`
}

describe('WorkstreamBoard', () => {
  it('stages items from trailers on and off trunk, from threads, and from the author’s own IN FLIGHT', () => {
    assert.deepStrictEqual(['tm000001', 'tm000002', 'tm000003', 'tm000004', 'tm000005', 'tm000006', 'tm000007'].map(stageOf), [
      'landed/done',
      'built/open',
      'in-progress/partial',
      'queued/open',
      'in-progress/open',
      'queued/claimed',
      'in-progress/open',
    ])
  })

  it('stages asks from their commits, skips duplicates, and names what the person owes', () => {
    const rows = compute().rows
    assert.deepStrictEqual(['ak000001', 'ak000002', 'ak000003', 'ak000004', 'ak000005', 'ak000007', 'ak000008'].map(stageOf), [
      'queued/open',
      'in-progress/answered',
      'built/built',
      'landed/landed',
      'closed/declined',
      'in-progress/decided',
      'in-progress/answered',
    ])
    assert.isUndefined(rows.find(row => row.id === 'ak000006'))
    // A landed ask no longer needs the person (owner, 2026-12-18): it is done, not waiting on a close.
    assert.isNull(rows.find(row => row.id === 'ak000004')?.attention)
    assert.strictEqual(rows.find(row => row.id === 'ak000004')?.stageText, 'Landed')
    assert.notInclude(
      WorkstreamBoard.groups(rows)
        .find(group => group.id === 'needs-you')
        ?.rows.map(row => row.id) ?? [],
      'ak000004',
    )
    assert.deepStrictEqual(rows.find(row => row.id === 'ak000008')?.attention, { action: 'decide' })
    assert.deepStrictEqual(rows.find(row => row.id === 'ak000007')?.questions, [
      {
        question: 'Which one?',
        options: [
          { label: 'A', text: 'this' },
          { label: 'B', text: 'that' },
        ],
        recommended: 'A',
        decision: { option: 'B', date: '2026-12-08', by: 'owner' },
      },
    ])
    assert.isNull(rows.find(row => row.id === 'ak000007')?.attention, 'a decided ask waits on the build, not on the person')
    assert.isNull(rows.find(row => row.id === 'ak000002')?.attention)
  })

  it('carries the crumb, threads, queue place and stalled handoff of a row', () => {
    const rows = compute().rows
    const built = rows.find(row => row.id === 'ak000003')
    assert.deepStrictEqual(built?.queue, { position: 2, status: 'queued' })
    assert.deepStrictEqual(built?.threads, [{ id: 't-2', title: 'Finder' }])
    assert.deepStrictEqual(built?.stalled, { kind: 'built-not-landed', since: now - 26 * hour })
    assert.deepStrictEqual(built?.commits, [{ id: 'bbbbbbbb', onTrunk: false, at: now - 26 * hour }])
    const item = rows.find(row => row.id === 'tm000001')
    assert.deepStrictEqual(item?.workstream, { id: 'ws000001', title: 'Files panel' })
    assert.deepStrictEqual(item?.plan, { id: 'pn000001', title: 'Highlighting' })
    assert.deepStrictEqual(item?.commits, [{ id: 'aaaaaaaa1111', onTrunk: true, at: now - 30 * hour }])
  })

  it('names the threads a row was written in, with the message, and takes no stage, owner or queue place from them', () => {
    const board = WorkstreamBoard.compute({
      project,
      files: [workstream, plan, asks],
      revisions,
      threads: new Map([['ak000003', [{ id: 't-2', title: 'Finder' }]]]),
      writtenIn: new Map([
        ['ak000001', [{ id: 't-7', title: 'Requests' }]],
        // Its duplicate has no row: its source shows on the ask it repeats, with its own message.
        [
          'ak000006',
          [
            { id: 't-7', title: 'Requests' },
            { id: 't-8', title: 'Again' },
          ],
        ],
        ['ak000003', [{ id: 't-2', title: 'Finder' }]],
        ['tm000004', [{ id: 't-7', title: 'Requests' }]],
      ]),
      queue: new Map([['t-7', { position: 1, status: 'queued' }]]),
      now,
      since: now - 7 * 24 * hour,
    })
    const of = (id: string) => board.rows.find(row => row.id === id)
    assert.deepStrictEqual(of('ak000001')?.writtenIn, [
      { id: 't-7', title: 'Requests', seq: 1 },
      { id: 't-8', title: 'Again', seq: 7 },
    ])
    assert.deepStrictEqual([of('ak000001')?.stage, of('ak000001')?.threads, of('ak000001')?.queue], ['queued', [], null])
    assert.deepStrictEqual(of('tm000004')?.writtenIn, [{ id: 't-7', title: 'Requests' }], 'an item records no message')
    assert.strictEqual(of('tm000004')?.stage, 'queued')
    assert.isUndefined(of('ak000003')?.writtenIn, 'a thread that works on the row is not named a second time')
  })

  it('gives a row its title, the author status it stages by, and the line as the sheet note', () => {
    const row = compute().rows.find(each => each.id === 'tm000004')
    assert.deepStrictEqual([row?.title, row?.label], ['Untouched line', 'Not started'])
    assert.strictEqual(row?.text, '**NOT STARTED** Untouched `line` — queue C', 'the written line stays for search')
    assert.strictEqual(row?.note, 'Untouched line — queue C', 'the sheet reads the line’s own words, not its marks')
  })

  // The changelog's line details name each revision's change id and the work items it advanced (owner 2026-12-12).
  it('lists one changelog entry per landed commit in the window, without none, with its change id and work items', () => {
    assert.deepStrictEqual(compute().changelog, [
      {
        project,
        commit: 'aaaaaaaa1111',
        change: 'chaaaaaaaa1111',
        title: 'feat(editor): highlight',
        area: 'Editor',
        at: now - 30 * hour,
        lines: ['Highlighted lines stay lit'],
        items: ['tm000001'],
      },
      {
        project,
        commit: 'cccccccc1111',
        change: 'chcccccccc1111',
        title: 'feat: ask landed',
        area: 'Other changes',
        at: now - 50 * hour,
        lines: ['Reveal in Finder', 'Copy path'],
        items: [],
      },
    ])
  })

  it('counts each stage and the rows that need the person', () => {
    assert.deepStrictEqual(WorkstreamBoard.counts(compute().rows), { queued: 3, inProgress: 6, built: 2, landed: 2, closed: 1, needsYou: 1 })
  })

  it('lands an ask a trunk commit names in Work-Done, with no rev: written in the file', () => {
    const rows = WorkstreamBoard.compute({
      project,
      files: [
        parse(
          'plans/work/asks.md',
          ['---', 'work: workstream', 'id: ws000003', '---', '', '# Asks', '', '- [ ] Answered, then landed ^ak000009 state:answered seen:#12', ''].join('\n'),
        ),
      ],
      revisions: [
        revision({ commit: 'eeeeeeee1111', onTrunk: true, at: now - 3 * hour, description: 'feat: ask done\n\nWork-Done: ak000009\nChangelog: none' }),
      ],
      threads: new Map(),
      queue: new Map(),
      now,
      since: now - 7 * 24 * hour,
    }).rows
    const row = rows.find(each => each.id === 'ak000009')
    assert.strictEqual(row?.stage, 'landed')
    assert.deepStrictEqual(row?.commits, [{ id: 'eeeeeeee1111', onTrunk: true, at: now - 3 * hour }])
    assert.isNull(row?.attention)
  })

  // A git-batch land pushes a rewritten copy; the pre-push copy stays visible off trunk under the same change id, or under
  // a new one when the rewrite dropped jj's change header.
  it('follows a Work-Done line to its landed copy when the land rewrote the commit', () => {
    const description = 'docs: land\n\nWork-Done: ak000009\nChangelog: none'
    for (const landedChange of ['chpushed', 'chrewritten']) {
      const row = WorkstreamBoard.compute({
        project,
        files: [
          parse(
            'plans/work/asks.md',
            ['---', 'work: workstream', 'id: ws000003', '---', '', '# Asks', '', '- [ ] Landed by a batch ^ak000009 state:answered seen:#12', ''].join('\n'),
          ),
        ],
        revisions: [
          { change: 'chpushed', commit: 'c221992dfbc8', onTrunk: false, at: now - 3 * hour, description },
          { change: landedChange, commit: 'dd10b84f1c00', onTrunk: true, at: now - 2 * hour, description },
        ],
        threads: new Map(),
        queue: new Map(),
        now,
        since: now - 7 * 24 * hour,
      }).rows.find(each => each.id === 'ak000009')
      assert.strictEqual(row?.stage, 'landed', landedChange)
      assert.deepStrictEqual(row?.commits, [{ id: 'dd10b84f1c00', onTrunk: true, at: now - 2 * hour }], landedChange)
    }
  })
})

describe('the fleet landing queue’s place on a built row', () => {
  it('keys each line’s place by the thread whose workspace carries that bookmark', () => {
    const places = WorkstreamBoard.fleetPlaces({
      queue: [
        { bookmark: 'l-r115-landq', position: 1, status: 'running' },
        { bookmark: 'l-r84-ui', position: 2, status: 'queued' },
      ],
      branches: [
        { thread: 't-1', branch: 'l-r115-landq' },
        { thread: 't-2', branch: null },
        { thread: 't-3', branch: 'l-someone-else' },
      ],
    })
    assert.deepStrictEqual([...places], [['t-1', { position: 1, status: 'running' }]])
  })
})

describe('plan short label and item description', () => {
  it('carries a plan’s declared short label and an item’s indented prose to its row; an undeclared one carries neither', () => {
    const declared = parse(
      'plans/work/ledger.md',
      [
        '---',
        'work: plan',
        'id: pn000002',
        'workstream: ws000001',
        'short: Ledger',
        '---',
        '',
        '# Open work ledger, 2026-12-07',
        '',
        '- [ ] Minimap ^tm000010',
        '  Draw a minimap beside the file.',
        '  It follows the scroll.',
        '- [ ] Bare line ^tm000011',
        '',
      ].join('\n'),
    )
    assert.strictEqual(declared.short, 'Ledger')
    const view = WorkstreamBoard.compute({
      project,
      files: [workstream, declared],
      revisions: [],
      threads: new Map(),
      queue: new Map(),
      now,
      since: now - 7 * 24 * hour,
    })
    const minimap = view.rows.find(each => each.id === 'tm000010')
    assert.strictEqual(minimap?.plan?.short, 'Ledger')
    assert.strictEqual(minimap?.body, 'Draw a minimap beside the file.\nIt follows the scroll.')
    assert.strictEqual(view.rows.find(each => each.id === 'tm000011')?.body, undefined)
    assert.strictEqual(plan.short, undefined)
    const malformed = WorkstreamMarkdown.read({
      path: 'plans/work/bad.md',
      text: ['---', 'work: plan', 'id: pn000003', 'workstream: ws000001', 'short: Two words', '---', ''].join('\n'),
    })
    assert.strictEqual(malformed._tag, 'Malformed', 'a short label is one word')
  })
})
