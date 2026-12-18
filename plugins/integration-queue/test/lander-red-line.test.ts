import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderRedLine } from '../src/lander-red-line.ts'

/**
 * The one line a refusal names a red step by (one-landing-path P16, `red_line` in land-git.sh): a test gate names a
 * failing test id, or the triage counts once triage left new reds; any other step names its first FAIL or error line,
 * else its last line. The flake and static shadows ride along and never change the red.
 */

const empty = { log: '', rc: '1', failing: [], mainReds: [], newIds: [], flaky: [], rerunWhere: '', shadow: '', m3: '' }

describe('LanderRedLine', () => {
  it('names a test gate by its first failing id, or by vitest exit code when it names none', () => {
    assert.strictEqual(LanderRedLine.of({ ...empty, gate: 'tests', log: ' FAIL  a.test.ts > b\n FAIL  c.test.ts > d\n' }), 'a.test.ts > b')
    assert.strictEqual(LanderRedLine.of({ ...empty, gate: 'system', rc: '137' }), 'vitest exited 137 without naming a failing test (gate-logs/system.log)')
  })

  it('names the triage counts once new reds stayed, with the flake shadow beside them', () => {
    assert.strictEqual(
      LanderRedLine.of({
        ...empty,
        gate: 'tests',
        log: ' FAIL  a.test.ts > b\n',
        failing: ['a.test.ts > b', 'm.test.ts > n', 'f.test.ts > g'],
        mainReds: ['m.test.ts > n'],
        newIds: ['a.test.ts > b'],
        flaky: ['f.test.ts > g'],
        rerunWhere: 'cachyos',
        shadow: 'refuse 1',
      }),
      'reds new=1 already-red-on-main=1 flaky=1; first new: a.test.ts > b; reran alone on cachyos; flake-shadow refuse 1',
    )
  })

  it('names another step by its first FAIL line, else its first error line, else its last line, colors stripped', () => {
    assert.strictEqual(LanderRedLine.of({ ...empty, gate: 'lint', log: 'oxlint: 0 errors\n\u001b[31m FAIL x\u001b[0m\nerror y\n' }), ' FAIL x')
    assert.strictEqual(
      LanderRedLine.of({ ...empty, gate: 'lint', log: 'oxlint: 0 errors\nknip within caps\nTests  3 passed\nsrc/a.ts: Error: bad\n', m3: 'm3 refuse 2' }),
      'src/a.ts: Error: bad; m3 refuse 2',
    )
    assert.strictEqual(LanderRedLine.of({ ...empty, gate: 'fmt', log: 'checking\nsrc/a.ts\n\n  \n' }), 'src/a.ts')
  })

  it.effect('answers land-git.sh from the command line: red-line reads the gate files', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-red-line-' })
      const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
      yield* fs.writeFileString(path.join(root, 'tests.log'), ' FAIL  a.test.ts > b\n')
      yield* fs.writeFileString(path.join(root, 'tests.rc'), '1\n')
      yield* fs.writeFileString(path.join(root, 'tests.failing'), 'a.test.ts > b\n')
      yield* fs.writeFileString(path.join(root, 'tests.new'), 'a.test.ts > b\n')
      yield* fs.writeFileString(path.join(root, 'tests.rerunwhere'), 'RERAN emi\n')
      const child = yield* spawner.spawn(ChildProcess.make('node', [main, 'red-line', 'tests', root], { stdin: 'ignore' }))
      const [printed, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 'unbounded' })
      assert.strictEqual(code, 0)
      assert.strictEqual(printed, 'reds new=1 already-red-on-main=0 flaky=0; first new: a.test.ts > b; reran alone on emi\n')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
