import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Known reds shrink when a gate that lands ran a red row's file and the test passed (`kr_drop_passed` in land-git.sh).
 * vitest 5 prints a file line's project as a colored badge, ` ✓  unit  a.test.ts (2 tests) 5ms` once the color is
 * stripped, with no pipes around the name. `ran_files` read only the old `|unit|` form, so it found no file in a real gate
 * log (0 of 59 file lines in landq 1671's) and the list only ever grew: rows stayed "already red on main" after main
 * passed them. The log below is a real gate log's shape, color codes included.
 */

const esc = '\u001b'
const fileLine = (mark: string, file: string, tail: string) =>
  ` ${esc}[32m${mark}${esc}[39m ${esc}[30m${esc}[42m unit ${esc}[49m${esc}[39m ${file} ${esc}[2m(${esc}[22m${tail}${esc}[2m)${esc}[22m 5ms`
const gateLog = [
  fileLine('✓', 'tooling/x/test/a.test.ts', '2 tests'),
  fileLine('❯', 'tooling/x/test/b.test.ts', '1 test | 1 failed'),
  `${esc}[31m⎯⎯⎯⎯⎯⎯${esc}[39m${esc}[1m${esc}[41m Failed Tests 1 ${esc}[49m${esc}[22m${esc}[31m⎯⎯⎯⎯⎯⎯⎯${esc}[39m`,
  `${esc}[41m${esc}[1m FAIL ${esc}[22m${esc}[49m ${esc}[30m${esc}[42m unit ${esc}[49m${esc}[39m tooling/x/test/b.test.ts${esc}[2m > ${esc}[22mb${esc}[2m > ${esc}[22mstill red`,
  `${esc}[2m Test Files ${esc}[22m 1 failed | 1 passed (2)`,
  '',
].join('\n')

const knownReds = [
  'main 0000000 t',
  'checked *',
  'red tooling/x/test/a.test.ts > a > goes green',
  'red tooling/x/test/b.test.ts > b > still red',
  'red tooling/x/test/c.test.ts > c > not run',
  '',
].join('\n')

const caseOfDrop = (input: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly root: string }) =>
  Effect.gen(function* () {
    const join = (...parts: ReadonlyArray<string>) => input.path.join(input.root, ...parts)
    const keys = [
      'LANDER_CLONE',
      'LANDER_WT',
      'LANDER_MAIN_WT',
      'LANDER_GATES',
      'LANDER_GATE_LOGS',
      'LANDER_TEST_MAP',
      'LANDER_FLAKES',
      'LANDER_GATES_FILE',
      'LANDER_SHARD_HOSTS',
    ]
    const config = join('lander.conf')
    const reds = join('known-reds.txt')
    yield* input.fs.writeFileString(config, `${keys.map(key => `${key}=${join(key)}`).join('\n')}\nLANDER_KNOWN_REDS=${reds}\n`)
    yield* input.fs.writeFileString(reds, knownReds)
    yield* input.fs.writeFileString(join('tests.log'), gateLog)
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const land = input.path.join(import.meta.dirname, '..', 'land-git.sh')
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(
            'bash',
            [
              '-c',
              'cd "$2" || exit 1; LANDER_CONFIG=$1 LAND_W=$2 LAND_SOURCE_ONLY=1 . "$3"; kr_drop_passed "$4"',
              'land',
              config,
              input.root,
              land,
              join('tests.log'),
            ],
            {
              stdin: 'ignore',
            },
          ),
        )
        yield* Stream.runDrain(child.stdout)
        const code = yield* child.exitCode

        return Number(code)
      }),
    )
    assert.strictEqual(exitCode, 0)
    const left = (yield* input.fs.readFileString(reds)).split('\n')
    assert.notInclude(left, 'red tooling/x/test/a.test.ts > a > goes green', 'a red whose file ran and passed stayed')
    assert.include(left, 'red tooling/x/test/b.test.ts > b > still red')
    assert.include(left, 'red tooling/x/test/c.test.ts > c > not run')
  })

describe('known reds drop what a landed gate passed', () => {
  it.effect(
    'a vitest 5 log (project badge, no pipes) drops the passed red and keeps the failed and unrun ones',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectory({ prefix: 'notrecode-known-reds-' })
        return yield* caseOfDrop({ fs, path, root }).pipe(Effect.ensuring(fs.remove(root, { recursive: true }).pipe(Effect.ignore)))
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
