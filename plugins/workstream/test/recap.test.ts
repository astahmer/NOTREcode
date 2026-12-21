import { assert, describe, it } from '@effect/vitest'
import { type LandedRevision, type WorkFile, WorkstreamMarkdown, WorkstreamRecap, WorkstreamTrailers } from '@notrecode/workstream'

/**
 * Slice 1 of plans/work/work-hierarchy.md: the markdown parser, the trailer parser and the recap fold, on the cases the
 * council named (an id created by the revision that lands it, a moved item, a partial revert, an item deleted at `to`,
 * the lander's projection revision, byte-identical output).
 */

const file = (path: string, text: string): WorkFile => {
  const parsed = WorkstreamMarkdown.parse({ path, text })
  if (parsed === undefined) throw new Error(`${path} is not a work file`)
  return parsed
}

const workstream = file('plans/work/web.md', ['---', 'work: workstream', 'id: ws000001', '---', '# Web parity'].join('\n'))
const phase = file('plans/work/web-1.md', ['---', 'work: phase', 'id: ph000001', 'workstream: ws000001', '---', '# Phase 1', '- [Files](files.md)'].join('\n'))

const plan = (options: { readonly id: string; readonly lines: ReadonlyArray<string>; readonly audience?: string }) =>
  file(
    `plans/work/${options.id}.md`,
    [
      '---',
      'work: plan',
      `id: ${options.id}`,
      'workstream: ws000001',
      'phases: [ph000001]',
      ...(options.audience === undefined ? [] : [`audience: ${options.audience}`]),
      '---',
      `# Plan ${options.id}`,
      '',
      ...options.lines,
    ].join('\n'),
  )

const landed = (commit: string, description: string, inWindow = true, change = `ch-${commit}`): LandedRevision => ({ change, commit, description, inWindow })

describe('WorkstreamMarkdown.parse', () => {
  it('reads front matter, items, ids, checkbox state and audience marks', () => {
    const parsed = plan({
      id: 'pn000001',
      audience: 'user',
      lines: ['- [ ] Highlighted lines ^aaaa0001', '- [x] Open at a line ^aaaa0002 #internal', '* [X] No id yet', 'Not an item'],
    })
    assert.deepStrictEqual(
      { kind: parsed.kind, id: parsed.id, workstream: parsed.workstream, phases: parsed.phases, audience: parsed.audience, title: parsed.title },
      { kind: 'plan', id: 'pn000001', workstream: 'ws000001', phases: ['ph000001'], audience: 'user', title: 'Plan pn000001' },
    )
    assert.deepStrictEqual(
      parsed.items.map(item => [item.id, item.text, item.checked, item.audience]),
      [
        ['aaaa0001', 'Highlighted lines', false, null],
        ['aaaa0002', 'Open at a line', true, 'internal'],
        [null, 'No id yet', true, null],
      ],
    )
  })

  it('ignores a file without work front matter, one with an invalid id, and a plan with no workstream', () => {
    assert.isUndefined(WorkstreamMarkdown.parse({ path: 'p.md', text: '---\nwork: plan\nid: pn000009\n---\n' }))
    assert.isUndefined(WorkstreamMarkdown.parse({ path: 'README.md', text: '# Readme\n- [ ] a ^aaaa0001' }))
    assert.isUndefined(WorkstreamMarkdown.parse({ path: 'x.md', text: '---\nwork: plan\nid: NOT-AN-ID\n---\n' }))
  })
})

