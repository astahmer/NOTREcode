import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderSelection } from '../src/lander-selection.ts'

/**
 * What the lander's unit gate runs and says (one-landing-path P16, `unit_tests` in land-git.sh): the selector's answer
 * read once, the tree guards added when the gated tree's selector did not, a re-gate's own failing unit files, the note
 * the verdict carries, the shard estimate and the cache's hit count.
 */

const selected = {
  _tag: 'Selected',
  files: ['b.test.ts', 'a.test.ts'],
  recorded: 2,
  unrecorded: [],
  added: ['path-readers'],
  bounded: { reason: 'added', paths: ['x.ts', 'y.ts', 'z.ts'] },
  deferred: { files: ['c.test.ts', 'd.test.ts'], seconds: 120, slow: ['s1.test.ts', 's2.test.ts', 's3.test.ts', 's4.test.ts'], budgetSeconds: 900 },
  fallbacks: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'],
}

describe('LanderSelection', () => {
  it('reads a selection once: Selected, Full, or nothing for an answer it cannot decode', () => {
    assert.strictEqual(LanderSelection.decode(JSON.stringify(selected))._tag, 'Some')
    assert.strictEqual(
      LanderSelection.reason(LanderSelection.decode(JSON.stringify({ _tag: 'Full', reason: 'toolchain', paths: ['a', 'b', 'c', 'd'] }))),
      'toolchain a,b,c',
    )
    assert.strictEqual(LanderSelection.reason(LanderSelection.decode('not json')), 'selector-failed ')
  })

  it('runs the selection, the guards the selector did not add and a re-gate unit file, once each and sorted', () => {
    assert.deepStrictEqual(
      LanderSelection.files({
        files: selected.files,
        added: selected.added,
        treeGuards: ['g.test.ts', 'a.test.ts'],
        regate: ['r.test.ts', 'r.system.test.ts'],
      }),
      ['a.test.ts', 'b.test.ts', 'g.test.ts', 'r.test.ts'],
    )
    assert.deepStrictEqual(LanderSelection.files({ files: ['a.test.ts'], added: ['tree-guards'], treeGuards: ['g.test.ts'], regate: [] }), ['a.test.ts'])
  })

  it('notes what ran and why, what was deferred and the fallbacks', () => {
    assert.strictEqual(
      LanderSelection.note({
        count: 4,
        added: selected.added,
        bounded: selected.bounded,
        deferred: selected.deferred,
        fallbacks: selected.fallbacks,
        fileMax: '90',
      }),
      'selected 4 (bounded added x.ts,y.ts+path-readers); deferred 2 (120s recorded) to main-check over the 900s budget; slow over 90s, main-check only: s1.test.ts,s2.test.ts,s3.test.ts; fallback: f1,f2,f3,f4,f5',
    )
    assert.strictEqual(LanderSelection.note({ count: 1, fileMax: '90' }), 'selected 1 (record)')
    assert.strictEqual(
      LanderSelection.note({ count: 1, fileMax: '90', unrelated: { files: ['boots.test.ts'], seconds: 7 } }),
      'selected 1 (record); not related 1 (7s recorded): they read nothing that moved',
    )
  })

  it('estimates the shard work from recorded durations, 3 s for a file with none', () => {
    assert.strictEqual(LanderSelection.work({ durations: new Map([['a.test.ts', 9000]]), files: ['a.test.ts', 'new.test.ts'], speed: 2 }), 6)
  })

  it('reads the cache plan hits and the vitest file list', () => {
    assert.strictEqual(LanderSelection.cacheHits('{"hits":1}\n{"hits":7}\n'), 7)
    assert.strictEqual(LanderSelection.cacheHits('broken'), 0)
    assert.deepStrictEqual(LanderSelection.listedFiles({ json: '[{"file":"/w/a.test.ts"},{"file":"b.test.ts"}]', root: '/w' }), ['a.test.ts', 'b.test.ts'])
    assert.deepStrictEqual(LanderSelection.listedFiles({ json: 'nope', root: '/w' }), [])
  })

  it.effect('answers land-git.sh from the command line: select-files writes the note, select-reason names a refusal', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-selection-' })
      const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
      const lander = Effect.fn(function* (args: ReadonlyArray<string>) {
        const child = yield* spawner.spawn(ChildProcess.make('node', [main, ...args], { cwd: work, stdin: 'ignore' }))
        const [stdout, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 'unbounded' })

        return { stdout, code }
      })
      yield* fs.makeDirectory(path.join(work, 'gates'))
      yield* fs.writeFileString(path.join(work, 'guards.txt'), 'g.test.ts\nmissing.test.ts\n')
      yield* fs.writeFileString(path.join(work, 'g.test.ts'), '')
      yield* fs.writeFileString(path.join(work, 'r.test.ts'), '')
      yield* fs.writeFileString(
        path.join(work, 'gates', 'select.json'),
        JSON.stringify({ _tag: 'Selected', files: ['a.test.ts'], recorded: 1, unrecorded: [] }),
      )

      assert.deepStrictEqual(yield* lander(['select-files', 'gates', '90', 'guards.txt', 'r.test.ts', 'gone.test.ts']), {
        stdout: 'a.test.ts\ng.test.ts\nr.test.ts\n',
        code: 0,
      })
      assert.strictEqual(yield* fs.readFileString(path.join(work, 'gates', 'select.note')), 'selected 3 (record)\n')
      yield* fs.writeFileString(path.join(work, 'gates', 'select.json'), JSON.stringify({ _tag: 'Full', reason: 'no-record', paths: [] }))
      assert.deepStrictEqual(yield* lander(['select-files', 'gates', '90', 'guards.txt']), { stdout: '', code: 1 })
      assert.deepStrictEqual(yield* lander(['select-reason', 'gates']), { stdout: 'no-record \n', code: 0 })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
