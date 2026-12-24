import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Option, Path, type Schema } from 'effect'
import { Digest } from 'effect/crypto'
import type { PlatformError } from 'effect/PlatformError'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { recordOf, traceOf } from '../../../plugins/project-checks/src/test-select.ts'
import { linksOf, manifestsIn } from '../closure.ts'
import { installedIn } from '../installed.ts'
import { readTree } from '../inputs.ts'
import { listedBy, listingOf } from '../listing.ts'
import { typecheckToolchain, unitKey, unitsOf } from '../packages.ts'
import { Passes } from '../passes.ts'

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
  const removeAll = (folder: string) => fs.remove(path.join(root, folder), { recursive: true }).pipe(Effect.orDie)
  yield* sh(root, ['init', '-q'])
  yield* sh(root, ['add', '-A', '-f'])
  yield* sh(root, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'])

  return { root, write, remove, removeAll, link }
}).pipe(Effect.provide(layer))

/** The key of one file's pass under the closure this checkout recorded for it, plus what a test adds to that closure. */
const testKey = (
  root: string,
  file: string,
  more: {
    readonly read?: ReadonlyArray<string>
    readonly listed?: ReadonlyArray<string>
    readonly walked?: ReadonlyArray<string>
    readonly probed?: ReadonlyArray<string>
    readonly everything?: boolean
  } = {},
) =>
  Effect.gen(function* () {
    const tree = yield* readTree(root)
    const modules = Option.getOrUndefined(yield* recordOf(root))?.files.get(file) ?? new Set<string>()
    const trace = Option.getOrUndefined(yield* traceOf(root))?.get(file)
    const folders = listedBy(trace)
    const closure = {
      read: [...modules, ...(trace?.read ?? []), ...(more.read ?? [])],
      listed: [...folders.listed, ...(more.listed ?? [])],
      walked: [...folders.walked, ...(more.walked ?? [])],
      probed: [...(trace?.probed ?? []), ...(more.probed ?? [])],
      everything: more.everything === true,
    }
    const [key] = yield* Passes.passKeysOf({
      file,
      projects: ['project'],
      closure,
      tree,
      links: yield* linksOf({ cwd: root, tree }),
      listing: listingOf(tree),
      installed: yield* installedIn(root),
      manifests: yield* manifestsIn({ cwd: root, tree }),
    })

    return key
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
  it.effect('move with the manifest nearest to a loaded file, and with no other', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repo = yield* repository
        const key = testKey(repo.root, 'test/a.test.ts')
        const before = yield* key
        assert.isDefined(before)
        yield* repo.write('packages/b/package.json', JSON.stringify({ name: 'b', exports: './src/other.ts' }))
        assert.strictEqual(yield* key, before, 'a package the test never reaches moved its exports')
        yield* repo.write('packages/a/src/package.json', JSON.stringify({ type: 'commonjs' }))
        assert.notStrictEqual(yield* key, before, 'a nearer manifest took over')
        yield* repo.remove('packages/a/src/package.json')
        assert.strictEqual(yield* key, before)
        yield* repo.write('package.json', JSON.stringify({ imports: { '#a': './packages/a/src/a.ts' } }))
        assert.notStrictEqual(yield* key, before, 'the manifest of the test file itself changed')
      }),
    ).pipe(Effect.provide(layer)),
  )

  it.effect(
    'move with every field of that manifest that decides what loads, and with no script or description',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const place = 'packages/b/package.json'
          const manifest = {
            name: 'b',
            version: '1.0.0',
            description: 'one',
            type: 'module',
            scripts: { build: 'one' },
            exports: { '.': { node: './src/b.ts', default: './src/b.ts' } },
            imports: { '#b': './src/b.ts' },
            dependencies: { a: 'workspace:*', other: '1.0.0' },
          }
          const says = (changed: Readonly<Record<string, Schema.Json>>) => repo.write(place, JSON.stringify({ ...manifest, ...changed }))
          const key = testKey(repo.root, 'test/a.test.ts', { read: ['packages/b/src/b.ts'] })
          const whole = testKey(repo.root, 'test/a.test.ts', { read: ['packages/b/src/b.ts', place] })
          yield* says({})
          const before = yield* key
          const beforeWhole = yield* whole

          const misses: ReadonlyArray<readonly [string, Readonly<Record<string, Schema.Json>>]> = [
            ['an export', { exports: { '.': './src/other.ts' } }],
            ['the order of the conditions', { exports: { '.': { default: './src/b.ts', node: './src/b.ts' } } }],
            ['an import', { imports: { '#b': './src/other.ts' } }],
            ['the version of a dependency', { dependencies: { a: 'workspace:*', other: '1.0.1' } }],
            ['a dependency that moved to another kind', { dependencies: { a: 'workspace:*' }, devDependencies: { other: '1.0.0' } }],
            ['the type', { type: 'commonjs' }],
            ['the version', { version: '1.0.1' }],
            ['a field nobody listed', { unheard: true }],
            ['a script pnpm runs while it installs', { scripts: { build: 'one', postinstall: 'one' } }],
          ]
          for (const [what, changed] of misses) {
            yield* says(changed)
            assert.notStrictEqual(yield* key, before, what)
          }
          const hits: ReadonlyArray<readonly [string, Readonly<Record<string, Schema.Json>>]> = [
            ['a script', { scripts: { build: 'two', check: 'one' } }],
            ['no script', { scripts: {} }],
            ['the description', { description: 'two' }],
          ]
          for (const [what, changed] of hits) {
            yield* says(changed)
            assert.strictEqual(yield* key, before, what)
            assert.notStrictEqual(yield* whole, beforeWhole, `${what}, for a test that read the manifest`)
          }
          yield* repo.write(place, '{ "name": "b", ')
          const broken = yield* key
          assert.notStrictEqual(broken, before, 'a manifest nobody can read')
          yield* repo.write(place, '{ "name": "c", ')
          assert.notStrictEqual(yield* key, broken, 'every byte of it counts')
        }),
      ).pipe(Effect.provide(layer)),
    // About twenty-five reads of a small git tree.
    30_000,
  )

  it.effect(
    'follow a tracked symlink to the files behind it, and no pass is found once it leaves the checkout',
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
          assert.notStrictEqual(yield* read, before.read, 'nothing here can name what is outside')
        }),
      ).pipe(Effect.provide(layer)),
    60_000,
  )

  it.effect(
    'keep the key of a file nothing touched, and move it only when that file or its closure moved',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const base = yield* testKey(repo.root, 'test/a.test.ts')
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
    'move when a file appears anywhere under a walked root, in a probed folder, or under a child process that can read everything',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const file = 'test/a.test.ts'
          const root = yield* testKey(repo.root, file, { walked: ['.'] })
          const probe = yield* testKey(repo.root, file, { probed: ['extra'] })
          const child = yield* testKey(repo.root, file, { everything: true })
          yield* repo.write('extra/new.md', 'new\n')
          assert.notStrictEqual(yield* testKey(repo.root, file, { walked: ['.'] }), root, 'the trace names the checkout root `.`')
          assert.notStrictEqual(yield* testKey(repo.root, file, { probed: ['extra'] }), probe, 'a folder that now exists answers the probe')
          assert.notStrictEqual(yield* testKey(repo.root, file, { everything: true }), child, 'no trace sees what a child reads')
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

describe('a folder a test listed by name only', () => {
  it.effect(
    'moves the key for every name that appears, goes or changes kind, and for no file further down',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repo = yield* repository
          const file = 'tooling/check/other.ts'
          yield* repo.write('shelf/one/deep/a.txt', 'a\n')
          yield* repo.write('shelf/two.txt', 'two\n')
          const names = testKey(repo.root, file, { listed: ['shelf'] })
          const walked = testKey(repo.root, file, { walked: ['shelf'] })
          const reads = testKey(repo.root, file, { listed: ['shelf'], read: ['shelf/one/deep/a.txt'] })
          const byHand = testKey(repo.root, file, { listed: ['shelf', 'shelf/one', 'shelf/one/deep'] })
          const before = { names: yield* names, walked: yield* walked, reads: yield* reads, byHand: yield* byHand }

          yield* repo.write('shelf/one/deep/b.txt', 'b\n')
          assert.strictEqual(yield* names, before.names, 'a file two folders down is not in the listing')
          assert.notStrictEqual(yield* walked, before.walked, 'a recursive listing saw it')
          assert.notStrictEqual(yield* byHand, before.byHand, 'a walk by hand listed the folder it is in')
          yield* repo.remove('shelf/one/deep/b.txt')

          yield* repo.write('shelf/one/deep/a.txt', 'changed\n')
          assert.strictEqual(yield* names, before.names)
          assert.notStrictEqual(yield* reads, before.reads, 'a file below that the test also read')
          yield* repo.write('shelf/one/deep/a.txt', 'a\n')

          const faults: ReadonlyArray<readonly [string, Effect.Effect<void, PlatformError>, Effect.Effect<void, PlatformError>]> = [
            ['a new file', repo.write('shelf/new.txt', ''), repo.remove('shelf/new.txt')],
            ['a new folder', repo.write('shelf/new/deep/a.txt', ''), repo.remove('shelf/new/deep/a.txt')],
            ['a removed file', repo.remove('shelf/two.txt'), repo.write('shelf/two.txt', 'two\n')],
            ['a removed folder', repo.remove('shelf/one/deep/a.txt'), repo.write('shelf/one/deep/a.txt', 'a\n')],
            [
              'a renamed file',
              Effect.andThen(repo.remove('shelf/two.txt'), repo.write('shelf/three.txt', 'two\n')),
              Effect.andThen(repo.remove('shelf/three.txt'), repo.write('shelf/two.txt', 'two\n')),
            ],
            [
              'a file that became a folder',
              Effect.andThen(repo.remove('shelf/two.txt'), repo.write('shelf/two.txt/a', '')),
              Effect.andThen(repo.removeAll('shelf/two.txt'), repo.write('shelf/two.txt', 'two\n')),
            ],
            [
              'a file that became a link',
              Effect.andThen(repo.remove('shelf/two.txt'), Effect.orDie(repo.link('one', 'shelf/two.txt'))),
              Effect.andThen(repo.remove('shelf/two.txt'), repo.write('shelf/two.txt', 'two\n')),
            ],
          ]
          for (const [what, plant, undo] of faults) {
            yield* plant
            assert.notStrictEqual(yield* names, before.names, what)
            yield* undo
            assert.strictEqual(yield* names, before.names, `${what}, undone`)
          }
        }),
      ).pipe(Effect.provide(layer)),
    // About forty reads of a small git tree.
    30_000,
  )

  it('is told from a walked one by the trace, and a trace that cannot tell counts as walked', () => {
    assert.deepStrictEqual(listedBy({ listed: ['a', 'b'], walked: ['b'] }), { listed: ['a'], walked: ['b'] })
    assert.deepStrictEqual(listedBy({ listed: ['a', 'b'], walked: [] }), { listed: ['a', 'b'], walked: [] })
    assert.deepStrictEqual(listedBy({ listed: ['a', 'b'] }), { listed: [], walked: ['a', 'b'] })
  })
})

