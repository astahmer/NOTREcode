import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Option, Path } from 'effect'
import { Digest } from 'effect/crypto'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { recordOf, traceOf } from '../../../plugins/project-checks/src/test-select.ts'
import { closureKeyOf } from '../cache.ts'
import { linksOf, listingOf } from '../closure.ts'
import { readTree } from '../inputs.ts'
import { unitKey, unitsOf } from '../packages.ts'

/**
 * A landing changes a few files. Before 2026-12-08 every per-file test key and every typecheck key carried a hash of the
 * whole tree, so a plan edit or an unrelated plugin's change missed every check (measured: 0 cache hits in 270 of 286
 * gates). These are the assertions that keep the closure the only input: a file nothing touched keeps its key, and a file
 * whose imports, reads, listings or dependencies moved does not.
 */
const layer = Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto)

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make('git', [...args], { cwd, stdin: 'ignore' }))
      return yield* handle.exitCode
    }),
  )

/** A checkout with two workspace packages (`b` depends on `a`), tooling that imports `a`, and one recorded unit test. */
const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const write = (file: string, text: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fs.writeFileString(path.join(root, file), text)
    })
  yield* write('package.json', '{}')
  yield* write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n")
  yield* write('tsconfig.json', JSON.stringify({ include: ['packages/*/src', 'tooling'] }))
  yield* write('packages/a/package.json', JSON.stringify({ name: 'a' }))
  yield* write('packages/a/src/a.ts', 'export const a = 1\n')
  yield* write('packages/b/package.json', JSON.stringify({ name: 'b', dependencies: { a: 'workspace:*' } }))
  yield* write('packages/b/src/b.ts', "import { a } from 'a'\nexport const b = a + 1\n")
  yield* write('tooling/check/run.ts', "import { a } from 'a'\nimport { helper } from 'effect'\nexport const c = helper(a)\n")
  yield* write('tooling/check/other.ts', 'export const other = 2\n')
  yield* write('docs/notes.md', 'notes\n')
  yield* write('plans/work.md', 'a plan\n')
  yield* write('test/a.test.ts', "import { a } from '../packages/a/src/a.ts'\nexport const fromA = a\n")
  yield* write('data/notes.txt', 'one\n')
  // git tracks the link and its target, and no path through it: `.agents/skills` in this repository is one.
  yield* write('behind/notes.md', 'one\n')
  const link = (target: string, name: string) => fs.symlink(target, path.join(root, name))
  yield* link('behind', 'linked')
  // What Vitest writes after a recorded run: `test/a.test.ts` loaded itself and `packages/a/src/a.ts`.
  yield* write(
    'node_modules/.vitest/vitest/da39a3ee5e6b4b0d3255bfef95601890afd80709/dependencies.json',
    JSON.stringify({
      projects: {
        unit: {
          modules: ['test/a.test.ts', 'packages/a/src/a.ts', 'packages/a/package.json'],
          config: { deps: [] },
          globalSetup: { deps: [] },
          files: { 'test/a.test.ts': { deps: [0, 1, 2] } },
        },
      },
    }),
  )
  // What main-check traced it reading: a fixture no import names, plus a folder listing and a probe.
  yield* write(
    'node_modules/.vitest/reads.json',
    JSON.stringify({ version: 1, files: { 'test/a.test.ts': { read: ['data/notes.txt'], listed: ['data'], probed: ['data/missing.txt'] } } }),
  )
  const remove = (file: string) => fs.remove(path.join(root, file)).pipe(Effect.orDie)
  yield* sh(root, ['init', '-q'])
  yield* sh(root, ['add', '-A', '-f'])
  yield* sh(root, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'])

  return { root, write, remove, link }
}).pipe(Effect.provide(layer))

/** The key `runVitest` would look up for one recorded unit test file. */
const testKey = (
  root: string,
  file: string,
  more: { readonly read?: ReadonlyArray<string>; readonly listed?: ReadonlyArray<string>; readonly probed?: ReadonlyArray<string> } = {},
) =>
  Effect.gen(function* () {
    const tree = yield* readTree(root)
    const record = yield* recordOf(root)
    const trace = Option.getOrUndefined(yield* traceOf(root))?.get(file)
    const key = yield* closureKeyOf({
      file,
      tree,
      modules: Option.getOrUndefined(record)?.files.get(file),
      trace: {
        read: [...(trace?.read ?? []), ...(more.read ?? [])],
        listed: [...(trace?.listed ?? []), ...(more.listed ?? [])],
        probed: [...(trace?.probed ?? []), ...(more.probed ?? [])],
      },
      project: 'project',
      links: yield* linksOf({ cwd: root, tree }),
      listing: listingOf(tree),
    })

    return Option.getOrUndefined(key)
  })

