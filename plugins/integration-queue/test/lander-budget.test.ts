import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderBudget } from '../src/lander-budget.ts'

/**
 * What a bounded test gate runs (one-landing-path P16, `drop_slow`, `budget_full`, `full_budget_note` and `floor_split` in
 * land-git.sh): a file over the per-file cap goes to main-check, the line's own test files and the tree guards always run,
 * the shortest of the rest fill the recorded-seconds budget, and the note names what stayed untested.
 */

const seconds = (entries: Record<string, number>) => new Map(Object.entries(entries).map(([file, value]) => [file, value * 1000]))

describe('LanderBudget', () => {
  it('drops the files recorded over the per-file cap, keeping an unrecorded one', () => {
    const durations = seconds({ 'a.test.ts': 10, 'slow.test.ts': 296 })
    assert.deepStrictEqual(LanderBudget.dropSlow({ durations, maxSeconds: 90, files: ['a.test.ts', 'slow.test.ts', 'new.test.ts'] }), {
      kept: ['a.test.ts', 'new.test.ts'],
      slow: ['slow.test.ts 296'],
    })
  })

  it('keeps the floor, fills the budget with the shortest of the rest and defers the others after the slow ones', () => {
    const durations = seconds({ 'f1.test.ts': 80, 'f2.test.ts': 70, 'f3.test.ts': 80, 'changed.test.ts': 80, 'slow.test.ts': 296 })
    const full = LanderBudget.full({
      durations,
      budgetSeconds: 180,
      maxFiles: 60,
      overheadSeconds: 1,
      unknownCost: 25,
      always: ['changed.test.ts', 'guard.test.ts'],
      slow: ['slow.test.ts 296'],
      files: ['f1.test.ts', 'f2.test.ts', 'f3.test.ts', 'changed.test.ts', 'guard.test.ts', 'new.test.ts'],
    })
    assert.deepStrictEqual(full.kept, ['changed.test.ts', 'f1.test.ts', 'f2.test.ts', 'guard.test.ts', 'new.test.ts'])
    assert.deepStrictEqual(full.deferred, ['slow.test.ts 296', 'f3.test.ts 80'])
    assert.strictEqual(full.unknown, '1')
    assert.deepStrictEqual(
      LanderBudget.full({
        durations,
        budgetSeconds: 180,
        maxFiles: 1,
        overheadSeconds: 1,
        unknownCost: 25,
        always: [],
        slow: [],
        files: ['f1.test.ts', 'f2.test.ts'],
      }).kept,
      ['f2.test.ts'],
    )
  })

  it('runs only the floor when the record names nothing', () => {
    const full = LanderBudget.full({
      durations: new Map(),
      budgetSeconds: 180,
      maxFiles: 60,
      overheadSeconds: 1,
      unknownCost: 25,
      always: ['changed.test.ts'],
      slow: [],
      files: ['changed.test.ts', 'other.test.ts'],
    })
    assert.deepStrictEqual(full, { kept: ['changed.test.ts'], deferred: ['other.test.ts 25'], unknown: 'no-record' })
  })

  it('says what stayed untested in the words the selection uses', () => {
    assert.strictEqual(
      LanderBudget.fullNote({ deferred: ['a.test.ts 80', 'b.test.ts 16'], unknown: '3', unknownCost: 25, budgetSeconds: '180' }),
      '; untested 2 (96s recorded) to main-check over the 180s full budget; 3 unrecorded, costed at 25s',
    )
    assert.strictEqual(
      LanderBudget.fullNote({ deferred: [], unknown: 'no-record', unknownCost: 25, budgetSeconds: '180' }),
      "; no recorded seconds on this host: only the line's test files and the tree guards ran",
    )
    assert.strictEqual(LanderBudget.fullNote({ deferred: [], unknown: undefined, unknownCost: 25, budgetSeconds: '180' }), '')
  })

  it('splits the floor from the rest, in the given order', () => {
    assert.deepStrictEqual(LanderBudget.floorSplit({ always: ['g.test.ts', 'c.test.ts'], files: ['x.test.ts', 'c.test.ts', 'y.test.ts', 'g.test.ts'] }), {
      floor: ['c.test.ts', 'g.test.ts'],
      extra: ['x.test.ts', 'y.test.ts'],
    })
  })

  it.effect('answers land-git.sh from the command line: budget-full writes the deferred list and prints what runs', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-budget-' })
      const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
      const results = path.join(root, 'results.json')
      yield* fs.writeFileString(
        results,
        JSON.stringify({ projects: { unit: { files: { 'a.test.ts': { duration: 80000 }, 'b.test.ts': { duration: 150000 } } } } }),
      )
      yield* fs.writeFileString(path.join(root, 'slow.files'), '')
      yield* fs.writeFileString(path.join(root, 'guards.txt'), 'guard.test.ts\n')
      const child = yield* spawner.spawn(
        ChildProcess.make(
          'node',
          [
            main,
            'budget-full',
            results,
            root,
            path.join(root, 'guards.txt'),
            '180',
            '60',
            '1',
            '25',
            'changed.test.ts',
            'a.test.ts',
            'b.test.ts',
            'guard.test.ts',
            'changed.test.ts',
          ],
          {
            stdin: 'ignore',
          },
        ),
      )
      const [printed, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 'unbounded' })
      assert.strictEqual(code, 0)
      assert.strictEqual(printed, 'a.test.ts\nchanged.test.ts\nguard.test.ts\n')
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'deferred.full')), 'b.test.ts 150\n')
      assert.isFalse(yield* fs.exists(path.join(root, 'deferred.unknown')))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
