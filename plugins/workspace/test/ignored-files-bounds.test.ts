import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { Ignored } from '../src/ignored-files.ts'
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

        const result = yield* Ignored.inFolder({ jj, fs, path }, root, { maxFiles: 100 })
        assert.strictEqual(result._tag, 'Doubt')
        assert.include(result._tag === 'Doubt' ? result.reason : '', 'more than 100 files')
        assert.isAtMost(listed, 30, `the walk listed ${listed} directories`)

        const small = yield* Ignored.inFolder({ jj, fs, path }, root, { maxFiles: 1_000 })
        assert.strictEqual(small._tag, 'Checked')
        assert.strictEqual(small._tag === 'Checked' ? small.ignored.length : 0, 600)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live('a picture an agent kept in a build folder of its .tmp notes counts, an installed package there does not', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-ignored-notes-' })
      const jj = yield* makeJj({ environment: { JJ_CONFIG: '/dev/null', JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' } })
      yield* jj.text(['git', 'init'], { cwd: root })
      const write = (file: string) =>
        fs
          .makeDirectory(path.join(root, path.dirname(file)), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(path.join(root, file), file.startsWith('.gitignore') ? '.tmp/\nbuild/\nnode_modules/\n' : 'x')))
      yield* Effect.forEach(
        ['.gitignore', '.tmp/card/build/before.png', '.tmp/coverage/after.png', '.tmp/card/node_modules/icons/logo.png', 'build/logo.png'],
        write,
        { discard: true },
      )

      const found = yield* Ignored.inFolder({ jj, fs, path }, root)
      assert.deepStrictEqual(found, { _tag: 'Checked', ignored: ['.tmp/card/build/before.png', '.tmp/coverage/after.png'] })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
