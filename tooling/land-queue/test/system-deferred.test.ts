import { assert, describe, it } from '@effect/vitest'
import { LeadNotice } from '../lead-notice.ts'
import { SystemDeferred } from '../system-deferred.ts'

const sha = (letter: string) => letter.repeat(40)

describe('SystemDeferred', () => {
  it('reads the list a gate leaves and writes it back, without lines it does not know', () => {
    const list = SystemDeferred.parse(sha('a'), 'branch\tline/a\nown\ta.test.ts\nreached\tb.test.ts\t2\nnonsense\nother\tc.test.ts\n')
    assert.deepStrictEqual(list, {
      sha: sha('a'),
      branches: ['line/a'],
      files: [
        { kind: 'own', file: 'a.test.ts', stops: 0 },
        { kind: 'reached', file: 'b.test.ts', stops: 2 },
      ],
    })
    assert.deepStrictEqual(SystemDeferred.parse(sha('a'), SystemDeferred.format(list)), list)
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
    assert.deepStrictEqual(report, { done: ['a.test.ts'], reds: [], flaky: [], notRun: [], interrupted: 'b.test.ts', ended: true })
    const left = SystemDeferred.after(SystemDeferred.parse(sha('a'), 'own\ta.test.ts\nown\tb.test.ts\nown\tc.test.ts\n'), report)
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
    const report = { done: ['a.test.ts', 'b.test.ts'], reds: [{ file: 'b.test.ts', id: 'b.test.ts > new' }], notRun: [] }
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

  it('never picks a resting host, also when `never` names the machine and the host line its WSL side', () => {
    const resting = (name: string) => SystemDeferred.resting({ name, never: 'emi', spare: 'box' })
    assert.deepStrictEqual([resting('emi'), resting('emi-wsl'), resting('box'), resting('m1'), resting('emilia')], [true, true, true, false, false])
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
