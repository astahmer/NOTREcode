import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderKnownReds } from '../src/lander-known-reds.ts'

/**
 * The lander's known reds (one-landing-path P16, `kr_drop_passed` and `kr_reds` in land-git.sh): failing unit test ids
 * at main's tip, so a refusal says "already red on main" or "new". A row whose file ran without that test failing is
 * green now and goes; a row whose file was deleted is not carried into a new main's list.
 */

const knownReds = [
  'main 1111111 2026-12-18 09:00:00',
  'checked tooling/a/test/a.test.ts',
  'red tooling/a/test/a.test.ts > a > still red',
  'red tooling/a/test/a.test.ts > a > fixed',
  'red tooling/b/test/b.test.ts > b > never ran',
  'red tooling/c/test/c.test.ts',
  'red tooling/a/test/a.test.ts > a > still red',
  '',
].join('\n')

const lander = (input: { readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
    const child = yield* spawner.spawn(ChildProcess.make('node', [main, ...input.args], { stdin: 'ignore', cwd: input.cwd }))
    const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr))], {
      concurrency: 2,
    })
    const code = yield* child.exitCode

    return { stdout, stderr, code: Number(code) }
  }).pipe(Effect.scoped)

describe('the lander keeps its known reds', () => {
  it('drops a row whose file ran without that test failing, keeps the rest once each', () => {
    const next = LanderKnownReds.dropPassed({
      knownReds,
      ranFiles: ['tooling/a/test/a.test.ts', 'tooling/c/test/c.test.ts'],
      failingIds: ['tooling/a/test/a.test.ts > a > still red'],
    })

    assert.strictEqual(
      next,
      [
        'main 1111111 2026-12-18 09:00:00',
        'checked tooling/a/test/a.test.ts',
        'red tooling/a/test/a.test.ts > a > still red',
        'red tooling/b/test/b.test.ts > b > never ran',
        '',
      ].join('\n'),
    )
  })

  it('leaves the list untouched when the logs ran no file', () => {
    assert.strictEqual(LanderKnownReds.dropPassed({ knownReds, ranFiles: [], failingIds: [] }), knownReds)
  })

  it('names the red ids, in file order', () => {
    assert.deepStrictEqual(LanderKnownReds.redIds(knownReds), [
      'tooling/a/test/a.test.ts > a > still red',
      'tooling/a/test/a.test.ts > a > fixed',
      'tooling/b/test/b.test.ts > b > never ran',
      'tooling/c/test/c.test.ts',
      'tooling/a/test/a.test.ts > a > still red',
    ])
  })

  it('starts a new main with the carried reds, and reads the main a list belongs to', () => {
    assert.strictEqual(LanderKnownReds.mainOf(knownReds), '1111111')
    assert.isUndefined(LanderKnownReds.mainOf(''))
    assert.strictEqual(
      LanderKnownReds.forNewMain({ main: '2222222', time: '2026-12-18 10:00:00', carried: ['tooling/a/test/a.test.ts > a > still red'] }),
      'main 2222222 2026-12-18 10:00:00\nred tooling/a/test/a.test.ts > a > still red\n',
    )
  })

  it('names the files nothing checked on this main; `checked *` covers unit files, never a system file', () => {
    const ids = ['tooling/a/test/a.test.ts > a > x', 'tooling/d/test/d.test.ts > d', 'apps/web/test/w.system.test.ts > w', 'tooling/d/test/d.test.ts > e']
    assert.deepStrictEqual(LanderKnownReds.unchecked({ knownReds, ids }), ['apps/web/test/w.system.test.ts', 'tooling/d/test/d.test.ts'])
    assert.deepStrictEqual(LanderKnownReds.unchecked({ knownReds: `${knownReds}checked *\n`, ids }), ['apps/web/test/w.system.test.ts'])
  })

  it('adds rows once each, keeping the first of every line', () => {
    assert.strictEqual(
      LanderKnownReds.addRows({ knownReds: 'main 1 t\nred a.test.ts\nred a.test.ts\n', rows: ['checked a.test.ts', 'red a.test.ts', 'red b.test.ts'] }),
      'main 1 t\nred a.test.ts\nchecked a.test.ts\nred b.test.ts\n',
    )
  })

  it('reads main-check’s answers: green and red files are checked, unknown ones still need a run on main', () => {
    const answered = 'green tooling/d/test/d.test.ts\nred tooling/e/test/e.test.ts\nunknown apps/web/test/w.system.test.ts\n'
    assert.deepStrictEqual(LanderKnownReds.answers(answered), {
      checked: ['tooling/d/test/d.test.ts', 'tooling/e/test/e.test.ts'],
      green: ['tooling/d/test/d.test.ts'],
      unknown: ['apps/web/test/w.system.test.ts'],
    })
  })

  it('counts a known red as main’s only while main-check did not run its file green', () => {
    assert.deepStrictEqual(LanderKnownReds.mainReds({ knownReds, greenFiles: ['tooling/a/test/a.test.ts'] }), [
      'tooling/b/test/b.test.ts > b > never ran',
      'tooling/c/test/c.test.ts',
    ])
  })

  it.effect(
    'answers land-git.sh from the command line: kr-drop-passed rewrites the list, kr-reds prints the ids whose file exists',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-kr-' })
        const kr = path.join(root, 'known-reds.txt')
        const log = path.join(root, 'tests.log')
        yield* fs.writeFileString(kr, knownReds)
        yield* fs.writeFileString(
          log,
          [
            ' ✓  unit  tooling/a/test/a.test.ts (2 tests) 5ms',
            ' ✓  unit  tooling/c/test/c.test.ts (1 test) 3ms',
            '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
            ' FAIL  unit  tooling/a/test/a.test.ts > a > still red',
            '',
          ].join('\n'),
        )

        assert.deepStrictEqual(yield* lander({ args: ['kr-drop-passed', kr, log, path.join(root, 'missing.log')], cwd: root }), {
          stdout: '',
          stderr: '',
          code: 0,
        })
        assert.strictEqual(
          yield* fs.readFileString(kr),
          LanderKnownReds.dropPassed({
            knownReds,
            ranFiles: ['tooling/a/test/a.test.ts', 'tooling/c/test/c.test.ts'],
            failingIds: ['tooling/a/test/a.test.ts > a > still red'],
          }),
        )

        yield* fs.makeDirectory(path.join(root, 'tooling/a/test'), { recursive: true })
        yield* fs.writeFileString(path.join(root, 'tooling/a/test/a.test.ts'), '')
        assert.deepStrictEqual(yield* lander({ args: ['kr-reds', kr], cwd: root }), {
          stdout: 'tooling/a/test/a.test.ts > a > still red\n',
          stderr: '',
          code: 0,
        })
        assert.deepStrictEqual(yield* lander({ args: ['kr-reds', path.join(root, 'none.txt')], cwd: root }), { stdout: '', stderr: '', code: 0 })
        assert.deepStrictEqual(yield* lander({ args: ['kr-drop-passed', path.join(root, 'none.txt'), log], cwd: root }), { stdout: '', stderr: '', code: 0 })
        assert.isFalse(yield* fs.exists(path.join(root, 'none.txt')))

        yield* fs.writeFileString(kr, knownReds)
        assert.deepStrictEqual(yield* lander({ args: ['kr-for-main', kr, '1111111', 'now'], cwd: root }), { stdout: '', stderr: '', code: 0 })
        assert.strictEqual(yield* fs.readFileString(kr), knownReds)
        assert.deepStrictEqual(yield* lander({ args: ['kr-for-main', kr, '2222222', '2026-12-18 10:00:00'], cwd: root }), { stdout: '', stderr: '', code: 0 })
        assert.strictEqual(
          yield* fs.readFileString(kr),
          'main 2222222 2026-12-18 10:00:00\nred tooling/a/test/a.test.ts > a > still red\nred tooling/a/test/a.test.ts > a > fixed\nred tooling/a/test/a.test.ts > a > still red\n',
        )

        const ids = path.join(root, 'tests.failing')
        yield* fs.writeFileString(ids, 'tooling/a/test/a.test.ts > a > fixed\napps/web/test/w.system.test.ts > w\n')
        assert.deepStrictEqual(yield* lander({ args: ['kr-unchecked', kr, ids], cwd: root }), {
          stdout: 'apps/web/test/w.system.test.ts\ntooling/a/test/a.test.ts\n',
          stderr: '',
          code: 0,
        })

        const answered = path.join(root, 'main-record.txt')
        yield* fs.writeFileString(answered, 'green tooling/a/test/a.test.ts\nunknown apps/web/test/w.system.test.ts\n')
        assert.deepStrictEqual(yield* lander({ args: ['kr-record', kr, answered], cwd: root }), {
          stdout: 'apps/web/test/w.system.test.ts\n',
          stderr: '',
          code: 0,
        })
        assert.include(yield* fs.readFileString(kr), 'checked tooling/a/test/a.test.ts\n')
        assert.deepStrictEqual(yield* lander({ args: ['kr-main-reds', kr, answered], cwd: root }), { stdout: '', stderr: '', code: 0 })

        const rerun = path.join(root, 'main-rerun.log')
        yield* fs.makeDirectory(path.join(root, 'apps/web/test'), { recursive: true })
        yield* fs.writeFileString(path.join(root, 'apps/web/test/w.system.test.ts'), '')
        yield* fs.writeFileString(
          rerun,
          ' ×  system  apps/web/test/w.system.test.ts (1 test | 1 failed) 9ms\n⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\n FAIL  system  apps/web/test/w.system.test.ts > w\n Test Files  1 failed (1)\n',
        )
        assert.deepStrictEqual(yield* lander({ args: ['kr-rerun', kr, rerun, 'apps/web/test/w.system.test.ts'], cwd: root }), {
          stdout: '',
          stderr: '',
          code: 0,
        })
        const afterRerun = yield* fs.readFileString(kr)
        assert.include(afterRerun, 'checked apps/web/test/w.system.test.ts\nred apps/web/test/w.system.test.ts > w\n')
        assert.deepStrictEqual(yield* lander({ args: ['kr-main-reds', kr, path.join(root, 'none.txt')], cwd: root }), {
          stdout: 'tooling/a/test/a.test.ts > a > still red\ntooling/a/test/a.test.ts > a > fixed\napps/web/test/w.system.test.ts > w\n',
          stderr: '',
          code: 0,
        })

        yield* fs.writeFileString(rerun, ' FAIL  system  apps/web/test/z.system.test.ts > z\n')
        assert.deepStrictEqual(yield* lander({ args: ['kr-rerun', kr, rerun, 'apps/web/test/z.system.test.ts'], cwd: root }), {
          stdout: '',
          stderr: '',
          code: 0,
        })
        assert.strictEqual(yield* fs.readFileString(kr), afterRerun)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
