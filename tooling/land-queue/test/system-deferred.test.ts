import { assert, describe, it } from '@effect/vitest'
import { LeadNotice } from '../lead-notice.ts'
import { SystemProject } from '../system-project.ts'
import { chooseDeferred, unitLimit } from '../deferred-choice.ts'
import { SystemDeferred } from '../system-deferred.ts'

const sha = (letter: string) => letter.repeat(40)

describe('SystemDeferred', () => {
  it('reads the list a gate leaves and writes it back, without lines it does not know', () => {
    const list = SystemDeferred.parse(
      sha('a'),
      'branch\tline/a\nown\ta.test.ts\nreached\tb.test.ts\t2\nnear\tc.test.ts\t1\t2026-12-27\nnonsense\nother\td.test.ts\n',
    )
    assert.deepStrictEqual(list, {
      sha: sha('a'),
      branches: ['line/a'],
      files: [
        { kind: 'own', file: 'a.test.ts', stops: 0, leftOver: '' },
        { kind: 'reached', file: 'b.test.ts', stops: 2, leftOver: '' },
        { kind: 'near', file: 'c.test.ts', stops: 1, leftOver: '2026-12-27' },
      ],
      skipped: [],
    })
    assert.deepStrictEqual(SystemDeferred.parse(sha('a'), SystemDeferred.format(list)), list)
  })

  it('keeps every system file and at most 300 unit files, and counts the cut unit files as skipped', () => {
    const system = [
      { kind: 'own' as const, file: 'sys/own.test.ts' },
      { kind: 'cut' as const, file: 'sys/cut.system.test.ts' },
      { kind: 'reached' as const, file: 'sys/reached.test.ts' },
      { kind: 'unit' as const, file: 'sys/named.system.test.ts' },
    ]
    const unitFiles = Array.from({ length: unitLimit + 5 }, (_, index) => ({
      kind: 'unit' as const,
      file: `u/${String(index).padStart(3, '0')}.test.ts`,
    }))
    const chosen = chooseDeferred({ files: [...unitFiles, ...system], changed: [] })
    assert.strictEqual(unitLimit, 300)
    assert.strictEqual(chosen.kept.length, system.length + 300)
    assert.deepStrictEqual(
      chosen.kept
        .filter(entry => system.some(each => each.file === entry.file))
        .map(entry => entry.file)
        .toSorted(),
      system.map(entry => entry.file).toSorted(),
    )
    assert.deepStrictEqual(
      chosen.kept.filter(entry => entry.file.startsWith('u/')).map(entry => entry.file),
      unitFiles.slice(0, 300).map(entry => entry.file),
    )
    assert.deepStrictEqual(
      chosen.skipped,
      unitFiles.slice(300).map(entry => entry.file),
    )
  })

  it('orders the closest unit files first, one case for each pair of neighbouring ranks', () => {
    const changed = ['packages/a/src/a.ts']
    type Candidate = Readonly<{ kind: 'unit' | 'near' | 'own' | 'cut' | 'reached'; file: string; reason?: string; direct?: boolean }>
    const cases: ReadonlyArray<readonly [string, Candidate, Candidate]> = [
      [
        'a direct test before a joins link',
        { kind: 'unit', file: 'u/direct.test.ts', direct: true },
        { kind: 'unit', file: 'u/joins.test.ts', reason: 'joins an-op' },
      ],
      [
        'a joins link before a traced file outside package.json',
        { kind: 'unit', file: 'u/joins.test.ts', reason: 'joins an-op' },
        { kind: 'unit', file: 'u/traced.test.ts', reason: 'traced packages/a/src/a.ts' },
      ],
      [
        'a traced file outside package.json before a probe',
        { kind: 'unit', file: 'u/traced.test.ts', reason: 'traced packages/a/src/a.ts' },
        { kind: 'unit', file: 'u/probed.test.ts', reason: 'probed data/a.json' },
      ],
      [
        'a probe before a test in a changed package',
        { kind: 'unit', file: 'u/probed.test.ts', reason: 'probed data/a.json' },
        { kind: 'unit', file: 'packages/a/test/same.test.ts' },
      ],
      [
        'a test in a changed package before a trace through package.json only',
        { kind: 'unit', file: 'packages/a/test/same.test.ts' },
        { kind: 'unit', file: 'u/manifest.test.ts', reason: 'traced apps/cli/package.json' },
      ],
      [
        'a trace through package.json only before another link kind',
        { kind: 'unit', file: 'u/manifest.test.ts', reason: 'traced apps/cli/package.json' },
        { kind: 'unit', file: 'u/table.test.ts', reason: 'table-reader' },
      ],
      [
        'another link kind before a file with no link',
        { kind: 'unit', file: 'u/table.test.ts', reason: 'table-reader' },
        { kind: 'unit', file: 'u/plain.test.ts' },
      ],
    ]
    for (const [name, first, second] of cases) {
      const ordered = chooseDeferred({ files: [second, first], changed }).kept.map(entry => entry.file)
      assert.deepStrictEqual(ordered, [first.file, second.file], name)
    }
    assert.deepStrictEqual(
      chooseDeferred({
        files: [
          { kind: 'unit', file: 'u/traced-package.test.ts', reason: 'traced apps/cli/package.json' },
          { kind: 'unit', file: 'u/marks.test.ts', reason: 'marks x.md' },
          { kind: 'unit', file: 'u/table.test.ts', reason: 'table-reader' },
        ],
        changed,
      }).kept.map(entry => entry.file),
      ['u/traced-package.test.ts', 'u/table.test.ts', 'u/marks.test.ts'],
    )
    assert.deepStrictEqual(
      chooseDeferred({
        files: [
          { kind: 'unit', file: 'u/later.test.ts', reason: 'joins an-op' },
          { kind: 'unit', file: 'u/failed.test.ts', reason: 'failed an earlier gate' },
          { kind: 'unit', file: 'u/moved.test.ts', direct: true },
        ],
        changed,
      }).kept.map(entry => entry.file),
      ['u/failed.test.ts', 'u/moved.test.ts', 'u/later.test.ts'],
    )
  })

  it('keeps skipped rows in the list file apart from the files to run', () => {
    const text = 'branch\tline/a\nskipped\tcut1.test.ts\nown\ta.system.test.ts\nnear\tb.test.ts\nskipped\tcut2.test.ts\n'
    const list = SystemDeferred.parse(sha('a'), text)
    assert.deepStrictEqual(
      list.files.map(entry => entry.file),
      ['a.system.test.ts', 'b.test.ts'],
    )
    assert.deepStrictEqual(list.skipped, ['cut1.test.ts', 'cut2.test.ts'])
    assert.deepStrictEqual(SystemDeferred.parse(sha('a'), SystemDeferred.format(list)), list)
  })

  it('never queues, finishes or counts a skipped file as run or green', () => {
    const list = SystemDeferred.parse(sha('a'), 'own\town.test.ts\nskipped\tcut.test.ts\n')
    assert.deepStrictEqual(SystemDeferred.queue([list]), ['own.test.ts'])
    assert.deepStrictEqual(SystemDeferred.queue([{ ...list, files: [] }]), [])
    const done = SystemDeferred.after(list, { cached: [], done: ['own.test.ts'], interrupted: undefined, notRun: [] })
    assert.deepStrictEqual(done.files, [])
    assert.deepStrictEqual(done.skipped, ['cut.test.ts'])
    const reported = SystemDeferred.after(list, { cached: [], done: ['cut.test.ts'], interrupted: undefined, notRun: [] })
    assert.deepStrictEqual(
      reported.files.map(entry => entry.file),
      ['own.test.ts'],
    )
    assert.deepStrictEqual(reported.skipped, ['cut.test.ts'])
    assert.deepStrictEqual(
      SystemDeferred.reds({
        before: ['cut.test.ts > keeps', 'own.test.ts > old'],
        report: { cached: [], done: ['own.test.ts'], reds: [], notRun: [] },
      }),
      ['cut.test.ts > keeps'],
    )
  })

  it('runs a file a day left over first, before a newer one of any kind, and marks what a limit left over', () => {
    const list = SystemDeferred.parse(sha('a'), 'own\tnew.test.ts\t0\nreached\tleft.test.ts\t0\t2026-12-27\n')
    assert.deepStrictEqual(SystemDeferred.queue([list]), ['left.test.ts', 'new.test.ts'])
    assert.deepStrictEqual(
      SystemDeferred.leftOver([list], ['new.test.ts'], '2026-12-28').flatMap(each => each.files.map(entry => entry.leftOver)),
      ['2026-12-28', '2026-12-27'],
    )
  })

  it('queues each file once: the least interrupted first, then the ones a line changed itself', () => {
    const lists = [
      SystemDeferred.parse(sha('a'), 'reached\tr.test.ts\ncut\tc.test.ts\nown\tlong.test.ts\t1\n'),
      SystemDeferred.parse(sha('b'), 'own\tr.test.ts\nown\to.test.ts\n'),
    ]
    assert.deepStrictEqual(SystemDeferred.queue(lists), ['r.test.ts', 'o.test.ts', 'c.test.ts', 'long.test.ts'])
  })

  it('takes a file off its list only when it ran to its end, and counts an interruption', () => {
    const report = SystemDeferred.report('install noise\nDEFERRED\tdone\ta.test.ts\t12\nDEFERRED\tstopped\tgate\tb.test.ts\nDEFERRED\tend\n')
    assert.deepStrictEqual(report, {
      done: ['a.test.ts'],
      cached: [],
      reds: [],
      flaky: [],
      spent: 0,
      overLimit: [],
      notRun: [],
      interrupted: 'b.test.ts',
      ended: true,
    })
    const left = SystemDeferred.after(SystemDeferred.parse(sha('a'), 'own\ta.test.ts\nown\tb.test.ts\nown\tc.test.ts\n'), { ...report, cached: [] })
    assert.deepStrictEqual(
      left.files.map(entry => [entry.file, entry.stops]),
      [
        ['b.test.ts', 1],
        ['c.test.ts', 0],
      ],
    )
  })

  it('says a run whose last line is missing did not end', () => {
    assert.isFalse(SystemDeferred.report('DEFERRED\tdone\ta.test.ts\t12\n').ended)
    assert.isUndefined(SystemDeferred.report('DEFERRED\tstopped\ttime\nDEFERRED\tend\n').interrupted)
  })

  it('judges a file that ran by this run alone and keeps the reds of every other file', () => {
    const report = { done: ['a.test.ts', 'b.test.ts'], cached: [], reds: [{ file: 'b.test.ts', id: 'b.test.ts > new' }], notRun: [] }
    assert.deepStrictEqual(SystemDeferred.reds({ before: ['a.test.ts > old', 'b.test.ts > old', 'c.test.ts > old'], report }), [
      'b.test.ts > new',
      'c.test.ts > old',
    ])
  })

  it('takes a file no project runs off its list and out of the reds', () => {
    const report = SystemDeferred.report('DEFERRED\tnot-run\ta.test.ts\tquarantined\nDEFERRED\tend\n')
    assert.deepStrictEqual(report.notRun, [{ file: 'a.test.ts', why: 'quarantined' }])
    assert.deepStrictEqual(SystemDeferred.after(SystemDeferred.parse(sha('a'), 'own\ta.test.ts\n'), report).files, [])
    assert.deepStrictEqual(SystemDeferred.reds({ before: ['a.test.ts', 'b.test.ts > old'], report }), ['b.test.ts > old'])
  })

  it('names the setting that leaves a lander out of the after-push run by the same name rule, and none when none does', () => {
    const exclusion = (name: string) => SystemDeferred.exclusion({ name, never: 'emi', mainCheckDeferredNever: 'box slow', spare: 'spare' })
    assert.deepStrictEqual(
      [exclusion('emi'), exclusion('emi-wsl'), exclusion('box'), exclusion('slow-1'), exclusion('spare'), exclusion('m1'), exclusion('emilia')],
      ['never=', 'never=', 'main_check_deferred_never=', 'main_check_deferred_never=', 'spare=', undefined, undefined],
    )
  })
})

