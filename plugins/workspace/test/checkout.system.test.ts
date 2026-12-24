import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { workspacesCreate, workspacesList } from '../src/contracts.ts'
import { makeJj } from '../src/jj.ts'
import { executable, initRepo, services, workspaceKernel } from './harness.ts'

describe('JJ checkout lifetime', () => {
  it.live('waits for workspace add even when ordinary commands would time out', () =>
    Effect.gen(function* () {
      const { root, jj } = yield* initRepo
      const runner = yield* makeJj({
        command: yield* executable('jj'),
        environment: { JJ_CONFIG: '/dev/null', JJ_USER: 'Workspace test', JJ_EMAIL: 'test@notrecode.local' },
        timeoutMs: 0,
      })
      const cwd = `${root}-threads/thread-large`
      yield* (yield* FileSystem.FileSystem).makeDirectory(`${root}-threads`)
      const ordinary = yield* Effect.flip(runner.text(['status'], { cwd: root }))
      assert.strictEqual(ordinary.exitCode, -1)
      yield* runner.text(['workspace', 'add', cwd, '--name', 'thread-large', '-r', 'main'], { cwd: root })
      assert.deepStrictEqual(yield* jj.files('@', { cwd }), ['README.md'])
    }).pipe(Effect.provide(services)),
  )

  it.live('registers an empty workspace first, so no file is written while jj holds the repository lock', () =>
    Effect.gen(function* () {
      const { root } = yield* initRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = yield* fs.makeTempDirectoryScoped()
      const wrapper = path.join(folder, 'look-after-add')
      const seen = path.join(folder, 'seen')
      const directory = `${root}-threads/thread-early`
      yield* fs.writeFileString(
        wrapper,
        `#!/bin/sh
"${yield* executable('jj')}" "$@" || exit $?
case " $* " in
  *" workspace add "*) if [ -e "${directory}/README.md" ]; then echo written; else echo empty; fi > "${seen}" ;;
esac
`,
      )
      yield* fs.chmod(wrapper, 0o755)
      const kernel = yield* workspaceKernel({ command: wrapper })
      const created = yield* kernel.invoke(workspacesCreate, { thread: 'early', project: root })
      assert.strictEqual((yield* fs.readFileString(seen)).trim(), 'empty')
      assert.strictEqual(yield* fs.readFileString(`${created.path}/README.md`), 'base\n')
    }).pipe(Effect.provide(services)),
  )

  it.live.each(['workspace add', 'sparse reset'])('a failure after %s forgets the workspace, removes its folder and allows a retry', command =>
    Effect.gen(function* () {
      const { root, jj } = yield* initRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const wrapper = path.join(yield* fs.makeTempDirectoryScoped(), 'fail-after-add')
      yield* fs.writeFileString(
        wrapper,
        `#!/bin/sh
"${yield* executable('jj')}" "$@" || exit $?
case " $* " in
  *" ${command} "*) echo "Error: checkout interrupted" >&2; exit 17 ;;
esac
`,
      )
      yield* fs.chmod(wrapper, 0o755)
      const kernel = yield* workspaceKernel({ command: wrapper })
      const input = { thread: 'partial', project: root }
      const error = yield* Effect.flip(kernel.invoke(workspacesCreate, input))
      assert.strictEqual(error._tag, 'JjCommandFailed')
      if (error._tag === 'JjCommandFailed') assert.include(error.stderr, 'checkout interrupted')
      assert.notInclude(yield* jj.text(['workspace', 'list'], { cwd: root }), 'thread-partial')
      assert.isFalse(yield* fs.exists(`${root}-threads/thread-partial`))
      assert.isEmpty(yield* kernel.invoke(workspacesList, { project: root }))
      const retry = yield* workspaceKernel()
      assert.strictEqual((yield* retry.invoke(workspacesCreate, input)).name, 'thread-partial')
    }).pipe(Effect.provide(services)),
  )

  it.live('a rejected checkout leaves a pre-existing directory and its files alone', () =>
    Effect.gen(function* () {
      const { root } = yield* initRepo
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${directory}/mine`, 'keep')
      const kernel = yield* workspaceKernel()
      yield* Effect.flip(kernel.invoke(workspacesCreate, { thread: 'occupied', project: root, directory }))
      assert.strictEqual(yield* fs.readFileString(`${directory}/mine`), 'keep')
    }).pipe(Effect.provide(services)),
  )
})
