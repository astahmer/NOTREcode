import { describe, expect, it } from 'vitest'
import { FanInGraph } from '../../fan-in/graph.ts'
import { FleetMap } from '../fleet-map.ts'
import { AffectedTests, type Plan, type Ran } from '../t.ts'

const { gateFilesIn, readersOf, verdictOf } = AffectedTests

const plan = (over: Partial<Plan> = {}): Plan => ({ files: ['a.test.ts', 'b.test.ts'], left: [], system: [], ...over })
const ran = (over: Partial<Ran> = {}): Ran => ({ exit: 0, files: ['a.test.ts', 'b.test.ts'], passed: 5, failed: 0, total: 5, ...over })

/** An agent reads the last line and the exit code, so nothing short of everything planned may say PASS or exit 0. */
describe('the verdict of node --run t', () => {
  it('passes when every planned file ran and nothing was left out', () => {
    expect(verdictOf(plan(), ran())).toStrictEqual({ exit: 0, line: 't: PASS: 2 files, 5 tests passed' })
    expect(verdictOf(plan(), ran({ total: 6 })).line).toBe('t: PASS: 2 files, 5 tests passed, 1 skipped')
  })

  it.each([
    ['files over the cap', plan({ tree: [], left: ['c.test.ts'] }), ran(), '1 affected file left out'],
    ['a planned file Vitest never collected', plan(), ran({ files: ['a.test.ts'] }), 'not collected by the unit project: b.test.ts'],
    ['a system file', plan({ system: ['s.system.test.ts'] }), ran(), 'system files not run: s.system.test.ts'],
    ['a selection without the map', plan({ unsure: 'selected from the import graph' }), ran(), 'selected from the import graph'],
    ['no test that ran', plan(), ran({ passed: 0, total: 3 }), 'no test ran'],
  ])('is partial, exit 3, for %s', (_, planned, result, reason) => {
    const verdict = verdictOf(planned, result)
    expect(verdict.exit).toBe(3)
    expect(verdict.line).toContain('PARTIAL, NOT A FULL PASS')
    expect(verdict.line).toContain(reason)
  })

  it('says in every verdict of an edit how many affected files it left out, also when all it ran is green', () => {
    const tree = ['g.test.ts', 'h.test.ts']
    expect(verdictOf(plan({ tree }), ran())).toStrictEqual({
      exit: 0,
      line: 't: PASS: 2 files, 5 tests passed; 2 affected files left to the landing gate',
    })
    expect(verdictOf(plan({ tree: [] }), ran()).line).toBe('t: PASS: 2 files, 5 tests passed; 0 affected files left to the landing gate')
    const cut = plan({ tree, left: ['c.test.ts'] })
    const left = '; 1 affected file left out over the cap, 2 affected files left to the landing gate'
    expect(verdictOf(cut, ran()).line).toBe(`t: PARTIAL, NOT A FULL PASS: 2 files, 5 tests passed${left}; --budget <s> raises the cap`)
    expect(verdictOf(cut, ran({ exit: 1, failed: 1, passed: 4 })).line).toBe(`t: FAILED: 1 test failed, 4 passed${left}`)
  })

  it('is red for a failed test, for an error outside every test, and before any partial reason', () => {
    expect(verdictOf(plan({ left: ['c.test.ts'] }), ran({ exit: 1, failed: 1, passed: 4 }))).toStrictEqual({
      exit: 1,
      line: 't: FAILED: 1 test failed, 4 passed',
    })
    expect(verdictOf(plan(), ran({ exit: 1 })).line).toContain('no test failed: read the error above')
    expect(verdictOf(plan(), ran({ exit: 0, failed: 1 })).exit).toBe(1)
  })

  it('passes the queue answer on: 75, nothing ran', () => {
    expect(verdictOf(plan(), ran({ exit: 75, files: [], passed: 0, total: 0 })).exit).toBe(75)
  })
})

describe('the tests left to the landing gate', () => {
  const trace = (sources: number) => ({ read: Array.from({ length: sources }, (_, at) => `packages/p/src/m${String(at)}.ts`), listed: [], probed: [] })

  it('holds a test that reads the whole tree only when reading is the one reason it was selected', () => {
    const traces = new Map([
      ['scan.test.ts', trace(100)],
      ['scan-and-load.test.ts', trace(100)],
      ['few.test.ts', trace(99)],
    ])
    const why = {
      'scan.test.ts': ['traced packages/p/src/m1.ts'],
      'scan-and-load.test.ts': ['traced packages/p/src/m1.ts', 'imports packages/p/src/m1.ts'],
      'few.test.ts': ['traced packages/p/src/m1.ts'],
      'untraced.test.ts': ['imports packages/p/src/m1.ts'],
    }
    expect(gateFilesIn({ guards: [], why, traces })).toStrictEqual(['scan.test.ts'])
  })

  it('holds a listed guard, but not one that is the unit test of an edited module of its own package', () => {
    const why = {
      'packages/p/test/m1.test.ts': ['imports packages/p/src/m1.ts', 'tree-guard'],
      'packages/q/test/rules.test.ts': ['imports packages/p/src/m1.ts', 'tree-guard'],
      'packages/p/test/rules.test.ts': ['tree-guard'],
    }
    expect(gateFilesIn({ guards: Object.keys(why), why, traces: new Map() })).toStrictEqual(['packages/q/test/rules.test.ts', 'packages/p/test/rules.test.ts'])
  })
})

describe('the selection without a map', () => {
  const graph = FanInGraph.build({
    files: [
      { path: 'packages/p/src/deep.ts', text: 'export const deep = 1' },
      { path: 'packages/p/src/mid.ts', text: `export { deep } from './deep.ts'` },
      { path: 'packages/p/src/other.ts', text: 'export const other = 1' },
      { path: 'packages/p/test/mid.test.ts', text: `import '../src/mid.ts'` },
      { path: 'packages/p/test/other.test.ts', text: `import '../src/other.ts'` },
      { path: 'tooling/vitest/reset-url.ts', text: '' },
    ],
    packages: [],
  })

  it('names the test files that load a changed module through any chain, and a changed test file', () => {
    expect(readersOf(graph, ['packages/p/src/deep.ts'])).toStrictEqual(['packages/p/test/mid.test.ts'])
    expect(readersOf(graph, ['packages/p/test/other.test.ts'])).toStrictEqual(['packages/p/test/other.test.ts'])
    expect(readersOf(graph, ['docs/note.md'])).toStrictEqual([])
  })

  it('names every test file for a setup file: each one loads it', () => {
    expect(readersOf(graph, ['tooling/vitest/reset-url.ts'])).toStrictEqual(['packages/p/test/mid.test.ts', 'packages/p/test/other.test.ts'])
  })
})

describe('NOTRECODE_TEST_MAP', () => {
  it('reads a folder here or one behind an SSH target, and refuses what a shell would read as more than a path', () => {
    expect(FleetMap.sourceOf('/srv/test-map')).toStrictEqual({ _tag: 'Folder', folder: '/srv/test-map' })
    expect(FleetMap.sourceOf('builder:maps/unit')).toStrictEqual({ _tag: 'Ssh', target: 'builder', folder: 'maps/unit' })
    expect(FleetMap.sourceOf('builder:maps; echo hi')).toBeUndefined()
    expect(FleetMap.sourceOf('-oProxyCommand=x:maps')).toBeUndefined()
  })
})