describe('a walked folder', () => {
  it.effect('names every file under the folder and no file beside it, whatever order the tree came in', () =>
    Effect.gen(function* () {
      const inside = ['data/z.txt', 'data/deep/er/a.txt', 'data/a.txt']
      // `data-x` and `data.txt` sort before `data/`, `data0` right after it: a run that starts or ends one name off takes one.
      const beside = ['data-x/a.txt', 'data.txt', 'data0/a.txt', 'dat/a.txt', 'other/data/a.txt']
      const of = (files: ReadonlyArray<string>) => listingOf(new Map(files.map(file => [file, 'hash'])))('data', 'below')
      const listed = yield* of(inside)
      assert.strictEqual(yield* of([...beside, ...inside].reverse()), listed, 'a file beside the folder is not listed')
      for (const file of inside) assert.notStrictEqual(yield* of([...beside, ...inside.filter(other => other !== file)]), listed, `${file} is listed`)
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  )

  it.effect('is hashed once, however many keys name it', () =>
    Effect.gen(function* () {
      const real = yield* Digest.Digest
      let hashed = 0
      const counting = Digest.Digest.of({
        ...real,
        digest: (algorithm, bytes) => {
          hashed += 1
          return real.digest(algorithm, bytes)
        },
      })
      const listing = listingOf(new Map([['data/a.txt', 'hash']]))
      const ask = (depth: 'names' | 'below') => listing('data', depth).pipe(Effect.provideService(Digest.Digest, counting))
      const [first, second] = [yield* ask('below'), yield* ask('below')]
      assert.strictEqual(second, first)
      assert.strictEqual(hashed, 1)
      assert.notStrictEqual(yield* ask('names'), first, 'the names alone are another answer')
      assert.strictEqual(hashed, 2)
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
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

describe('a path git does not track', () => {
  it.effect('is in the key as it is on disk, and in no key while nothing is there', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repo = yield* repository
        const file = 'tooling/check/other.ts'
        // What git does not ignore is in the tree before anybody adds it, so only an ignored path is on disk alone.
        yield* repo.write('.gitignore', 'docs/reference/\n')
        const read = testKey(repo.root, file, { read: ['docs/reference/one.md'] })
        const probed = testKey(repo.root, file, { probed: ['docs/reference/one.md'] })
        const walked = testKey(repo.root, file, { walked: ['docs/reference'] })
        const all = Effect.all([read, probed, walked])
        const [noFile, noProbe, noFolder] = yield* all
        yield* repo.write('docs/reference/one.md', 'one\n')
        const [one, found, folder] = yield* all
        assert.notStrictEqual(one, noFile, 'a build left the file')
        assert.notStrictEqual(found, noProbe, 'the probe finds it now')
        assert.notStrictEqual(folder, noFolder, 'the folder is there now')
        yield* repo.write('docs/reference/one.md', 'two\n')
        assert.notStrictEqual(yield* read, one, 'the build wrote something else')
        assert.strictEqual(yield* walked, folder, 'the same names')
        yield* repo.write('docs/reference/one.md', 'one\n')
        assert.strictEqual(yield* read, one, 'the same build twice is the same input')
        yield* repo.write('docs/reference/deep/two.md', 'two\n')
        assert.notStrictEqual(yield* walked, folder, 'a name further down')
        yield* repo.removeAll('docs/reference')
        assert.deepStrictEqual(yield* all, [noFile, noProbe, noFolder], 'a clean checkout again')
      }),
    ).pipe(Effect.provide(layer)),
  )
})

describe('the tooling part of a typecheck key', () => {
  const toolingOf = (root: string) => Effect.flatMap(readTree(root), tree => typecheckToolchain({ root, tree, toolchain: ['node test'] }))

  /** A typecheck tool in the fixture: its entry imports the checker count, and the file that splits the units imports nothing. */
  const withTool = Effect.gen(function* () {
    const repo = yield* repository
    yield* repo.write('tooling/typecheck/main.ts', "import { count } from './limits.ts'\nconsole.log(count)\n")
    yield* repo.write('tooling/typecheck/limits.ts', 'export const count = 4\n')
    yield* repo.write('tooling/typecheck/README.md', 'one\n')
    yield* repo.write('tooling/typecheck/test/limits.test.ts', 'export const one = 1\n')
    yield* repo.write('tooling/cache/packages.ts', "export const args = ['--no-state']\n")
    yield* repo.write('tooling/cache/trusted-keys.json', '[]')
    yield* repo.write('tooling/gate-cache/late.ts', 'export const late = 1\n')

    return repo
  })

  it.effect('moves with a file that decides a typecheck, and with no README, test or trusted key', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repo = yield* withTool
        const before = yield* toolingOf(repo.root)
        yield* repo.write('tooling/typecheck/README.md', 'two\n')
        yield* repo.write('tooling/typecheck/test/limits.test.ts', 'export const one = 2\n')
        yield* repo.write('tooling/cache/trusted-keys.json', '["a key"]')
        yield* repo.write('tooling/gate-cache/late.ts', 'export const late = 2\n')
        assert.deepStrictEqual(yield* toolingOf(repo.root), before)

        yield* repo.write('tooling/typecheck/limits.ts', 'export const count = 5\n')
        const counted = yield* toolingOf(repo.root)
        assert.notDeepEqual(counted, before, 'the checker count changed')
        yield* repo.write('tooling/cache/packages.ts', "export const args = ['--no-state', '--strict']\n")
        const argued = yield* toolingOf(repo.root)
        assert.notDeepEqual(argued, counted, 'the unit split and the checker arguments changed')
        yield* repo.write('tsconfig.json', JSON.stringify({ include: ['packages/*/src', 'tooling'], compilerOptions: { strict: false } }))
        assert.notDeepEqual(yield* toolingOf(repo.root), argued, 'a compiler option changed')
      }),
    ).pipe(Effect.provide(layer)),
  )

  it.effect('takes a file in from the change that imports it, however it is imported', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repo = yield* withTool
        for (const line of ["import '../gate-cache/late.ts'", "export * from '../gate-cache/late.ts'", "const late = await import('../gate-cache/late.ts')"]) {
          yield* repo.write('tooling/typecheck/limits.ts', `${line}\nexport const count = 4\n`)
          yield* repo.write('tooling/gate-cache/late.ts', 'export const late = 1\n')
          const before = yield* toolingOf(repo.root)
          yield* repo.write('tooling/gate-cache/late.ts', 'export const late = 2\n')
          assert.notDeepEqual(yield* toolingOf(repo.root), before, line)
        }
      }),
    ).pipe(Effect.provide(layer)),
  )

  it.effect('holds the whole tooling folders once an import cannot be read from the text', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const repo = yield* withTool
        yield* repo.write('tooling/typecheck/limits.ts', 'const name = process.argv[2]\nexport const count = await import(name)\n')
        const before = yield* toolingOf(repo.root)
        yield* repo.write('tooling/gate-cache/late.ts', 'export const late = 2\n')
        assert.notDeepEqual(yield* toolingOf(repo.root), before)
      }),
    ).pipe(Effect.provide(layer)),
  )

  it.effect('reads this repository: the checker and what it imports, and no computed import among them', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const names = ['tooling/typecheck/main.ts', 'tooling/typecheck/README.md', 'tooling/cache/packages.ts', 'tooling/cache/trusted-keys.json']
      const lines = yield* typecheckToolchain({ root, tree: new Map(names.map(name => [name, 'here'])), toolchain: [] })
      const files = lines.map(line => line.split(' ')[0])
      for (const file of ['tooling/typecheck/main.ts', 'tooling/typecheck/limits.ts', 'tooling/cache/packages.ts', 'tooling/workspace-cycles/cycles.ts'])
        assert.include(files, file)
      for (const file of ['tooling/typecheck/README.md', 'tooling/cache/trusted-keys.json']) assert.notInclude(files, file)
    }).pipe(Effect.provide(layer)),
  )
})
