import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { expect } from 'vitest'
import { editedManifest, lockfile, moduleFile, namingTestFile, scriptsManifest, testFile, useTestSelectFixture } from './test-select-fixture.ts'

/**
 * `test-select.ts` answers "which test files must run" from Vitest's own record of what each file loaded
 * (`experimental.recordDependencies`), and refuses that answer when the record cannot carry it: a toolchain file, a file
 * added or deleted, or no record at all.
 *
 * Real processes, because that is the tool's contract: `jj diff` names what changed, and the record in the fixture's own
 * `node_modules/.vitest` is what the change is matched against. The scratch repository, the one recording run and the
 * `selection` helper are in `test-select-fixture.ts`; this file is the test selection concern.
 */

/** The scratch repository this file shares: `write` one fixture file, `next` a jj change, `record` the runtime map. */
const { fixture, selection } = useTestSelectFixture()

describe('test selection', () => {
  it.live(
    'runs the whole unit project when no record exists, because nothing can answer for it',
    () =>
      Effect.gen(function* () {
        yield* fixture.write('a.ts', moduleFile('a', 7))
        expect(yield* selection()).toStrictEqual({ _tag: 'Full', reason: 'no-record', paths: [] })
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'answers from the record: an edit to one module selects only the test file that loaded it',
    () =>
      Effect.gen(function* () {
        yield* fixture.next
        yield* fixture.record
        yield* fixture.next
        yield* fixture.write('b.ts', moduleFile('b', 3))
        expect(yield* selection()).toStrictEqual({ _tag: 'Selected', files: ['b.test.ts'], recorded: 1, unrecorded: [] })
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'answers the same change twice: the selection is the change against --base, not what ran last',
    () =>
      Effect.gen(function* () {
        yield* fixture.next
        yield* fixture.record
        yield* fixture.next
        yield* fixture.write('a.ts', moduleFile('a', 11))
        expect(yield* selection(), 'the first selection').toStrictEqual({ _tag: 'Selected', files: ['a.test.ts'], recorded: 1, unrecorded: [] })
        // Running what it selected refreshes the record; the change against `--base` did not move.
        yield* fixture.run(['a.test.ts'])
        expect(yield* selection(), 'the selection after the run it handed over').toStrictEqual({
          _tag: 'Selected',
          files: ['a.test.ts'],
          recorded: 1,
          unrecorded: [],
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'runs every unit file the record does not know, including one the change never touched',
    () =>
      Effect.gen(function* () {
        yield* fixture.next
        yield* fixture.write('d.ts', moduleFile('d', 1))
        yield* fixture.write('d.test.ts', testFile('d'))
        yield* fixture.next
        yield* fixture.write('a.ts', moduleFile('a', 13))
        expect(yield* selection()).toStrictEqual({
          _tag: 'Selected',
          files: ['a.test.ts', 'd.test.ts'],
          recorded: 1,
          unrecorded: ['d.test.ts'],
        })
        // Recorded here, so the cases below are decided by their own edit and not by this file's missing record.
        yield* fixture.run(['d.test.ts'])
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'never names a test file that is gone, though the record still knows it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fixture.next
        yield* fixture.write('gone.ts', moduleFile('gone', 1))
        yield* fixture.write('gone.test.ts', testFile('gone'))
        yield* fixture.run(['gone.test.ts'])
        yield* fs.remove(path.join(fixture.root, 'gone.test.ts'))
        yield* fixture.next
        yield* fixture.write('gone.ts', moduleFile('gone', 2))
        expect(yield* selection()).toStrictEqual({ _tag: 'Selected', files: [], recorded: 0, unrecorded: [] })
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'refuses the record when the change touches a module the config that decides which files run imports',
    () =>
      Effect.gen(function* () {
        yield* fixture.next
        yield* fixture.write('fixture-include.ts', `export const include = ['*.test.ts', 'pkg/*.test.ts', 'never-*.test.ts']\n`)
        expect(yield* selection()).toStrictEqual({ _tag: 'Full', reason: 'toolchain', paths: ['fixture-include.ts'] })
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'refuses the record when the change touches a module the global setup imports',
    () =>
      Effect.gen(function* () {
        yield* fixture.next
        yield* fixture.write('setup-helper.ts', `export const label = 'edited'\n`)
        expect(yield* selection()).toStrictEqual({ _tag: 'Full', reason: 'toolchain', paths: ['setup-helper.ts'] })
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'answers a new unit test file with the file itself, not with the whole project',
    () =>
      Effect.gen(function* () {
        yield* fixture.next
        yield* fixture.write('e.test.ts', testFile('b'))
        expect(yield* selection()).toStrictEqual({
          _tag: 'Selected',
          files: ['e.test.ts'],
          recorded: 0,
          unrecorded: ['e.test.ts'],
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'answers a root manifest edit with the root package consumers, and refuses it when it moves the test runner or pnpm',
    () =>
      Effect.gen(function* () {
        yield* fixture.next
        yield* fixture.write('package.json', editedManifest)
        // `imports` resolves only for modules under the root manifest: every unit file the root package owns runs.
        expect(yield* selection()).toStrictEqual({
          _tag: 'Selected',
          files: ['a.test.ts', 'b.test.ts', 'd.test.ts', 'data.test.ts', 'e.test.ts'],
          recorded: 4,
          unrecorded: ['e.test.ts'],
          added: ['package-consumers'],
        })
        const withField = (field: string, value: string | Readonly<Record<string, string>>) =>
          editedManifest.replace('"private": true', `"private": true, "${field}": ${JSON.stringify(value)}`)
        yield* fixture.write('package.json', withField('devDependencies', { vitest: '4.0.0' }))
        expect(yield* selection(), 'a moved vitest dependency').toStrictEqual({ _tag: 'Full', reason: 'toolchain', paths: ['package.json'] })
        yield* fixture.write('package.json', withField('packageManager', 'pnpm@12.0.0'))
        expect(yield* selection(), 'a moved pnpm').toStrictEqual({ _tag: 'Full', reason: 'toolchain', paths: ['package.json'] })
        yield* fixture.write('package.json', editedManifest)
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'answers a manifest edit outside what resolves modules with the files that name the manifest, and reads a lockfile edit instead of refusing it',
    () =>
      Effect.gen(function* () {
        yield* fixture.next
        yield* fixture.write('manifest-reader.test.ts', namingTestFile('package.json', 'scripts'))
        yield* fixture.next
        yield* fixture.record
        yield* fixture.next
        yield* fixture.write('package.json', scriptsManifest)
        expect(yield* selection()).toStrictEqual({
          _tag: 'Selected',
          files: ['manifest-reader.test.ts'],
          recorded: 1,
          unrecorded: [],
          added: ['path-readers'],
        })
        yield* fixture.write('pnpm-lock.yaml', lockfile('1.0.0'))
        expect(yield* selection(), 'an added lockfile').toStrictEqual({ _tag: 'Full', reason: 'toolchain', paths: ['pnpm-lock.yaml'] })
        yield* fixture.next
        yield* fixture.write('pnpm-lock.yaml', lockfile('1.1.0'))
        const bumped = yield* selection()
        expect(bumped._tag === 'Selected' ? bumped.added : bumped, 'a version bump the root importer resolves').toContain('lockfile-consumers')
        expect(bumped._tag === 'Selected' ? bumped.files : []).toContain('manifest-reader.test.ts')
        yield* fixture.write('pnpm-lock.yaml', lockfile('1.0.0').replaceAll('left-pad', 'vitest'))
        expect(yield* selection(), 'a bump of the test runner').toStrictEqual({
          _tag: 'Full',
          reason: 'toolchain',
          paths: ['pnpm-lock.yaml (vitest or a package it depends on)'],
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'answers a plan note with the files that name it, and a picture with the capture check only, never the whole project',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fixture.next
        yield* fixture.write('shots.test.ts', namingTestFile('shots/home.png'))
        yield* fixture.write('notes.test.ts', namingTestFile('plans/notes.md'))
        yield* fixture.write('plans/notes.md', '# Notes\n')
        yield* fixture.next
        yield* fixture.record
        yield* fixture.next
        yield* fixture.write('shots/home.png', 'png')
        yield* fixture.write('plans/notes.md', '# Notes, edited\n')
        const picked = { _tag: 'Selected', recorded: 1, unrecorded: [], added: ['path-readers'] }
        expect(yield* selection()).toStrictEqual({ ...picked, files: ['notes.test.ts'] })
        yield* fixture.next
        yield* fs.remove(path.join(fixture.root, 'plans/notes.md'))
        expect(yield* selection(), 'a deleted note').toStrictEqual({ ...picked, recorded: 1, files: ['notes.test.ts'] })
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'answers an added module with the files that loaded its folder, and refuses an added data file',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fixture.next
        yield* fixture.write('lib/one.ts', moduleFile('one', 1))
        yield* fixture.write(
          'lib.test.ts',
          `import { expect, it } from 'vitest'\n\nit('loads the lib folder', async () => {\n  const module = await import('./lib/one.ts')\n  expect(module.one()).toBe(1)\n})\n`,
        )
        yield* fixture.next
        yield* fixture.record
        yield* fixture.next
        // Nothing imports `lib/two.ts` yet: the file that loaded its folder is the one a folder-finding loader would be.
        yield* fixture.write('lib/two.ts', moduleFile('two', 2))
        expect(yield* selection()).toStrictEqual({ _tag: 'Selected', files: ['lib.test.ts'], recorded: 1, unrecorded: [], added: ['folder-loaders'] })
        yield* fs.remove(path.join(fixture.root, 'lib/two.ts'))
        yield* fixture.write('lib/table.json', '{}\n')
        expect(yield* selection(), 'an added data file').toStrictEqual({ _tag: 'Full', reason: 'added', paths: ['lib/table.json'] })
        yield* fs.remove(path.join(fixture.root, 'lib/table.json'))
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'refuses the record when the change modifies a file no record names, even one a test file reads at run time',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fixture.next
        yield* fixture.record
        yield* fixture.next
        // Only the data file moves: it is tracked, it is not a unit test file, and no record lists it as a module,
        // because the test file that reads it imports nothing from it. A runtime read is not an import, so an empty
        // selection here would be a missed test.
        yield* fs.writeFileString(path.join(fixture.root, 'data.txt'), 'two\n')
        expect(yield* selection()).toStrictEqual({ _tag: 'Full', reason: 'unrecorded-input', paths: ['data.txt'] })
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'refuses the record when the change deletes a file',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fixture.next
        yield* fs.remove(path.join(fixture.root, 'a.ts'))
        expect(yield* selection()).toStrictEqual({ _tag: 'Full', reason: 'deleted', paths: ['a.ts'] })
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'refuses the record when the change renames a module: every file that imports the source breaks',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // The case above deleted `a.ts`; commit that, then give the rename a source in a commit of its own.
        yield* fixture.next
        yield* fixture.write('a.ts', moduleFile('a', 1))
        yield* fixture.next
        yield* fs.remove(path.join(fixture.root, 'a.ts'))
        yield* fixture.write('renamed.ts', moduleFile('a', 1))
        // jj prints one rename; to the tree it is the source deleted and the target added, as `git diff --no-renames`
        // says. The target is a module its folder's loaders would answer for, but the files that import the source break.
        expect(yield* selection()).toStrictEqual({ _tag: 'Full', reason: 'deleted', paths: ['a.ts'] })
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})
