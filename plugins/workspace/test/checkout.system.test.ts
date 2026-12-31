import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { addWorkspace } from '../src/checkout.ts'
import { workspacesCreate, workspacesList } from '../src/contracts.ts'
import { makeJj } from '../src/jj.ts'
import { executable, initRepo, jjEnvironment, services, workspaceKernel } from './harness.ts'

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

  it.live('on a Mac the files the project already holds are there before jj writes, and jj writes the others', () =>
    Effect.gen(function* () {
      const { root, jj } = yield* initRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = yield* fs.makeTempDirectoryScoped()
      const wrapper = path.join(folder, 'look-before-reset')
      const seen = path.join(folder, 'seen')
      const directory = `${root}-threads/thread-cloned`
      yield* fs.makeDirectory(path.join(root, 'deep/er'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'deep/er/run.sh'), '#!/bin/sh\n')
      yield* fs.chmod(path.join(root, 'deep/er/run.sh'), 0o755)
      yield* fs.writeFileString(path.join(root, 'edited.txt'), 'committed\n')
      yield* fs.symlink('README.md', path.join(root, 'link'))
      yield* jj.text(['commit', '-m', 'more files'], { cwd: root })
      yield* jj.text(['bookmark', 'set', 'main', '-r', '@-'], { cwd: root })
      yield* fs.writeFileString(path.join(root, 'edited.txt'), 'unsaved!!\n')
      yield* fs.writeFileString(
        wrapper,
        `#!/bin/sh
case " $* " in
  *" sparse reset "*) (cd "${directory}" && find . -path ./.jj -prune -o -path ./.git -prune -o ! -type d -print | LC_ALL=C sort > "${seen}"; uname -s >> "${seen}") ;;
esac
exec "${yield* executable('jj')}" "$@"
`,
      )
      yield* fs.chmod(wrapper, 0o755)
      const kernel = yield* workspaceKernel({ command: wrapper })
      const created = yield* kernel.invoke(workspacesCreate, { thread: 'cloned', project: root })

      const before = (yield* fs.readFileString(seen)).trim().split('\n')
      // Only APFS clones: elsewhere jj writes every file itself.
      assert.deepStrictEqual(before.slice(0, -1), before.at(-1) === 'Darwin' ? ['./README.md', './deep/er/run.sh'] : [])
      const at = { cwd: created.path }
      assert.strictEqual(yield* jj.text(['diff', '--summary', '--from', 'main', '--to', '@'], at), '', 'the new workspace holds no change')
      assert.strictEqual(yield* fs.readFileString(path.join(created.path, 'edited.txt')), 'committed\n', 'never the unsaved copy')
      assert.strictEqual(yield* fs.readLink(path.join(created.path, 'link')), 'README.md')
      assert.strictEqual((yield* fs.stat(path.join(created.path, 'deep/er/run.sh'))).mode & 0o100, 0o100)
      yield* fs.writeFileString(path.join(created.path, 'README.md'), 'edit\n')
      assert.include(yield* jj.text(['diff', '--summary'], at), 'README.md', 'jj sees an edit to a file it found')
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'README.md')), 'base\n', 'and the project keeps its own')
    }).pipe(Effect.provide(services)),
  )

  it.live('workspaces added at once to one repository are registered one after the other, from any of its folders', () =>
    Effect.gen(function* () {
      const { root, jj } = yield* initRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = yield* fs.makeTempDirectoryScoped()
      const wrapper = path.join(folder, 'note-each-add')
      const steps = path.join(folder, 'steps')
      const second = path.join(folder, 'second')
      yield* jj.text(['workspace', 'add', second, '--name', 'second', '-r', 'main'], { cwd: root })
      yield* fs.writeFileString(
        wrapper,
        `#!/bin/sh
case " $* " in
  *" workspace add "*) ;;
  *) exec "${yield* executable('jj')}" "$@" ;;
esac
echo start >> "${steps}"
"${yield* executable('jj')}" "$@"
code=$?
echo end >> "${steps}"
exit $code
`,
      )
      yield* fs.chmod(wrapper, 0o755)
      const runner = yield* makeJj({ command: wrapper, environment: jjEnvironment })
      const added = [root, second, root].map((project, index) => ({ project, name: `at-once-${String(index)}` }))
      yield* Effect.forEach(
        added,
        ({ project, name }) => addWorkspace(runner, { project, directory: path.join(folder, name), name, revision: 'main', full: true }),
        { concurrency: 'unbounded', discard: true },
      )
      assert.deepStrictEqual((yield* fs.readFileString(steps)).trim().split('\n'), ['start', 'end', 'start', 'end', 'start', 'end'])
      for (const { name } of added) assert.strictEqual(yield* fs.readFileString(path.join(folder, name, 'README.md')), 'base\n')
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

  it.live('after a creation killed while git registers the folder, the next one names the command that clears its record and removes nothing itself', () =>
    Effect.gen(function* () {
      const { root } = yield* initRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = yield* fs.makeTempDirectoryScoped()
      const wrapper = path.join(folder, 'jj-with-killed-git')
      const entry = path.join(root, '.git/worktrees/thread-killed')
      const lock = path.join(entry, 'locked')
      // Git holds this lock while it makes a worktree and removes it last: the state of a kill just before that.
      yield* fs.writeFileString(
        path.join(folder, 'git'),
        `#!/bin/sh
case " $* " in
  *" worktree add "*) ;;
  *) exec "${yield* executable('git')}" "$@" ;;
esac
"${yield* executable('git')}" "$@" || exit $?
printf initializing > "${lock}"
kill -9 $PPID
`,
      )
      yield* fs.writeFileString(wrapper, `#!/bin/sh\nPATH="${folder}:$PATH" exec "${yield* executable('jj')}" "$@"\n`)
      yield* fs.chmod(path.join(folder, 'git'), 0o755)
      yield* fs.chmod(wrapper, 0o755)
      const input = { thread: 'killed', project: root }
      yield* Effect.flip((yield* workspaceKernel({ command: wrapper })).invoke(workspacesCreate, input))
      assert.isFalse(yield* fs.exists(`${root}-threads/thread-killed`))
      assert.strictEqual(yield* fs.readFileString(lock), 'initializing')

      const kernel = yield* workspaceKernel()
      const refused = yield* Effect.flip(kernel.invoke(workspacesCreate, input))
      assert.strictEqual(refused._tag, 'JjCommandFailed')
      if (refused._tag !== 'JjCommandFailed') return
      assert.include(refused.message, `${root}-threads/thread-killed`)
      assert.include(refused.hint, 'initializing')
      assert.strictEqual(yield* fs.readFileString(lock), 'initializing', 'nothing removes the lock but the person who runs the command')

      const clear = /`(git [^`]* worktree remove [^`]*)`/u.exec(refused.hint)?.[1] ?? ''
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      assert.strictEqual(Number(yield* spawner.exitCode(ChildProcess.make('/bin/sh', ['-c', clear], { stdin: 'ignore' }))), 0, refused.hint)
      const created = yield* kernel.invoke(workspacesCreate, input)
      assert.strictEqual(yield* fs.readFileString(`${created.path}/README.md`), 'base\n')
      assert.isFalse(yield* fs.exists(lock))
    }).pipe(Effect.provide(services)),
  )

  it.live('a missing already registered worktree gets the removal command without lock advice', () =>
    Effect.gen(function* () {
      const { root } = yield* initRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = `${root}-threads/thread-registered`
      // Reproduce the registration left after Git released its lock but the checkout disappeared.
      const entry = path.join(root, '.git/worktrees/thread-registered')
      yield* fs.makeDirectory(entry, { recursive: true })
      yield* fs.writeFileString(path.join(entry, 'gitdir'), `${directory}/.git\n`)
      yield* fs.writeFileString(path.join(entry, 'commondir'), '../..\n')
      yield* fs.writeFileString(path.join(entry, 'HEAD'), 'ref: refs/heads/registered\n')

      const kernel = yield* workspaceKernel()
      const input = { thread: 'registered', project: root }
      const refused = yield* Effect.flip(kernel.invoke(workspacesCreate, input))
      assert.strictEqual(refused._tag, 'JjCommandFailed')
      if (refused._tag !== 'JjCommandFailed') return
      assert.include(refused.stderr, 'is a missing but already registered worktree')
      assert.include(refused.message, directory)
      assert.notInclude(refused.message, 'a locked record')
      assert.notInclude(refused.hint, 'initializing')
      assert.strictEqual(yield* fs.readFileString(path.join(entry, 'gitdir')), `${directory}/.git\n`)
      const clear = /`(git [^`]* worktree remove [^`]*)`/u.exec(refused.hint)?.[1] ?? ''
      assert.include(clear, directory)
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      assert.strictEqual(Number(yield* spawner.exitCode(ChildProcess.make('/bin/sh', ['-c', clear], { stdin: 'ignore' }))), 0, refused.hint)
      const created = yield* kernel.invoke(workspacesCreate, input)
      assert.strictEqual(yield* fs.readFileString(`${created.path}/README.md`), 'base\n')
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
