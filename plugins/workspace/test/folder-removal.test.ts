import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { workspacesRemove } from '../src/contracts.ts'
import { FolderRemoval } from '../src/folder-removal.ts'
import { makeStore } from '../src/store.ts'
import { services, workspaceKernel } from './harness.ts'

/** A folder with files, a folder inside and a link to a folder outside, and a file system that notes what it deletes itself. */
const folderWithLink = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const base = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-folder-removal-' })
  const folder = path.join(base, '-a workspace')
  const outside = path.join(base, 'outside')
  yield* fs.makeDirectory(path.join(folder, 'src', 'deep'), { recursive: true })
  yield* fs.writeFileString(path.join(folder, 'src', 'deep', 'a.txt'), 'a')
  yield* fs.makeDirectory(outside)
  yield* fs.writeFileString(path.join(outside, 'kept.txt'), 'kept')
  yield* fs.symlink(outside, path.join(folder, 'link'))
  const deletedHere: Array<string> = []
  const noting: FileSystem.FileSystem = {
    ...fs,
    remove: (target, options) =>
      Effect.andThen(
        Effect.sync(() => void deletedHere.push(target)),
        fs.remove(target, options),
      ),
  }

  return { fs, path, spawner, base, folder, outside, noting, deletedHere }
})

describe('deleting a workspace folder', () => {
  // 2026-12-24: 117 removals in 12 hours, 16.8 s at the median, and every file read of the server waited behind each.
  it.live('the folder goes without the server deleting its entries, and what a link points at stays', () =>
    Effect.gen(function* () {
      const { fs, path, spawner, folder, outside, noting, deletedHere } = yield* folderWithLink
      yield* FolderRemoval.remove({ fs: noting, spawner }, folder)
      assert.isFalse(yield* fs.exists(folder))
      assert.isTrue(yield* fs.exists(path.join(outside, 'kept.txt')))
      assert.deepStrictEqual(deletedHere, [])
      yield* FolderRemoval.remove({ fs: noting, spawner }, folder)
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('without an rm the file system service deletes it, and a folder that cannot go is an error', () =>
    Effect.gen(function* () {
      const { fs, path, spawner, base, folder, noting, deletedHere } = yield* folderWithLink
      const noRm = ChildProcessSpawner.make(() => fs.readFileString(path.join(base, 'no such program')).pipe(Effect.andThen(Effect.never)))
      yield* FolderRemoval.remove({ fs: noting, spawner: noRm }, folder)
      assert.isFalse(yield* fs.exists(folder))
      assert.deepStrictEqual(deletedHere, [folder])

      yield* fs.makeDirectory(folder)
      yield* fs.chmod(base, 0o500)
      const failed = yield* Effect.exit(FolderRemoval.remove({ fs, spawner }, folder)).pipe(Effect.ensuring(Effect.orDie(fs.chmod(base, 0o700))))
      assert.strictEqual(failed._tag, 'Failure')
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('a caller that goes away leaves no half folder', () =>
    Effect.gen(function* () {
      const { fs, spawner, folder } = yield* folderWithLink
      const removal = yield* Effect.forkChild(FolderRemoval.remove({ fs, spawner }, folder), { startImmediately: true })
      yield* Fiber.interrupt(removal)
      assert.isFalse(yield* fs.exists(folder))
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live('workspaces.remove deletes the folder that way', () =>
    Effect.gen(function* () {
      const { fs, path, base, folder, noting, deletedHere } = yield* folderWithLink
      yield* Effect.gen(function* () {
        const kernel = yield* workspaceKernel()
        const store = makeStore(yield* SqlClient.SqlClient)
        const project = path.join(base, 'gone project')
        // Its one repository lies inside a superproject, so no version control is asked and only the folder is left to delete.
        const repo = { name: 'inner', project, path: folder, vcs: 'git', base: 'main', role: 'submodule' } as const
        yield* store.insert({ thread: 't1', project, name: 'thread-t1', path: folder, base: 'main', vcs: 'multi', createdAt: 1, repos: [repo] })
        yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, force: true })
      }).pipe(Effect.provideService(FileSystem.FileSystem, noting))
      assert.isFalse(yield* fs.exists(folder))
      assert.notInclude(deletedHere, folder)
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})
