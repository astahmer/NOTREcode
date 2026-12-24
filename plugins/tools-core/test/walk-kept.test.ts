import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { makeWorkspaceWalk } from '../src/walk.ts'

/** Long ago, in whole seconds: a stamp the walk may trust, where one made by the test itself is too young. */
const longAgo = 1_700_000_000

/** A workspace on the real disk whose folder reads are counted, every stamp set to `longAgo`. */
const watchedWorkspace = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'tools-core-walk-' })
    const write = (file: string, content: string) =>
      Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), content))
    /** Sets one path's stamp; `later` tells two settled moments apart. */
    const settle = (file: string, later = 0) => fs.utimes(path.join(root, file), longAgo + later, longAgo + later)
    yield* Effect.forEach(Object.entries(files), ([file, content]) => write(file, content), { discard: true })
    yield* Effect.forEach(['', ...(yield* fs.readDirectory(root, { recursive: true }))], file => settle(file), { discard: true })

    const read: Array<string> = []
    const counting = FileSystem.FileSystem.of({
      ...fs,
      readDirectoryEntries: directory => {
        read.push(path.relative(root, directory))
        return fs.readDirectoryEntries(directory)
      },
    })
    const { walk } = yield* makeWorkspaceWalk({ home: undefined }).pipe(Effect.provideService(FileSystem.FileSystem, counting))
    /** One walk: what it listed, and the folders it had to read for it. */
    const walked = Effect.fn(function* (input: { readonly base?: string; readonly maxFiles?: number } = {}) {
      read.length = 0
      const { files: listed, complete } = yield* walk({ root, base: input.base ?? '', maxFiles: input.maxFiles ?? 1_000 })

      return { files: listed, complete, read: [...read].toSorted() }
    })

    return { fs, root, path, write, settle, walked }
  })

const tree = { '.gitignore': '*.log\n', 'a.txt': 'a', 'src/b.txt': 'b', 'src/deep/c.txt': 'c', 'src/deep/c.log': 'l', 'docs/d.txt': 'd' }
const whole = ['.gitignore', 'a.txt', 'docs/d.txt', 'src/b.txt', 'src/deep/c.txt']

describe('a second walk reads only the folders that changed', () => {
  it.live('nothing changed: the same list, and no folder read', () =>
    Effect.gen(function* () {
      const { walked } = yield* watchedWorkspace(tree)
      assert.deepStrictEqual(yield* walked(), { files: whole, complete: true, read: ['', 'docs', 'src', 'src/deep'] })
      assert.deepStrictEqual(yield* walked(), { files: whole, complete: true, read: [] })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a file added, removed or renamed shows at once, and the folders below are not read for it', () =>
    Effect.gen(function* () {
      const { fs, root, path, write, settle, walked } = yield* watchedWorkspace(tree)
      yield* walked()
      yield* write('src/new.txt', 'n')
      assert.deepStrictEqual(yield* walked(), {
        files: ['.gitignore', 'a.txt', 'docs/d.txt', 'src/b.txt', 'src/deep/c.txt', 'src/new.txt'],
        complete: true,
        read: ['src'],
      })
      yield* settle('src', 10)
      yield* fs.remove(path.join(root, 'docs/d.txt'))
      yield* fs.rename(path.join(root, 'a.txt'), path.join(root, 'z.txt'))
      const after = yield* walked()
      assert.deepStrictEqual(after.files, ['.gitignore', 'src/b.txt', 'src/deep/c.txt', 'src/new.txt', 'z.txt'])
      assert.deepStrictEqual(after.read, ['', 'docs', 'src'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a folder that changed a moment ago is read again: its stamp cannot tell a second change', () =>
    Effect.gen(function* () {
      const { write, walked } = yield* watchedWorkspace(tree)
      yield* write('src/new.txt', 'n')
      yield* walked()
      assert.deepStrictEqual((yield* walked()).read, ['src'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an ignore file edited in place counts for its folder and everything below', () =>
    Effect.gen(function* () {
      const { write, settle, walked } = yield* watchedWorkspace(tree)
      yield* walked()
      yield* write('.gitignore', '*.log\nb.txt\n')
      yield* settle('.gitignore', 10)
      assert.deepStrictEqual((yield* walked()).files, ['.gitignore', 'a.txt', 'docs/d.txt', 'src/deep/c.txt'])
      assert.deepStrictEqual((yield* walked()).read, [])
      yield* write('.gitignore', '')
      assert.deepStrictEqual((yield* walked()).files, ['.gitignore', 'a.txt', 'docs/d.txt', 'src/b.txt', 'src/deep/c.log', 'src/deep/c.txt'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a rule outside the walked folder counts too: .git/info/exclude, and the folders above a search in one folder', () =>
    Effect.gen(function* () {
      const { write, walked } = yield* watchedWorkspace(tree)
      yield* walked()
      yield* walked({ base: 'src' })
      yield* write('.git/info/exclude', 'c.txt\n')
      assert.deepStrictEqual((yield* walked()).files, ['.gitignore', 'a.txt', 'docs/d.txt', 'src/b.txt'])
      assert.deepStrictEqual((yield* walked({ base: 'src' })).files, ['src/b.txt'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a walk cut at its cap is not kept as the whole list', () =>
    Effect.gen(function* () {
      const { walked } = yield* watchedWorkspace(tree)
      const cut = yield* walked({ maxFiles: 2 })
      assert.deepStrictEqual([cut.files.length, cut.complete], [2, false])
      assert.deepStrictEqual((yield* walked()).files, whole)
      const again = yield* walked({ maxFiles: 2 })
      assert.deepStrictEqual([again.files.length, again.complete], [2, false])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