describe('WorkstreamTrailers.parse', () => {
  it('counts each id once when a squash repeats a trailer, and reads reverts and projections', () => {
    const links = WorkstreamTrailers.parse(
      ['feat: a', '', 'Work-Item: aaaa0001', 'Work-Done: aaaa0002', '', 'feat: b', '', 'Work-Item: aaaa0001', 'Work-Revert: aaaa0003', 'Work-Item: nope'].join(
        '\n',
      ),
    )
    assert.deepStrictEqual(links, {
      items: ['aaaa0001'],
      done: ['aaaa0002'],
      reverts: ['aaaa0003'],
      revertsCommit: null,
      projection: false,
      changelog: { _tag: 'Missing' },
    })
    assert.strictEqual(WorkstreamTrailers.parse('Revert "x"\n\nThis reverts commit 0123456789abcdef.').revertsCommit, '0123456789abcdef')
    assert.isTrue(WorkstreamTrailers.parse('chore: ticks\n\nWork-Projection: ticks').projection)
  })
})

describe('WorkstreamRecap.compute', () => {
  it('reports an item done by the revision that also introduced its id', () => {
    const after = [workstream, phase, plan({ id: 'pn000001', audience: 'user', lines: ['- [ ] New thing ^aaaa0001'] })]
    const before = [workstream, phase, plan({ id: 'pn000001', audience: 'user', lines: [] })]
    const recap = WorkstreamRecap.compute({ history: [landed('c1', 'feat: new thing\n\nWork-Done: aaaa0001')], before, after })
    assert.deepStrictEqual(recap.items, [
      {
        id: 'aaaa0001',
        kind: 'item',
        text: 'New thing',
        workstream: 'ws000001',
        workstreamTitle: 'Web parity',
        plan: 'pn000001',
        planTitle: 'Plan pn000001',
        phases: ['ph000001'],
        audience: 'user',
        state: 'done',
        movedFrom: null,
        revisions: ['c1'],
      },
    ])
    assert.deepStrictEqual(
      WorkstreamRecap.changelog(recap).lines.map(line => [line.text, line.source]),
      [['new thing', 'subject']],
      'a revision with no Changelog trailer falls back to its subject',
    )
  })

  it('tells partial work, a tick without evidence and unattributed revisions apart', () => {
    const before = [workstream, phase, plan({ id: 'pn000001', lines: ['- [ ] A ^aaaa0001', '- [ ] B ^aaaa0002'] })]
    const after = [workstream, phase, plan({ id: 'pn000001', lines: ['- [ ] A ^aaaa0001', '- [x] B ^aaaa0002'] })]
    const recap = WorkstreamRecap.compute({ history: [landed('c1', 'feat: half of A\n\nWork-Item: aaaa0001'), landed('c2', 'chore: tidy')], before, after })
    assert.deepStrictEqual(
      recap.items.map(item => [item.id, item.state, item.revisions]),
      [
        ['aaaa0001', 'partial', ['c1']],
        ['aaaa0002', 'claimed', []],
      ],
    )
    assert.deepStrictEqual(recap.unattributed, ['c2'])
    assert.deepStrictEqual(WorkstreamRecap.changelog(recap).lines, [{ text: 'half of A', source: 'subject', area: 'other', commit: 'c1', items: ['aaaa0001'] }])
  })

  it('skips the lander projection revision and dedupes a rebased copy by change id', () => {
    const tree = [workstream, phase, plan({ id: 'pn000001', lines: ['- [x] A ^aaaa0001'] })]
    const before = [workstream, phase, plan({ id: 'pn000001', lines: ['- [ ] A ^aaaa0001'] })]
    const recap = WorkstreamRecap.compute({
      history: [
        landed('c1', 'feat: A\n\nWork-Done: aaaa0001', true, 'same'),
        landed('c1b', 'feat: A\n\nWork-Done: aaaa0001', true, 'same'),
        landed('c2', 'chore: ticks\n\nWork-Projection: ticks'),
      ],
      before,
      after: tree,
    })
    assert.deepStrictEqual(
      recap.items.map(item => [item.id, item.state, item.revisions]),
      [['aaaa0001', 'done', ['c1']]],
    )
    assert.deepStrictEqual(recap.unattributed, [])
  })

  it('reports a moved item under its plan at `to`, with the plan it came from', () => {
    const before = [workstream, phase, plan({ id: 'pn000001', lines: ['- [ ] A ^aaaa0001'] }), plan({ id: 'pn000002', lines: [] })]
    const after = [workstream, phase, plan({ id: 'pn000001', lines: [] }), plan({ id: 'pn000002', lines: ['- [ ] A ^aaaa0001'] })]
    const recap = WorkstreamRecap.compute({ history: [landed('c1', 'docs: move A')], before, after })
    assert.deepStrictEqual(
      recap.items.map(item => [item.id, item.plan, item.movedFrom, item.state]),
      [['aaaa0001', 'pn000002', 'pn000001', 'open']],
    )
  })

  it('cancels one item with a partial revert, even when its link landed before the window, and keeps the other', () => {
    const tree = [workstream, phase, plan({ id: 'pn000001', lines: ['- [ ] A ^aaaa0001', '- [ ] B ^aaaa0002'] })]
    const recap = WorkstreamRecap.compute({
      history: [landed('c0', 'feat: A and B\n\nWork-Done: aaaa0001\nWork-Done: aaaa0002', false), landed('c1', 'revert part\n\nWork-Revert: aaaa0001')],
      before: tree,
      after: tree,
    })
    assert.deepStrictEqual(
      recap.items.map(item => [item.id, item.state]),
      [['aaaa0001', 'reverted']],
    )
  })

  it('restores the links of a revision when its revert is itself reverted', () => {
    const tree = [workstream, phase, plan({ id: 'pn000001', lines: ['- [ ] A ^aaaa0001'] })]
    const recap = WorkstreamRecap.compute({
      history: [
        landed('aaaa111', 'feat: A\n\nWork-Done: aaaa0001'),
        landed('bbbb222', 'Revert "feat: A"\n\nThis reverts commit aaaa111.'),
        landed('cccc333', 'Revert "Revert"\n\nThis reverts commit bbbb222.'),
      ],
      before: tree,
      after: tree,
    })
    assert.deepStrictEqual(
      recap.items.map(item => [item.id, item.state, item.revisions]),
      [['aaaa0001', 'done', ['aaaa111']]],
    )
  })

  it('reports an item deleted at `to` as removed, and a link to an id neither tip knows as unknown', () => {
    const before = [workstream, phase, plan({ id: 'pn000001', lines: ['- [ ] A ^aaaa0001'] })]
    const after = [workstream, phase, plan({ id: 'pn000001', lines: [] })]
    const recap = WorkstreamRecap.compute({ history: [landed('c1', 'feat: drop A\n\nWork-Item: zzzz0009')], before, after })
    assert.deepStrictEqual(
      recap.items.map(item => [item.id, item.state]),
      [['aaaa0001', 'removed']],
    )
    assert.deepStrictEqual(recap.unknown, [{ id: 'zzzz0009', revisions: ['c1'] }])
  })

  it('reports an ask a landed trailer advanced or finished as work, not as an unknown id', () => {
    const asks = file(
      'captured/notrecode-asks.md',
      [
        '---',
        'work: workstream',
        'id: ws000009',
        '---',
        '# Captured asks',
        '- [ ] Retry agent.delegate without twins ^aaaa0007 state:open',
        '- [ ] Cache web assets ^aaaa0008 state:landed rev:5676b538',
      ].join('\n'),
    )
    const recap = WorkstreamRecap.compute({
      history: [landed('c1', 'fix(delegation): no twins\n\nWork-Item: aaaa0007'), landed('c2', 'perf(web): cache\n\nWork-Done: aaaa0008')],
      before: [asks],
      after: [asks],
    })
    assert.deepStrictEqual(
      recap.items.map(item => [item.id, item.kind, item.text, item.workstreamTitle, item.state, item.revisions]),
      [
        ['aaaa0007', 'ask', 'Retry agent.delegate without twins', 'Captured asks', 'partial', ['c1']],
        ['aaaa0008', 'ask', 'Cache web assets', 'Captured asks', 'done', ['c2']],
      ],
    )
    assert.deepStrictEqual(recap.unknown, [])
  })

  it('keeps a checklist item over an ask with the same id, whatever path sorts first', () => {
    const asks = file('/data/asks.md', ['---', 'work: workstream', 'id: ws000009', '---', '# Captured asks', '- [ ] Same id ^aaaa0001 state:open'].join('\n'))
    const files = [workstream, phase, plan({ id: 'pn000001', lines: ['- [ ] A ^aaaa0001'] }), asks]
    const recap = WorkstreamRecap.compute({ history: [landed('c1', 'feat\n\nWork-Item: aaaa0001')], before: files, after: files })
    assert.deepStrictEqual(
      recap.items.map(item => [item.id, item.kind, item.plan]),
      [['aaaa0001', 'item', 'pn000001']],
    )
  })

  it('gives byte-identical output whatever order the work files arrive in', () => {
    const plans = [
      plan({ id: 'pn000002', lines: ['- [ ] C ^aaaa0003'] }),
      plan({ id: 'pn000001', audience: 'user', lines: ['- [ ] A ^aaaa0001', '- [ ] B ^aaaa0002'] }),
    ]
    const history = [landed('c1', 'feat\n\nWork-Done: aaaa0002\nWork-Item: aaaa0003'), landed('c2', 'feat\n\nWork-Done: aaaa0001')]
    const forward = JSON.stringify(WorkstreamRecap.compute({ history, before: [], after: [workstream, phase, ...plans] }))
    const backward = JSON.stringify(WorkstreamRecap.compute({ history, before: [], after: [...plans].reverse().concat([phase, workstream]) }))
    assert.strictEqual(forward, backward)
    assert.strictEqual(
      forward,
      '{"items":[' +
        '{"id":"aaaa0001","kind":"item","text":"A","workstream":"ws000001","workstreamTitle":"Web parity","plan":"pn000001","planTitle":"Plan pn000001","phases":["ph000001"],"audience":"user","state":"done","movedFrom":null,"revisions":["c2"]},' +
        '{"id":"aaaa0002","kind":"item","text":"B","workstream":"ws000001","workstreamTitle":"Web parity","plan":"pn000001","planTitle":"Plan pn000001","phases":["ph000001"],"audience":"user","state":"done","movedFrom":null,"revisions":["c1"]},' +
        '{"id":"aaaa0003","kind":"item","text":"C","workstream":"ws000001","workstreamTitle":"Web parity","plan":"pn000002","planTitle":"Plan pn000002","phases":["ph000001"],"audience":"internal","state":"partial","movedFrom":null,"revisions":["c1"]}' +
        '],"unattributed":[],"unknown":[],"changelog":{"lines":[],"missing":["c1","c2"]}}',
    )
  })

  it('recaps a linked plan exactly like the same plan with no link: the link is not an item', () => {
    const plain = plan({ id: 'pn000001', lines: ['- [ ] A ^aaaa0001', '- [x] B ^aaaa0002'] })
    const linked = file(
      'plans/work/pn000001.md',
      [
        '---',
        'work: plan',
        'id: pn000001',
        'workstream: ws000001',
        'phases: [ph000001]',
        'links:',
        '  github:',
        '    repo: astahmer/NOTREcode',
        '    number: 182',
        '    id: I_kwDOissue',
        '---',
        '# Plan pn000001',
        '',
        '- [ ] A ^aaaa0001',
        '- [x] B ^aaaa0002',
      ].join('\n'),
    )
    const history = [landed('c1', 'feat\n\nWork-Done: aaaa0002')]
    const withLink = WorkstreamRecap.compute({ history, before: [], after: [workstream, phase, linked] })
    const without = WorkstreamRecap.compute({ history, before: [], after: [workstream, phase, plain] })
    assert.strictEqual(JSON.stringify(withLink), JSON.stringify(without))
    assert.deepStrictEqual(
      withLink.items.map(item => [item.id, item.state]),
      [['aaaa0002', 'done']],
    )
  })

  it('places a checklist kept straight in a workstream, and a plan in two phases, under its one workstream', () => {
    const loose = file(
      'plans/work/ops.md',
      ['---', 'work: workstream', 'id: ws000002', 'audience: user', '---', '# Ops', '- [ ] Rotate keys ^aaaa0005'].join('\n'),
    )
    const twoPhases = file(
      'plans/work/shared.md',
      ['---', 'work: plan', 'id: pn000005', 'workstream: ws000001', 'phases: ph000002, ph000001', '---', '# Shared', '- [ ] Both ^aaaa0006'].join('\n'),
    )
    const recap = WorkstreamRecap.compute({
      history: [landed('c1', 'feat\n\nWork-Done: aaaa0005\nWork-Done: aaaa0006')],
      before: [],
      after: [loose, twoPhases, workstream],
    })
    assert.deepStrictEqual(
      recap.items.map(item => [item.id, item.workstream, item.plan, item.phases, item.audience]),
      [
        ['aaaa0006', 'ws000001', 'pn000005', ['ph000001', 'ph000002'], 'internal'],
        ['aaaa0005', 'ws000002', null, [], 'user'],
      ],
    )
  })
})