describe('LeadNotice', () => {
  it('mails a NOTREcode address through notre and any other lead through dshx', () => {
    assert.deepStrictEqual(LeadNotice.leads(' thread:abc  lead-b '), ['thread:abc', 'lead-b'])
    assert.deepStrictEqual(LeadNotice.command({ lead: 'thread:abc', principal: 'main-check', message: 'red' }), [
      'notre',
      ['agents', 'send', '--remote', '--to', 'thread:abc', '--body', 'red'],
    ])
    assert.deepStrictEqual(LeadNotice.command({ lead: 'lead-b', principal: 'main-check', message: 'red' }), [
      'dshx',
      ['comm', 'send', '--quiet', '--principal', 'main-check', 'lead-b', 'red'],
    ])
  })
})

it('runs the exact mixed cut before older deferred work and removes completed files', () => {
  const list = SystemDeferred.parse(sha('a'), 'reached\told.system.test.ts\nunit\tlost.test.ts\ncut\tlate.system.test.ts\nunit\tlost.test.ts\n')
  assert.deepStrictEqual(SystemDeferred.queue([list]), ['late.system.test.ts', 'lost.test.ts', 'old.system.test.ts'])
  assert.deepStrictEqual(
    SystemDeferred.queue([list]).map(file => SystemProject.deferred(file, new Set())),
    ['system', 'unit', 'system'],
  )
  assert.strictEqual(SystemProject.deferred('lost.test.ts', new Set(['lost.test.ts'])), 'quarantine')
  const rest = SystemDeferred.after(list, { cached: [], done: ['lost.test.ts', 'late.system.test.ts'], interrupted: undefined, notRun: [] })
  assert.deepStrictEqual(SystemDeferred.queue([rest]), ['old.system.test.ts'])
})

it('keeps own, cut, near, unit and reached in that order, and removes a file served from a stored pass', () => {
  assert.deepStrictEqual([...SystemDeferred.kinds], ['own', 'cut', 'near', 'unit', 'reached'])
  const list = SystemDeferred.parse(sha('a'), 'reached\tr.system.test.ts\nunit\tu.test.ts\nnear\tn.test.ts\ncut\tc.system.test.ts\nown\to.system.test.ts\n')
  assert.deepStrictEqual(SystemDeferred.queue([list]), ['o.system.test.ts', 'c.system.test.ts', 'n.test.ts', 'u.test.ts', 'r.system.test.ts'])
  const parsed = SystemDeferred.report('DEFERRED\tcached\tn.test.ts\nDEFERRED\tspent\tn.test.ts\t12\nDEFERRED\tover-limit\tu.test.ts\t9\nDEFERRED\tend\n')
  assert.deepStrictEqual([parsed.cached, parsed.spent, parsed.overLimit], [['n.test.ts'], 12, ['u.test.ts']])
  assert.deepStrictEqual(
    SystemDeferred.after(list, parsed).files.map(entry => entry.file),
    ['r.system.test.ts', 'u.test.ts', 'c.system.test.ts', 'o.system.test.ts'],
  )
})
