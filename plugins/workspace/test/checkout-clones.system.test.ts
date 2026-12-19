import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { workspacesCreate } from '../src/contracts.ts'
import { initRepo, services, workspaceKernel } from './harness.ts'

// ATTR_CMNEXT_PRIVATESIZE counts the blocks owned by just this file, unlike stat.
const privateBytes = (file: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const probe = `import ctypes, os, sys
attrs = (ctypes.c_uint32 * 6)(5, 0, 0, 0, 0, 8)
data = (ctypes.c_uint32 * 3)()
assert ctypes.CDLL(None).getattrlist(os.fsencode(sys.argv[1]), attrs, data, 12, 33) == 0 and data[0] == 12
print(data[1] + (data[2] << 32))`

    return Number(yield* spawner.string(ChildProcess.make('python3', ['-I', '-c', probe, file], { stdin: 'ignore' })))
  })

describe('JJ checkout contents', () => {
  it.live('shares tracked files on APFS and keeps edits and ignored files private', () =>
    Effect.gen(function* () {
      const { root, jj } = yield* initRepo
      const fs = yield* FileSystem.FileSystem
      const file = 'docs/a sample.pdf'
      const contents = 'tracked\n'.repeat(32768)
      yield* fs.makeDirectory(`${root}/docs`)
      yield* fs.writeFileString(`${root}/${file}`, contents)
      yield* fs.writeFileString(`${root}/.gitignore`, 'local-only\n')
      yield* fs.writeFileString(`${root}/local-only`, 'private')
      yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
      yield* jj.text(['new'], { cwd: root })
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const system = yield* spawner.string(ChildProcess.make('uname', ['-s'], { stdin: 'ignore' }))
      if (system.trim() === 'Darwin') assert.isAbove(yield* privateBytes(`${root}/${file}`), 0)
      const kernel = yield* workspaceKernel()
      const { path: cwd } = yield* kernel.invoke(workspacesCreate, { thread: 'clone', project: root })
      assert.strictEqual(yield* fs.readFileString(`${cwd}/${file}`), contents)
      if (system.trim() === 'Darwin') {
        assert.strictEqual(yield* privateBytes(`${cwd}/${file}`), 0)
      }
      assert.isFalse(yield* fs.exists(`${cwd}/local-only`))
      assert.strictEqual(yield* jj.text(['diff', '--summary'], { cwd }), '')
      yield* fs.writeFileString(`${cwd}/${file}`, 'edited')
      assert.strictEqual(yield* fs.readFileString(`${root}/${file}`), contents)
    }).pipe(Effect.provide(services)),
  )

  it.live('uses the requested tree even when the project has local edits and then respects a sparse parent', () =>
    Effect.gen(function* () {
      const { root, jj } = yield* initRepo
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(`${root}/README.md`, 'local change')
      const kernel = yield* workspaceKernel()
      const { path: cwd } = yield* kernel.invoke(workspacesCreate, { thread: 'other', project: root })
      assert.strictEqual(yield* fs.readFileString(`${cwd}/README.md`), 'base\n')
      assert.strictEqual(yield* jj.text(['diff', '--summary'], { cwd }), '')
      yield* jj.text(['sparse', 'set', '--clear'], { cwd: root })
      const sparse = yield* kernel.invoke(workspacesCreate, { thread: 'sparse', project: root })
      assert.isFalse(yield* fs.exists(`${sparse.path}/README.md`))
      assert.strictEqual(yield* jj.text(['sparse', 'list'], { cwd: sparse.path }), '')
    }).pipe(Effect.provide(services)),
  )
})