const unitKeyOf = (root: string, label: string) =>
  Effect.gen(function* () {
    const tree = yield* readTree(root)
    const units = yield* unitsOf({ root, tree })
    const unit = units.find(candidate => candidate.label === label)
    assert.isDefined(unit, `a typecheck unit named ${label}: ${units.map(candidate => candidate.label).join(', ')}`)
    if (unit === undefined) return ''
    return yield* unitKey({ unit, tree, toolchain: ['node test'] })
  })

describe('per-file test keys', () => {
  it.effect(
    'keep the key of a file nothing touched, and move it only when that file or its closure moved',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const base = yield* testKey(repo.root, 'test/a.test.ts')
          assert.isDefined(base, 'a recorded file has a closure key')
          // The regression: a plan, a doc or an unrelated package's source landed; this file's pass is still true.
          yield* repo.write('plans/work.md', 'a plan, edited\n')
          yield* repo.write('docs/notes.md', 'notes, edited\n')
          yield* repo.write('tooling/check/other.ts', 'export const other = 3\n')
          assert.strictEqual(yield* testKey(repo.root, 'test/a.test.ts'), base, 'an unrelated file never moves the key')
          // A file it imports, a fixture it reads, a folder it listed and a path it probed are all inputs of its pass.
          yield* repo.write('packages/a/src/a.ts', 'export const a = 2\n')
          const imported = yield* testKey(repo.root, 'test/a.test.ts')
          assert.notStrictEqual(imported, base, 'an imported module moves the key')
          yield* repo.write('packages/a/src/a.ts', 'export const a = 1\n')
          assert.strictEqual(yield* testKey(repo.root, 'test/a.test.ts'), base)
          yield* repo.write('data/notes.txt', 'two\n')
          assert.notStrictEqual(yield* testKey(repo.root, 'test/a.test.ts'), base, 'a fixture it reads moves the key')
          yield* repo.write('data/notes.txt', 'one\n')
          assert.strictEqual(yield* testKey(repo.root, 'test/a.test.ts'), base)
          yield* repo.write('data/added.txt', 'new\n')
          assert.notStrictEqual(yield* testKey(repo.root, 'test/a.test.ts'), base, 'a file added to a listed folder moves the key')
          yield* repo.remove('data/added.txt')
          assert.strictEqual(yield* testKey(repo.root, 'test/a.test.ts'), base)
          yield* repo.write('data/missing.txt', 'it exists now\n')
          assert.notStrictEqual(yield* testKey(repo.root, 'test/a.test.ts'), base, 'a probed path appearing moves the key')
          yield* repo.remove('data/missing.txt')
          yield* repo.write('test/a.test.ts', "import { a } from '../packages/a/src/a.ts'\nexport const d = a\n")
          assert.notStrictEqual(yield* testKey(repo.root, 'test/a.test.ts'), base, 'the file itself moves the key')
        }),
      ).pipe(Effect.provide(layer)),
    60_000,
  )

  it.effect(
    'move when a file appears anywhere under a listed checkout root, or when a probed folder appears',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const file = 'test/a.test.ts'
          const root = yield* testKey(repo.root, file, { listed: ['.'] })
          const probe = yield* testKey(repo.root, file, { probed: ['extra'] })
          yield* repo.write('extra/new.ts', 'export const added = 1\n')
          assert.notStrictEqual(yield* testKey(repo.root, file, { listed: ['.'] }), root, 'the trace names the checkout root `.`')
          assert.notStrictEqual(yield* testKey(repo.root, file, { probed: ['extra'] }), probe, 'a folder that now exists answers the probe')
        }),
      ).pipe(Effect.provide(layer)),
    60_000,
  )

  it.effect(
    'follow a tracked symlink to the files behind it, and give no key to a path that leaves the checkout through one',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const file = 'test/a.test.ts'
          const read = testKey(repo.root, file, { read: ['linked/notes.md'] })
          const listed = testKey(repo.root, file, { listed: ['linked'] })
          const probed = testKey(repo.root, file, { probed: ['linked/later.md'] })
          const before = { read: yield* read, listed: yield* listed, probed: yield* probed }
          assert.isDefined(before.read)
          yield* repo.write('behind/notes.md', 'two\n')
          assert.notStrictEqual(yield* read, before.read, 'a file read through the link was edited')
          yield* repo.write('behind/notes.md', 'one\n')
          assert.strictEqual(yield* read, before.read)
          yield* repo.write('behind/later.md', 'new\n')
          assert.notStrictEqual(yield* listed, before.listed, 'a file appeared in a folder listed through the link')
          assert.notStrictEqual(yield* probed, before.probed, 'a path probed through the link exists now')
          yield* repo.remove('behind/later.md')
          yield* repo.write('elsewhere/notes.md', 'one\n')
          yield* repo.remove('linked')
          yield* repo.link('elsewhere', 'linked')
          assert.notStrictEqual(yield* probed, before.probed, 'the link points elsewhere')
          yield* repo.remove('linked')
          yield* repo.link('..', 'linked')
          assert.isUndefined(yield* read, 'nothing here can name what is outside')
        }),
      ).pipe(Effect.provide(layer)),
    60_000,
  )

  it.effect(
    'fall back to no key at all for a checkout with no record, so nothing unrecorded is served from a stale one',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const repo = yield* repository
          yield* fs.remove(path.join(repo.root, 'node_modules/.vitest'), { recursive: true })
          assert.isTrue(Option.isNone(yield* recordOf(repo.root)), 'no record, no closure')
          assert.isTrue(Option.isNone(yield* traceOf(repo.root)), 'no trace either')
        }),
      ).pipe(Effect.provide(layer)),
    60_000,
  )
})

