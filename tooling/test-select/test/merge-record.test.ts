import { describe, expect, it } from 'vitest'
import { MergeReads } from '../merge-reads.ts'
import { mergeRecord, mergeResults } from '../merge-record.ts'

/**
 * A gate's run records the files it ran; the lander folds the ones its map lacks back in, so a test file added since
 * the last whole record is recorded after its first gate instead of running on every gate (2026-12-13: a Dec 8 map
 * left 201 unit files unrecorded on a docs fold).
 */
const map = {
  version: 2,
  projects: { unit: { modules: ['a.ts', 'a.test.ts'], files: { 'a.test.ts': { deps: [1, 0] } } } },
}

const run = {
  projects: {
    unit: {
      modules: ['b.test.ts', 'a.ts', 'z.ts', 'a.test.ts'],
      files: { 'b.test.ts': { deps: [0, 1, 2] }, 'a.test.ts': { deps: [3, 2] } },
    },
  },
}

describe('merge-record', () => {
  it('takes the rows the map lacks, re-interning their modules', () => {
    const merged = mergeRecord({ into: map, from: run })
    expect(merged.taken).toStrictEqual(['unit:b.test.ts'])
    const unit = merged.record.projects['unit']
    expect(unit?.modules).toStrictEqual(['a.ts', 'a.test.ts', 'b.test.ts', 'z.ts'])
    expect(unit?.files['b.test.ts']?.deps.map(at => unit.modules[at])).toStrictEqual(['b.test.ts', 'a.ts', 'z.ts'])
  })

  it('keeps the row the map has: a gate runs an unlanded line, main-check replaces known rows', () => {
    const unit = mergeRecord({ into: map, from: run }).record.projects['unit']
    expect(unit?.files['a.test.ts']?.deps.map(at => unit.modules[at])).toStrictEqual(['a.test.ts', 'a.ts'])
  })

  it('folds the durations of the new files only', () => {
    const merged = mergeResults({
      into: { projects: { unit: { files: { 'a.test.ts': { duration: 100 } } } } },
      from: { projects: { unit: { files: { 'a.test.ts': { duration: 9 }, 'b.test.ts': { duration: 40 } } } } },
    })
    expect(merged.projects['unit']?.files).toStrictEqual({ 'a.test.ts': { duration: 100 }, 'b.test.ts': { duration: 40 } })
  })
})

