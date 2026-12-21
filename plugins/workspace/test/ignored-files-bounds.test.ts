import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ignoredFilesIn } from '../src/ignored-files.ts'
import { makeJj } from '../src/jj.ts'

// Ask rsp719ch (2026-12-21): leftovers.list walked every stale workspace folder whole, ignored scratch trees included,
// holding each path in memory before it compared them with `jj file list`.
describe('ignored files of a stale workspace', () => {
  it.live(
    'a folder over the file limit is a doubt, read only until the limit is passed',
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: 'notrecode-ignored-bounds-' })
        const jj = yield* makeJj({ environment: { JJ_CONFIG: '/dev/null', JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' } })
        yield* jj.text(['git', 'init'], { cwd: root })
        yield* realFs.writeFileString(path.join(root, '.gitignore'), 'scratch/\n')
        yield* Effect.forEach(
          Array.from({ length: 60 }, (_, index) => index),
          index =>
            Effect.gen(function* () {
              const directory = path.join(root, 'scratch', `d${index}`)
              yield* realFs.makeDirectory(directory, { recursive: true })
              yield* Effect.forEach(
                Array.from({ length: 10 }, (_, file) => file),
                file => realFs.writeFileString(path.join(directory, `f${file}.txt`), 'x'),
                {
                  discard: true,
                },
              )
            }),
          { concurrency: 16, discard: true },
        )
        let listed = 0
        const fs: FileSystem.FileSystem = {
          ...realFs,
          readDirectoryEntries: directory => {
            listed++
            return realFs.readDirectoryEntries(directory)
          },
        }

        const result = yield* ignoredFilesIn({ jj, fs, path }, root, { maxFiles: 100 })
        assert.strictEqual(result._tag, 'Doubt')
        assert.include(result._tag === 'Doubt' ? result.reason : '', 'more than 100 files')
        assert.isAtMost(listed, 30, `the walk listed ${listed} directories`)

        const small = yield* ignoredFilesIn({ jj, fs, path }, root, { maxFiles: 1_000 })
        assert.strictEqual(small._tag, 'Checked')
        assert.strictEqual(small._tag === 'Checked' ? small.ignored.length : 0, 600)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
