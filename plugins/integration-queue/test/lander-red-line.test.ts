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
    assert.strictEqual(
      LanderRedLine.of({ ...empty, gate: 'tests', log: '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯\n FAIL  a.test.ts > b\n FAIL  c.test.ts > d\n' }),
      'a.test.ts > b',
    )
    assert.strictEqual(LanderRedLine.of({ ...empty, gate: 'system', rc: '137' }), 'vitest exited 137 without naming a failing test (gate-logs/system.log)')
  })

  it('names a type error by its file and message, also inside the one JSON line the cached typecheck prints', () => {
    const error = "apps/web/src/web/view-tables.ts(17,18): error TS2322: Type 'A' is not assignable to type 'B'."
    const cached = JSON.stringify({ task: 'typecheck', key: '-', ok: false, millis: 7169, detail: `typecheck: affected: \n\n${error}\n  more` })
    const served = '{"task":"typecheck @notrecode/acp","ok":false,"detail":"cached"}'
    assert.strictEqual(LanderRedLine.of({ ...empty, gate: 'typecheck', log: `${served}\n${cached}\n` }), error)
    assert.strictEqual(LanderRedLine.of({ ...empty, gate: 'typecheck', log: `checking\n${error}\n  more\n` }), error)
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

  it('carries what every new red said, times and stack left out, and nothing when a red left no message', () => {
    const summary = (blocks: ReadonlyArray<string>) => `⎯⎯⎯ Failed Tests ${String(blocks.length)} ⎯⎯⎯\n\n${blocks.join('\n')}\n Test Files  1 failed (1)\n`
    const red = (id: string, said: string, line: number) => ` FAIL  ${id}\n${said}\n ❯ ${id.split(' ')[0] ?? ''}:${String(line)}:3\n⎯⎯⎯⎯[1/2]⎯`
    const said = (log: string, newIds: ReadonlyArray<string>) =>
      / said=([0-9a-f]+); first new: a\.test\.ts > b;/u.exec(LanderRedLine.of({ ...empty, gate: 'tests', log, newIds, rerunWhere: 'm1' }))?.[1]
    const a = 'a.test.ts > b'
    const c = 'c.test.ts > d'
    const first = said(summary([red(a, 'Error: took 3001 ms', 4), red(c, 'Error: no', 9)]), [a, c])
    assert.isDefined(first)
    assert.strictEqual(said(summary([red(a, 'Error: took 2998 ms', 7), red(c, 'Error: no', 9)]), [a, c]), first)
    assert.notStrictEqual(said(summary([red(a, 'Error: took 3001 ms', 4), red(c, 'Error: yes', 9)]), [a, c]), first)
    assert.isUndefined(said(summary([red(a, 'Error: took 3001 ms', 4)]), [a, c]))
    // vitest prints one block under the names of all tests that failed alike.
    assert.isDefined(said(summary([` FAIL  ${a}`, red(c, 'Error: no', 9)]), [a, c]))
  })

  it('names another step by its first FAIL line, else its first error line, else its last line, colors stripped', () => {
    assert.strictEqual(LanderRedLine.of({ ...empty, gate: 'lint', log: 'oxlint: 0 errors\n\u001b[31m FAIL x\u001b[0m\nerror y\n' }), ' FAIL x')
    assert.strictEqual(
      LanderRedLine.of({ ...empty, gate: 'lint', log: 'oxlint: 0 errors\nknip within caps\nTests  3 passed\nsrc/a.ts: Error: bad\n', m3: 'm3 refuse 2' }),
      'src/a.ts: Error: bad; m3 refuse 2',
    )
    assert.strictEqual(LanderRedLine.of({ ...empty, gate: 'fmt', log: 'checking\nsrc/a.ts\n\n  \n' }), 'src/a.ts')
  })

  it('names a knip cap red by its cap and first finding, never by the green oxlint summary that heads the lint log', () => {
    const log = [
      '[lint red 13.8 s]',
      'Found 0 warnings and 0 errors.',
      'Finished in 13.0s on 7448 files with 152 rules using 10 threads.',
      'lint steps: oxlint 13.1 s, cycles 9.1 s, unused 2.4 s',
      '',
      'over cap: apps/web exports 1 > 0',
      '  apps/web/src/web/views/context-card-folds.ts:9 unused exports CardFold',
      'Delete the unused file, export, type or dependency listed above (each names its file and line).',
      'lint: 1 of 7 steps red: unused. Each red step’s own findings are above; fix them all before landing.',
    ].join('\n')
    assert.strictEqual(
      LanderRedLine.of({ ...empty, gate: 'lint', log }),
      'over cap: apps/web exports 1 > 0; apps/web/src/web/views/context-card-folds.ts:9 unused exports CardFold',
    )
  })

  it('names the oxlint finding with its file, and the knip one beside it when both steps are red (2026-12-24)', () => {
    const oxlint = [
      '',
      '  x notrecode(no-effect-gen-arrow): `inTime` is a named effect written as an arrow returning Effect.gen, so a trace cannot name it',
      '    ,-[plugins/catch-up/src/check.ts:54:7]',
      ' 53 |  */',
      '    `----',
      '',
      'Found 0 warnings and 1 error.',
    ]
    const knip = ['over cap: plugins/workspace exports 1 > 0', '  plugins/workspace/src/git.ts:103 unused exports gitReadsOnly']
    const line = (log: ReadonlyArray<string>) => LanderRedLine.of({ ...empty, gate: 'lint', log: log.join('\n') })
    assert.match(line(oxlint), /^plugins\/catch-up\/src\/check\.ts:54 notrecode\(no-effect-gen-arrow\): `inTime` is a named effect/u)
    const both = line([...oxlint, ...knip])
    assert.match(both, /^plugins\/catch-up\/src\/check\.ts:54 notrecode\(no-effect-gen-arrow\): /u)
    assert.match(both, /; over cap: plugins\/workspace exports 1 > 0; plugins\/workspace\/src\/git\.ts:103 unused/u)
    assert.isAtMost(both.length, 200)
  })

  it('skips the green oxlint summary for a lint red in another step', () => {
    const log = 'Found 0 warnings and 0 errors.\n[16:28:50.763] ERROR (#1): UnusedWorkspaceDependencies: 1 workspace dependency no source references.\n'
    assert.strictEqual(
      LanderRedLine.of({ ...empty, gate: 'lint', log }),
      '[16:28:50.763] ERROR (#1): UnusedWorkspaceDependencies: 1 workspace dependency no source references.',
    )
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
