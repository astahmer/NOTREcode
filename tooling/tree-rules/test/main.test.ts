import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, layer } from '@effect/vitest'
import { Effect, FileSystem, Path, Runtime } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { checkTree, treeCheck } from '../main.ts'

const run = Effect.fn('git')(function* (root: string, ...args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false']
  assert.strictEqual(Number(yield* spawner.exitCode(ChildProcess.make('git', [...identity, ...args], { cwd: root }))), 0, args.join(' '))
})

/** A repository of two commits: `old.ts` and then `new.ts` each set a native title. */
const planted = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'tree-check-' })
  const directory = path.join(root, 'plugins/x/ui')
  yield* fs.makeDirectory(directory, { recursive: true })
  yield* run(root, 'init', '-q')
  for (const name of ['old', 'new']) {
    yield* fs.writeFileString(path.join(directory, `${name}.ts`), "export const view = (h: any) => h.div.attr('title', 'x')\n")
    yield* run(root, 'add', '.')
    yield* run(root, 'commit', '-qm', name)
  }

  return { root, file: path.join(directory, 'new.ts') }
})

layer(NodeServices.layer)('tree:check', it => {
  it.effect('names the rule, the file and whether the change touched it', () =>
    Effect.gen(function* () {
      const { root } = yield* planted
      const report = yield* checkTree({ root, base: 'HEAD~1', head: 'HEAD' })
      assert.isFalse(report.green)
      assert.strictEqual(report.filesRead, 2)
      assert.deepStrictEqual(
        report.reds.filter(red => red.rule === 'native-titles'),
        [
          { rule: 'native-titles', file: 'plugins/x/ui/new.ts', message: 'plugins/x/ui/new.ts:1', changed: true },
          { rule: 'native-titles', file: 'plugins/x/ui/old.ts', message: 'plugins/x/ui/old.ts:1', changed: false },
        ],
      )
    }).pipe(Effect.scoped),
  )

  it.effect('refuses a source it cannot read, by name', () =>
    Effect.gen(function* () {
      const { root, file } = yield* planted
      const fs = yield* FileSystem.FileSystem
      yield* fs.chmod(file, 0o000)
      const report = yield* checkTree({ root })
      assert.deepStrictEqual(
        report.reds.filter(red => red.file === 'plugins/x/ui/new.ts').map(red => red.rule),
        ['reach'],
      )
    }).pipe(Effect.scoped),
  )

  it.effect('skips a file that disappears between the listing and its read', () =>
    Effect.gen(function* () {
      const { root, file } = yield* planted
      const fs = yield* FileSystem.FileSystem
      // The real file system; it only removes the file at the moment another process would have.
      const racing = FileSystem.FileSystem.of({
        ...fs,
        readFileString: (name, encoding) =>
          name === file ? Effect.andThen(fs.remove(file), fs.readFileString(name, encoding)) : fs.readFileString(name, encoding),
      })
      const report = yield* checkTree({ root }).pipe(Effect.provideService(FileSystem.FileSystem, racing))
      assert.isFalse(yield* fs.exists(file))
      assert.deepStrictEqual(
        report.reds.filter(red => red.file.startsWith('plugins/x')).map(red => [red.rule, red.file]),
        [['native-titles', 'plugins/x/ui/old.ts']],
      )
      assert.strictEqual(report.filesRead, 1)
    }).pipe(Effect.scoped),
  )

  it.effect('refuses a directory it cannot list, by name', () =>
    Effect.gen(function* () {
      const { root, file } = yield* planted
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* Effect.acquireRelease(fs.chmod(path.dirname(file), 0o000), () => Effect.orDie(fs.chmod(path.dirname(file), 0o755)))
      const report = yield* checkTree({ root })
      assert.deepStrictEqual(
        report.reds.filter(red => red.file.startsWith('plugins/x')).map(red => [red.rule, red.file]),
        [['reach', 'plugins/x/ui']],
      )
    }).pipe(Effect.scoped),
  )

  it.effect('exits 1 on a red', () =>
    Effect.gen(function* () {
      const { root } = yield* planted
      const error = yield* Effect.flip(treeCheck({ root, args: [] }))
      assert.strictEqual(error._tag, 'TreeRed')
      assert.strictEqual(Runtime.getErrorExitCode(error), 1)
    }).pipe(Effect.scoped),
  )

  it.effect('exits 2 and judges nothing when the checkout is not the head, or an argument is unknown', () =>
    Effect.gen(function* () {
      const { root, file } = yield* planted
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(file, 'export {}\n')
      const moved = yield* Effect.flip(treeCheck({ root, args: ['--head', 'HEAD'] }))
      assert.strictEqual(Runtime.getErrorExitCode(moved), 2)
      assert.include(String(moved), 'plugins/x/ui/new.ts')
      for (const args of [['--bse', 'HEAD'], ['--base'], ['--base', 'no-such-revision']])
        assert.strictEqual(Runtime.getErrorExitCode(yield* Effect.flip(treeCheck({ root, args }))), 2, args.join(' '))
    }).pipe(Effect.scoped),
  )
})