describe('the Changelog trailer (WH29)', () => {
  it('reads sentences, several per revision and once each, and an explicit none', () => {
    const links = WorkstreamTrailers.parse(
      [
        'feat(web): zoom',
        '',
        'Changelog: Zoom and pan any image in a thread.',
        'Changelog: Images dropped in get a thumbnail.',
        'Changelog: Zoom and pan any image in a thread.',
      ].join('\n'),
    )
    assert.deepStrictEqual(links.changelog, { _tag: 'Lines', lines: ['Zoom and pan any image in a thread.', 'Images dropped in get a thumbnail.'] })
    assert.deepStrictEqual(WorkstreamTrailers.parse('test: more\n\nChangelog: none').changelog, { _tag: 'None' })
    assert.deepStrictEqual(WorkstreamTrailers.parse('test: more\n\nChangelog: None').changelog, { _tag: 'None' })
    assert.deepStrictEqual(WorkstreamTrailers.parse('feat: no decision').changelog, { _tag: 'Missing' })
  })

  it('takes the trailer first, skips none, falls back to a user-facing subject, and drops a reverted revision', () => {
    const files = [workstream, phase, plan({ id: 'pn000001', lines: ['- [ ] A ^aaaa0001'] })]
    const recap = WorkstreamRecap.compute({
      history: [
        landed('c1', 'feat(web): zoom images\n\nWork-Done: aaaa0001\nChangelog: Zoom and pan any image in a thread.'),
        landed('c2', 'test(web): retake captures\n\nChangelog: none'),
        landed('c3', 'fix(cli): completions never boot'),
        landed('c4', 'chore: tidy'),
        landed('cccc0005', 'feat(tui): a thing\n\nChangelog: The TUI does a thing.'),
        landed('c6', 'Revert "feat(tui): a thing"\n\nThis reverts commit cccc0005.\n\nChangelog: none'),
      ],
      before: files,
      after: files,
    })
    const changelog = WorkstreamRecap.changelog(recap)
    assert.deepStrictEqual(changelog.lines, [
      { text: 'completions never boot', source: 'subject', area: 'cli', commit: 'c3', items: [] },
      { text: 'Zoom and pan any image in a thread.', source: 'trailer', area: 'web', commit: 'c1', items: ['aaaa0001'] },
    ])
    assert.deepStrictEqual(changelog.missing, ['c3', 'c4'], 'revisions that decided nothing, so a release editor can check them')
  })
})
