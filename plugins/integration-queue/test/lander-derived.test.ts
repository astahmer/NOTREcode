import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderDerived } from '../src/lander-derived.ts'

/**
 * Which red gates the lander's derived repair owns (one-landing-path P16, `derived_owned` in land-git.sh): fmt, regen and
 * map are generated output, a features red counts only beside one of them, and a tests red only when every new failure is
 * a test that reads generated output. Any other red step refuses as it is.
 */

const green = { typecheck: '0', lint: '0', fmt: '0', regen: '0', map: '0', features: '0', tests: '0', system: '0' }

describe('LanderDerived', () => {
  it('owns a gate whose only reds are generated output', () => {
    assert.isTrue(LanderDerived.owned({ rcs: { ...green, regen: '1' }, newTests: [] }))
    assert.isTrue(LanderDerived.owned({ rcs: { ...green, fmt: '1', features: '1' }, newTests: [] }))
    assert.isTrue(
      LanderDerived.owned({
        rcs: { ...green, regen: '1', tests: '1' },
        newTests: ['apps/cli/test/generated.test.ts > tables', 'tooling/regen/test/deep/x.test.ts > y'],
      }),
    )
  })

  it('refuses anything else: a green gate, features alone, a real test red, an unrun or other red step', () => {
    assert.isFalse(LanderDerived.owned({ rcs: green, newTests: [] }))
    assert.isFalse(LanderDerived.owned({ rcs: { ...green, features: '1' }, newTests: [] }))
    assert.isFalse(
      LanderDerived.owned({ rcs: { ...green, regen: '1', tests: '1' }, newTests: ['apps/cli/test/generated.test.ts > t', 'apps/web/test/a.test.ts > b'] }),
    )
    assert.isFalse(LanderDerived.owned({ rcs: { ...green, regen: '1', tests: '1' }, newTests: [] }))
    assert.isFalse(LanderDerived.owned({ rcs: { ...green, regen: '1', system: undefined }, newTests: [] }))
    assert.isFalse(LanderDerived.owned({ rcs: { ...green, regen: '1', typecheck: '2' }, newTests: [] }))
  })

  it.effect('answers land-git.sh from the command line: derived-owned exits 0 only for an owned gate', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-derived-' })
      const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
      const owned = Effect.fn(function* () {
        const child = yield* spawner.spawn(ChildProcess.make('node', [main, 'derived-owned', root], { stdin: 'ignore', stdout: 'ignore' }))

        return yield* child.exitCode
      })
      yield* Effect.forEach(Object.entries(green), ([step, rc]) => fs.writeFileString(path.join(root, `${step}.rc`), `${rc}\n`))
      yield* fs.writeFileString(path.join(root, 'regen.rc'), '1\n')
      assert.strictEqual(yield* owned(), 0)
      yield* fs.writeFileString(path.join(root, 'tests.rc'), '1\n')
      yield* fs.writeFileString(path.join(root, 'tests.new'), 'apps/web/test/a.test.ts > b\n')
      assert.strictEqual(yield* owned(), 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('reruns each file a new red names once, in order', () => {
    assert.deepStrictEqual(LanderDerived.rerunFiles(['b.test.ts > one', 'a.test.ts > two > deep', 'b.test.ts > three', '']), ['a.test.ts', 'b.test.ts'])
  })

  it.effect('commits what the repair changed and notes it, or notes that nothing changed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-derived-commit-' })
      const main = path.join(import.meta.dirname, '..', 'src', 'lander-main.ts')
      const env = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
      const run = Effect.fn(function* (command: string, args: ReadonlyArray<string>) {
        const child = yield* spawner.spawn(ChildProcess.make(command, args, { cwd: work, stdin: 'ignore', env, extendEnv: true }))

        return yield* Stream.mkString(Stream.decodeText(child.stdout))
      })
      yield* run('git', ['init', '-q', '-b', 'main'])
      yield* fs.writeFileString(path.join(work, 'a.ts'), 'a\n')
      yield* run('git', ['add', '-A'])
      yield* run('git', ['commit', '-qm', 'base'])
      yield* fs.writeFileString(path.join(work, 'a.ts'), 'a2\n')
      yield* fs.writeFileString(path.join(work, 'b.gen.ts'), 'b\n')

      assert.match(yield* run('node', [main, 'derived-commit', '0']), /^; derived 2 file\(s\) regenerated and committed in \d+s\n$/)
      assert.strictEqual(yield* run('git', ['status', '--porcelain']), '')
      const message = yield* run('git', ['log', '-1', '--format=%B'])
      assert.include(message, 'chore(derived): regenerate what the line left stale')
      assert.include(message, 'Files: a.ts b.gen.ts')
      assert.match(yield* run('node', [main, 'derived-commit', '0']), /^; derived checks re-ran in \d+s, no file changed\n$/)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
