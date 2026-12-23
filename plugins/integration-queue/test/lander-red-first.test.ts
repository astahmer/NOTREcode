import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderRedFirst } from '../src/lander-red-first.ts'

/**
 * The order of a unit gate's floor (`red_first` in land-git.sh): the files near a changed path or red in earlier gates run
 * first, at most `count` of them, nothing is dropped, and a gate with nothing to score keeps the order it had.
 */

const files = ['plugins/a/test/far.test.ts', 'plugins/b/test/near.test.ts', 'plugins/c/test/history.test.ts', 'plugins/b/test/store.test.ts']
const changed = ['plugins/b/src/store.ts']
const history = [{ changed, red: ['plugins/c/test/history.test.ts'] }]
const head = (input: Partial<Parameters<typeof LanderRedFirst.head>[0]>) =>
  LanderRedFirst.head({ files, changed, history: [], durations: new Map(), count: 24, ...input })

describe('LanderRedFirst', () => {
  it('names the test of the changed module first, then its neighbours, and no file without a score', () => {
    assert.deepStrictEqual(head({}), ['plugins/b/test/store.test.ts', 'plugins/b/test/near.test.ts'])
  })

  it('names a file an earlier gate saw red for the same path before a mere neighbour', () => {
    assert.deepStrictEqual(head({ history }), ['plugins/b/test/store.test.ts', 'plugins/c/test/history.test.ts', 'plugins/b/test/near.test.ts'])
    assert.deepStrictEqual(head({ history, count: 1 }), ['plugins/b/test/store.test.ts'])
  })

  it('ranks a slow file after a short one with the same score', () => {
    const durations = new Map([['plugins/b/test/store.test.ts', 80_000]])
    assert.deepStrictEqual(head({ durations }), ['plugins/b/test/near.test.ts', 'plugins/b/test/store.test.ts'])
  })

  it('learns nothing from a gate whose host or tree was broken', () => {
    const broken = [{ changed, red: [...files, ...Array.from({ length: 15 }, (_, index) => `plugins/d/test/${String(index)}.test.ts`)] }]
    assert.deepStrictEqual(head({ history: broken }), head({}))
  })

  it('names each new red of the earlier gates once, and nothing a broken gate saw', () => {
    const broken = Array.from({ length: 15 }, (_, index) => `plugins/d/test/${String(index)}.test.ts`)
    assert.deepStrictEqual(LanderRedFirst.before([['b.test.ts', 'a.test.ts', 'a.test.ts'], [], ['a.test.ts'], broken]), ['a.test.ts', 'b.test.ts'])
  })

  it.effect('the command moves the scored files to the front of the floor and loses none', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'lander-red-first-' })
      const logs = path.join(gates, 'logs')
      yield* fs.makeDirectory(path.join(logs, '20261222-101500-l-one'), { recursive: true })
      yield* fs.writeFileString(path.join(logs, '20261222-101500-l-one', 'changed.files'), `${changed.join('\n')}\n`)
      yield* fs.writeFileString(path.join(logs, '20261222-101500-l-one', 'tests.failing'), 'plugins/c/test/history.test.ts > suite > holds\n')
      yield* fs.writeFileString(path.join(gates, 'changed.files'), `${changed.join('\n')}\n`)
      yield* fs.writeFileString(path.join(gates, 'floor.files'), 'guard.test.ts\nplugins/b/test/near.test.ts\n')
      yield* fs.writeFileString(path.join(gates, 'extra.files'), 'plugins/a/test/far.test.ts\nplugins/c/test/history.test.ts\n')
      const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
      const child = yield* spawner.spawn(
        ChildProcess.make('node', [main, 'red-first', gates, logs, path.join(gates, 'no-results.json'), '24'], { stdin: 'ignore' }),
      )
      const [printed, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 'unbounded' })
      assert.strictEqual(code, 0)
      assert.strictEqual(printed, 'plugins/c/test/history.test.ts\nplugins/b/test/near.test.ts\n')
      assert.strictEqual(
        yield* fs.readFileString(path.join(gates, 'floor.files')),
        'plugins/c/test/history.test.ts\nplugins/b/test/near.test.ts\nguard.test.ts\n',
      )
      assert.strictEqual(yield* fs.readFileString(path.join(gates, 'extra.files')), 'plugins/a/test/far.test.ts\n')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
