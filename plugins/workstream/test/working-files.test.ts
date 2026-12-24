import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Path } from 'effect'
import { WorkstreamRepo } from '../src/repo.ts'

describe('WorkstreamRepo.workingFiles', () => {
  it.effect('reads the work files side by side, sorted by path: on a busy server each read waits for its turn', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'workstream-files-' })
      yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
      for (const name of ['work/b.md', 'c.md', 'a.md', 'work/notes.txt']) yield* fs.writeFileString(path.join(root, 'plans', name), name)

      // No read ends before all three have begun: one after another, this never ends.
      const all = yield* Deferred.make<void>()
      let begun = 0
      const together = FileSystem.FileSystem.of({
        ...fs,
        readFileString: (...args) =>
          Effect.suspend(() => {
            begun += 1
            return begun === 3 ? Deferred.succeed(all, undefined) : Effect.void
          }).pipe(Effect.andThen(Deferred.await(all)), Effect.andThen(fs.readFileString(...args))),
      })
      const files = yield* WorkstreamRepo.workingFiles({ root, roots: ['plans', 'absent'] }).pipe(Effect.provideService(FileSystem.FileSystem, together))
      assert.deepStrictEqual(files, [
        { path: 'plans/a.md', text: 'a.md' },
        { path: 'plans/c.md', text: 'c.md' },
        { path: 'plans/work/b.md', text: 'work/b.md' },
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
