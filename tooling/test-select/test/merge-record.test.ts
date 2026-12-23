import { describe, expect, it } from 'vitest'
import { holdDurations } from '../hold-durations.ts'
import { mergeRecord, mergeResults } from '../merge-record.ts'

/**
 * A gate's run records the files it ran; the lander folds the ones its map lacks back in, so a test file added since
 * main-check's last full run is recorded after its first gate instead of running on every gate (2026-12-13: a Dec 8 map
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

/**
 * main-check installs a fresh map over the lander's, which holds the rows gates folded in while the full run was going:
 * a file landed after the fresh run's sha would lose its row and run on every gate again. Only rows stamped after the
 * fresh run started survive; an older row the fresh map lacks is a file main no longer has.
 */
describe('merge-record --newer, a fresh map over the lander map', () => {
  const fresh = { projects: { unit: { modules: ['a.ts', 'a.test.ts'], files: { 'a.test.ts': { at: 2000, deps: [1, 0] } } } } }
  const lander = {
    projects: {
      unit: {
        modules: ['a.ts', 'a.test.ts', 'landed.test.ts', 'gone.test.ts'],
        files: {
          'a.test.ts': { at: 1000, deps: [1, 0] },
          'landed.test.ts': { at: 2500, deps: [2, 0] },
          'gone.test.ts': { at: 900, deps: [3] },
          'unstamped.test.ts': { deps: [0] },
        },
      },
    },
  }

  it('keeps nothing when the fresh map has no stamped row: it cannot tell newer rows from stale ones', () => {
    expect(mergeRecord({ into: map, from: lander, newer: true }).taken).toStrictEqual([])
  })

  it('keeps the rows gates recorded after the fresh run started, and drops older and unstamped ones', () => {
    const merged = mergeRecord({ into: fresh, from: lander, newer: true })
    expect(merged.taken).toStrictEqual(['unit:landed.test.ts'])
    const unit = merged.record.projects['unit']
    expect(Object.keys(unit?.files ?? {}).sort()).toStrictEqual(['a.test.ts', 'landed.test.ts'])
    expect(unit?.files['a.test.ts']).toStrictEqual({ at: 2000, deps: [1, 0] })
    expect(unit?.files['landed.test.ts']?.deps.map(at => unit.modules[at])).toStrictEqual(['landed.test.ts', 'a.ts'])
  })

  it('folds the durations of the kept rows only', () => {
    const merged = mergeResults({
      into: { projects: { unit: { files: { 'a.test.ts': { duration: 100 } } } } },
      from: { projects: { unit: { files: { 'a.test.ts': { duration: 9 }, 'landed.test.ts': { duration: 40 }, 'gone.test.ts': { duration: 7 } } } } },
      only: ['unit:landed.test.ts'],
    })
    expect(merged.projects['unit']?.files).toStrictEqual({ 'a.test.ts': { duration: 100 }, 'landed.test.ts': { duration: 40 } })
  })
})

/** 2026-12-23: a full run beside other jobs recorded every file about 2.6 times too long, and each gate ran a third fewer files. */
describe('holdDurations, the durations of a full run on a busy host', () => {
  type Files = Parameters<typeof holdDurations>[0]['old']['projects'][string]['files']
  const results = (files: Files) => ({ projects: { unit: { files } } })
  const hold = (fresh: Files, old: Files) => {
    const held = holdDurations({ fresh: results(fresh), old: results(old) })
    return { files: held.results.projects['unit']?.files, line: held.line }
  }

  it('holds every file of a run 2.6 times too long to 1.25 times its old time, and says the host was overloaded', () => {
    const held = hold(
      { 'a.test.ts': { duration: 26_000 }, 'b.test.ts': { duration: 5200 } },
      { 'a.test.ts': { duration: 10_000 }, 'b.test.ts': { duration: 2000 } },
    )
    expect(held.files).toStrictEqual({ 'a.test.ts': { duration: 12_500 }, 'b.test.ts': { duration: 2500 } })
    expect(held.line).toBe(
      'durations of the files known before: 12 s before, 31 s measured, 15 s kept, 2 file(s) held back; the host was overloaded, so these times are not the tests getting slower',
    )
  })

  it('prices a single file that became five times slower right after eight full runs, and calls no host overloaded', () => {
    const steady = { 'same.test.ts': { duration: 90_000 } }
    let recorded: Files = { ...steady, 'slower.test.ts': { duration: 1000 } }
    const seen: Array<number | undefined> = []
    for (let run = 0; run < 8; run += 1) {
      const held = hold({ ...steady, 'slower.test.ts': { duration: 5000 } }, recorded)
      expect(held.line).not.toContain('overloaded')
      recorded = held.files ?? {}
      seen.push(recorded['slower.test.ts']?.duration)
    }
    expect(seen[0]).toBe(1250)
    expect(seen[6]).toBeLessThan(5000)
    expect(seen[7]).toBe(5000)
  })

  it('takes a shorter time at once, and the time of a file it did not know', () => {
    const held = hold({ 'a.test.ts': { duration: 400 }, 'new.test.ts': { duration: 9000 } }, { 'a.test.ts': { duration: 1000 } })
    expect(held.files).toStrictEqual({ 'a.test.ts': { duration: 400 }, 'new.test.ts': { duration: 9000 } })
  })

  it('takes the failed flag from the fresh run only, and a failed run never lowers a time', () => {
    const held = hold(
      { 'fixed.test.ts': { duration: 900 }, 'red.test.ts': { duration: 3, failed: true } },
      { 'fixed.test.ts': { duration: 1000, failed: true }, 'red.test.ts': { duration: 8000 } },
    )
    expect(held.files).toStrictEqual({ 'fixed.test.ts': { duration: 900 }, 'red.test.ts': { duration: 8000, failed: true } })
  })

  it('lets a file recorded at 0 ms grow', () => {
    expect(hold({ 'a.test.ts': { duration: 60 } }, { 'a.test.ts': { duration: 0 } }).files).toStrictEqual({ 'a.test.ts': { duration: 60 } })
  })
})