describe('a folder listing', () => {
  it.effect('names every file under the folder and no file beside it, whatever order the tree came in', () =>
    Effect.gen(function* () {
      const inside = ['data/z.txt', 'data/deep/er/a.txt', 'data/a.txt']
      // `data-x` and `data.txt` sort before `data/`, `data0` right after it: a run that starts or ends one name off takes one.
      const beside = ['data-x/a.txt', 'data.txt', 'data0/a.txt', 'dat/a.txt', 'other/data/a.txt']
      const of = (files: ReadonlyArray<string>) => listingOf(new Map(files.map(file => [file, 'hash'])))('data')
      const listed = yield* of(inside)
      assert.strictEqual(yield* of([...beside, ...inside].reverse()), listed, 'a file beside the folder is not listed')
      for (const file of inside) assert.notStrictEqual(yield* of([...beside, ...inside.filter(other => other !== file)]), listed, `${file} is listed`)
    }),
  )
})

describe('per-unit typecheck keys', () => {
  it.effect(
    'skip a package whose sources and dependencies did not move, and rerun the tooling that imports what changed',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const a = yield* unitKeyOf(repo.root, 'a')
          const b = yield* unitKeyOf(repo.root, 'b')
          const outside = yield* unitKeyOf(repo.root, 'outside every package')
          // A plan or a doc is not in any program: no unit moves.
          yield* repo.write('plans/work.md', 'a plan, edited\n')
          yield* repo.write('docs/notes.md', 'notes, edited\n')
          assert.strictEqual(yield* unitKeyOf(repo.root, 'a'), a, 'a plan edit moves no unit')
          assert.strictEqual(yield* unitKeyOf(repo.root, 'b'), b)
          assert.strictEqual(yield* unitKeyOf(repo.root, 'outside every package'), outside)
          // `a` changed: `a` and its dependent `b` recheck, and so does the tooling that imports `a`.
          yield* repo.write('packages/a/src/a.ts', 'export const a = 2\n')
          assert.notStrictEqual(yield* unitKeyOf(repo.root, 'a'), a)
          assert.notStrictEqual(yield* unitKeyOf(repo.root, 'b'), b, 'a package that depends on the edit rechecks')
          assert.notStrictEqual(yield* unitKeyOf(repo.root, 'outside every package'), outside, 'the tooling that imports it rechecks')
          yield* repo.write('packages/a/src/a.ts', 'export const a = 1\n')
          // `b` changed: only `b` is checked; nothing depends on it and the tooling does not import it.
          yield* repo.write('packages/b/src/b.ts', 'export const b = 3\n')
          assert.notStrictEqual(yield* unitKeyOf(repo.root, 'b'), b)
          assert.strictEqual(yield* unitKeyOf(repo.root, 'a'), a, 'a package that depends on nothing here skips')
          assert.strictEqual(yield* unitKeyOf(repo.root, 'outside every package'), outside, 'tooling that does not import it skips')
        }),
      ).pipe(Effect.provide(layer)),
    60_000,
  )
})