/** 2026-12-24: a gate folded a new file's modules and not its reads, so an edit of a data file only it and a known file read left it out. */
describe('merge-record, what a taken file read', () => {
  const trace = (read: string) => ({ read: [read], listed: [], probed: [] })

  it('goes with its row, and the traces the map has stay', () => {
    const into = { version: 1 as const, files: { 'a.test.ts': trace('old.txt') } }
    const merged = MergeReads.merge({
      into,
      from: { 'a.test.ts': trace('new.txt'), 'b.test.ts': trace('b.txt') },
      taken: ['unit:b.test.ts', 'system:a.test.ts'],
    })
    expect(merged).toStrictEqual({ version: 1, files: { 'a.test.ts': trace('old.txt'), 'b.test.ts': trace('b.txt') } })
  })

  it('is wanted for a known row the map has no trace for, and never for one the map does not hold', () => {
    const into = { version: 1 as const, files: { 'a.test.ts': trace('old.txt') } }
    const ran = ['a.test.ts', 'b.test.ts', 'bare.test.ts', 'gone.test.ts']
    const wanted = MergeReads.wanted({ into, ran, rows: new Set(['a.test.ts', 'b.test.ts', 'bare.test.ts']), taken: ['unit:b.test.ts'] })
    expect(wanted).toStrictEqual(['unit:b.test.ts', 'unit:bare.test.ts'])
    const from = { 'a.test.ts': trace('new.txt'), 'bare.test.ts': trace('bare.txt') }
    expect(MergeReads.merge({ into, from, taken: wanted }).files).toStrictEqual({ 'a.test.ts': trace('old.txt'), 'bare.test.ts': trace('bare.txt') })
  })

  it('of a file both know keeps what either saw, and is complete only when both are', () => {
    const into = { version: 1 as const, files: { 'a.test.ts': { ...trace('old.txt'), listed: ['docs'], complete: false } } }
    const from = { 'a.test.ts': { ...trace('new.txt'), listed: ['plans'], walked: [], complete: true } }
    expect(MergeReads.merge({ into, from, taken: ['unit:a.test.ts'] }).files).toStrictEqual({
      'a.test.ts': { read: ['old.txt', 'new.txt'], listed: ['docs', 'plans'], walked: ['docs'], probed: [], complete: false },
    })
  })

  it('requests a fresh trace when a newer unit row arrived without its reads', () => {
    const old = { ...trace('old.txt'), complete: true }
    const into = { version: 1 as const, files: { 'a.test.ts': old, 'b.test.ts': old } }
    const merged = MergeReads.merge({ into, from: {}, taken: ['unit:a.test.ts', 'system:b.test.ts'] })
    const ran = Object.keys(into.files)
    expect(MergeReads.wanted({ into: merged, ran, rows: new Set(ran), taken: [] })).toStrictEqual(['unit:a.test.ts'])
    expect(merged.files).toStrictEqual({ 'b.test.ts': old })
  })

  it('is complete only for a file that passed and started nothing out of sight', () => {
    const own = (file: string, outOfSight: { readonly spawned?: boolean; readonly addons?: boolean }) => ({
      file,
      ...trace('x.txt'),
      spawned: false,
      addons: false,
      ...outOfSight,
    })
    const reads = MergeReads.own({
      traces: [
        own('ok.test.ts', {}),
        own('red.test.ts', {}),
        own('child.test.ts', { spawned: true }),
        own('bundler.test.ts', { addons: true }),
        { file: 'old.test.ts', ...trace('x.txt') },
        { ...own('walker.test.ts', {}), listed: ['docs'], walked: ['docs'] },
      ],
      failed: new Set(['red.test.ts']),
    })
    expect(
      Object.entries(reads)
        .filter(([, { complete }]) => complete)
        .map(([file]) => file),
    ).toStrictEqual(['ok.test.ts', 'walker.test.ts'])
    expect(reads['red.test.ts']?.read).toStrictEqual(['x.txt'])
    // The result cache reads a trace without `walked` as one that walked every folder it listed.
    expect(reads['walker.test.ts']).toStrictEqual({ read: ['x.txt'], listed: ['docs'], walked: ['docs'], probed: [], complete: true })
  })
})

/** `node --run t` keeps the fleet's map and this checkout's own runs in one record. */
describe('merge-record, a map and the runs of the checkout that uses it', () => {
  const rows = (at: number, deps: ReadonlyArray<string>) => ({
    projects: { unit: { modules: [...deps], files: { 'a.test.ts': { at, deps: deps.map((_, index) => index) } } } },
  })
  const united = (into: ReturnType<typeof rows>, from: ReturnType<typeof rows>) => {
    const unit = mergeRecord({ into, from, unite: true }).record.projects['unit']
    return unit?.files['a.test.ts']?.deps.map(at => unit.modules[at])
  }

  it('keeps the modules of both rows when the run is later: an import added here, and one a failed load never reached', () => {
    expect(united(rows(1, ['a.test.ts', 'a.ts']), rows(2, ['a.test.ts', 'new.ts']))).toStrictEqual(['a.test.ts', 'a.ts', 'new.ts'])
  })

  it('keeps the map row alone when it is the later one', () => {
    expect(united(rows(2, ['a.test.ts', 'a.ts']), rows(1, ['a.test.ts', 'old.ts']))).toStrictEqual(['a.test.ts', 'a.ts'])
  })
})
