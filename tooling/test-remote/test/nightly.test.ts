import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { parseReport } from '../detached.ts'
import { parseDurations } from '../durations.ts'
import { Nightly, type NightlyReport } from '../nightly.ts'

const sha = 'a'.repeat(40)
const files = ['a.system.test.ts', 'b.system.test.ts', 'c.system.test.ts']
const start = (over: Partial<Parameters<typeof Nightly.start>[0]> = {}) => Nightly.start({ sha, files, earlier: undefined, fresh: false, ...over })

type Said = 'passed' | 'failed' | 'started'

/** What one host answers about a run: its exit code and the state of each file it got to. */
const part = (input: { readonly rc: number; readonly run: ReadonlyArray<string>; readonly said: Readonly<Record<string, Said>> }) =>
  parseReport(
    'one',
    [
      'state done',
      `rc ${String(input.rc)}`,
      'attempt 1',
      'project system',
      `whole ${String(input.run.length)}`,
      ...input.run.map(file => `want ${file}`),
      ...Object.entries(input.said).map(
        ([file, state]) => `@@notre-file ${JSON.stringify({ file, state, at: 1, ms: 2_000, ...(state === 'failed' ? { reds: ['group > breaks'] } : {}) })}`,
      ),
    ].join('\n'),
  )

const only = (report: NightlyReport) => report.runs[0] ?? []

describe('the nightly run of every system file', () => {
  it('puts every file in exactly one run, short enough for the time limit of a host', () => {
    const many = Array.from({ length: 100 }, (_, at) => `f${String(at)}.system.test.ts`)
    const slow = { 'f0.system.test.ts': 700_000, 'f1.system.test.ts': 390_000 }
    const report = start({ files: many, earlier: { sha: 'old', files: [], results: [], runs: [], durations: slow } })
    assert.deepStrictEqual(report.runs.flat().toSorted(), many.toSorted())
    assert.deepStrictEqual(
      report.runs.filter(run => run.some(file => file in slow)),
      [['f0.system.test.ts'], ['f1.system.test.ts']],
    )
    assert.isAtMost(Math.max(...report.runs.map(run => run.length)), 12)
    // Files nobody timed count as 40 s each: ten fill the 400 s of a run.
    assert.strictEqual(report.runs.length, 12)
  })

  it('goes on with the report of the same commit, starts over when asked, and keeps the times for the next commit', () => {
    const first = start()
    const { report } = Nightly.record({ report: first, run: files, parts: [part({ rc: 0, run: files, said: { [files[0] ?? '']: 'passed' } })] })
    assert.strictEqual(start({ earlier: report }), report)
    const fresh = start({ earlier: report, fresh: true })
    assert.deepStrictEqual([fresh.results, fresh.runs.flat()], [[], files])
    const next = start({ earlier: report, sha: 'b'.repeat(40) })
    assert.deepStrictEqual([next.results, next.durations], [[], { 'a.system.test.ts': 2_000 }])
  })

  it('takes the answer of each finished file, and repeats together what a lost host left', () => {
    const { report, alone } = Nightly.record({
      report: start(),
      run: files,
      parts: [part({ rc: 72, run: files, said: { 'a.system.test.ts': 'passed', 'b.system.test.ts': 'failed', 'c.system.test.ts': 'started' } })],
    })
    assert.deepStrictEqual(Nightly.filesIn(report, 'passed'), ['a.system.test.ts'])
    assert.deepStrictEqual(Nightly.reds({ report, earlier: [] }), ['b.system.test.ts > group > breaks'])
    assert.deepStrictEqual([alone, report.runs], [[], [['c.system.test.ts']]])
  })

  it('leaves a run no host answered about as it was', () => {
    const report = start()
    assert.deepStrictEqual(Nightly.record({ report, run: files, parts: [] }), { report, alone: [] })
  })

  it('tries each file a cut run left alone, and calls one that is cut again too long, never passed', () => {
    const cut = Nightly.record({ report: start(), run: files, parts: [part({ rc: 124, run: files, said: { 'a.system.test.ts': 'passed' } })] })
    assert.deepStrictEqual(cut.alone, [['b.system.test.ts'], ['c.system.test.ts']])
    assert.deepStrictEqual(cut.report.runs, cut.alone)
    const run = ['b.system.test.ts']
    const { report, alone } = Nightly.record({ report: cut.report, run, parts: [part({ rc: 124, run, said: { 'b.system.test.ts': 'started' } })] })
    assert.deepStrictEqual([alone, report.runs], [[], [['c.system.test.ts']]])
    assert.deepStrictEqual([Nightly.filesIn(report, 'cut'), Nightly.filesIn(report, 'passed')], [run, ['a.system.test.ts']])
    assert.strictEqual(Nightly.summary(report), '3 system files: 1 passed, 0 red, 1 need splitting, 1 not finished')
    // The next commit gives it a run of its own from the start.
    assert.deepStrictEqual(only(start({ earlier: report, sha: 'b'.repeat(40) })), run)
  })

  it('believes no pass of a run that ended red without naming a file, until one file alone shows whose it is', () => {
    const said = Object.fromEntries(files.map(file => [file, 'passed' as const]))
    const all = Nightly.record({ report: start(), run: files, parts: [part({ rc: 1, run: files, said })] })
    assert.deepStrictEqual([all.report.results, all.alone], [[], files.map(file => [file])])
    const run = ['a.system.test.ts']
    const { report } = Nightly.record({ report: all.report, run, parts: [part({ rc: 1, run, said: { 'a.system.test.ts': 'passed' } })] })
    assert.deepStrictEqual(Nightly.reds({ report, earlier: [] }), run)
  })

  it('keeps the earlier reds of files without an answer, and drops those of files that passed', () => {
    const cut = { sha, files, results: [], runs: [['c.system.test.ts']], durations: {} }
    const report: NightlyReport = {
      ...cut,
      results: [
        { file: 'a.system.test.ts', state: 'passed', reds: [] },
        { file: 'b.system.test.ts', state: 'cut', reds: [] },
      ],
    }
    const earlier = files.map(file => `${file} > was red`)
    assert.deepStrictEqual(Nightly.reds({ report, earlier }), ['b.system.test.ts > was red', 'c.system.test.ts > was red'])
  })

  it.effect('is the same report after a round trip through its file', () =>
    Effect.gen(function* () {
      const report = start()
      assert.deepStrictEqual(yield* Schema.decodeEffect(Nightly.Json)(yield* Schema.encodeEffect(Nightly.Json)(report)), report)
    }),
  )
})

describe('the recorded times', () => {
  it('are seconds per file of one project, and none at all from a file that is no record', () => {
    const text = JSON.stringify({ projects: { system: { files: { 'a.system.test.ts': { duration: 60_000 } } } } })
    assert.deepStrictEqual(parseDurations({ text, project: 'system' }), { 'a.system.test.ts': 60 })
    assert.deepStrictEqual(parseDurations({ text, project: 'unit' }), {})
    assert.deepStrictEqual(parseDurations({ text: 'junk', project: 'system' }), {})
  })
})
