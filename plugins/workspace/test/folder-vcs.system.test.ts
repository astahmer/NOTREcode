import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, Redacted } from 'effect'
import { workspacesCreate } from '../src/contracts.ts'
import { folderCommit, folderPullRequest, folderPush, folderStatus, FolderRefused } from '../src/folder-vcs-contracts.ts'
import { makeFolderVcs } from '../src/folder-vcs.ts'
import { makeGit } from '../src/git.ts'
import { makeJj } from '../src/jj.ts'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { decodeGitHubPulls, replayGitHub } from './github-replay.ts'
import { executable, initRepo, jjEnvironment, services, workspaceKernel } from './harness.ts'

/**
 * The safe git actions of a thread that works directly in its project folder, on real git and jj repositories with a
 * bare remote: the status a person reads, a commit of exactly the files they saw, a push that never forces, and the
 * refusals that keep a thread's own workspace and a folder in the middle of a merge out of reach.
 */

/** No user config: a signing key or a hook of the machine's own must not change what the test commits. */
const environment = {
  ...jjEnvironment,
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
}

const tools = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const git = yield* makeGit({ command: yield* executable('git'), environment })
  const jj = yield* makeJj({ command: yield* executable('jj'), environment })
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-folder-vcs-' })
  const write = (file: string, text: string) => fs.writeFileString(file, text)

  return { fs, path, git, jj, scratch, write, folderVcs: makeFolderVcs({ git, jj, fs, path, jjBackend: true }) }
})

/** A git repository on `main` with one commit, its bare `origin`, and a second clone of it for a push that moves the remote. */
const gitProject = Effect.gen(function* () {
  const t = yield* tools
  const origin = t.path.join(t.scratch, 'origin.git')
  const root = t.path.join(t.scratch, 'project')
  yield* t.git.text(['init', '--bare', '-b', 'main', origin], { cwd: t.scratch })
  yield* t.git.text(['clone', origin, root], { cwd: t.scratch })
  yield* t.git.text(['switch', '-c', 'main'], { cwd: root })
  yield* t.write(t.path.join(root, 'README.md'), 'base\n')
  yield* t.git.text(['add', '-A'], { cwd: root })
  yield* t.git.text(['commit', '-m', 'base'], { cwd: root })
  yield* t.git.text(['push', '-u', 'origin', 'main'], { cwd: root })

  return { ...t, origin, root }
})

describe('a git project folder', () => {
  it.live(
    'lists what changed, commits only the files the person saw, and pushes without force',
    () =>
      Effect.gen(function* () {
        const t = yield* gitProject
        const repository = yield* t.folderVcs.locate(t.root)
        assert.deepStrictEqual(repository, { root: t.root, vcs: 'git' })
        const clean = yield* t.folderVcs.status(repository)
        assert.deepInclude(clean, { branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, state: 'clean', busy: null, hint: null })

        yield* t.write(t.path.join(t.root, 'README.md'), 'changed\n')
        yield* t.write(t.path.join(t.root, 'new file.txt'), 'new\n')
        const changed = yield* t.folderVcs.status(repository)
        assert.strictEqual(changed.state, 'changes')
        assert.sameDeepMembers(
          [...changed.files],
          [
            { path: 'README.md', change: 'modified', from: null },
            { path: 'new file.txt', change: 'untracked', from: null },
          ],
        )

        // A file appeared after the person looked: nothing is committed.
        const stale = yield* Effect.flip(t.folderVcs.commit(repository, { message: 'stale', files: ['README.md'] }))
        assert.instanceOf(stale, FolderRefused)
        assert.match(stale.message, /not the ones you saw/u)
        assert.strictEqual((yield* t.folderVcs.status(repository)).files.length, 2)

        const made = yield* t.folderVcs.commit(repository, { message: 'two files', files: ['new file.txt', 'README.md'] })
        assert.strictEqual(made.branch, 'main')
        assert.strictEqual(made.commit, yield* t.git.text(['rev-parse', 'HEAD'], { cwd: t.root }))
        assert.deepInclude(yield* t.folderVcs.status(repository), { state: 'clean', ahead: 1 })

        const pushed = yield* t.folderVcs.push(repository)
        assert.strictEqual(pushed.upstream, 'origin/main')
        assert.strictEqual(yield* t.git.text(['rev-parse', 'main'], { cwd: t.origin }), made.commit)

        // Someone else moved origin/main: the next push is refused, never forced.
        const other = t.path.join(t.scratch, 'other')
        yield* t.git.text(['clone', t.origin, other], { cwd: t.scratch })
        yield* t.write(t.path.join(other, 'theirs.txt'), 'theirs\n')
        yield* t.git.text(['add', '-A'], { cwd: other })
        yield* t.git.text(['commit', '-m', 'theirs'], { cwd: other })
        yield* t.git.text(['push'], { cwd: other })
        yield* t.write(t.path.join(t.root, 'mine.txt'), 'mine\n')
        yield* t.folderVcs.commit(repository, { message: 'mine', files: ['mine.txt'] })
        const refused = yield* Effect.flip(t.folderVcs.push(repository))
        assert.match(refused.hint, /never forces/u)
        assert.notStrictEqual(yield* t.git.text(['rev-parse', 'main'], { cwd: t.origin }), yield* t.git.text(['rev-parse', 'HEAD'], { cwd: t.root }))
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )

  it.live(
    'sets the upstream on a first push, and refuses every write during a merge with the way out',
    () =>
      Effect.gen(function* () {
        const t = yield* gitProject
        const repository = yield* t.folderVcs.locate(t.root)
        yield* t.git.text(['switch', '-c', 'feature'], { cwd: t.root })
        yield* t.write(t.path.join(t.root, 'README.md'), 'feature\n')
        yield* t.folderVcs.commit(repository, { message: 'feature', files: ['README.md'] })
        assert.deepInclude(yield* t.folderVcs.status(repository), { branch: 'feature', upstream: null })
        const first = yield* t.folderVcs.push(repository)
        assert.strictEqual(first.upstream, 'origin/feature')
        assert.deepInclude(yield* t.folderVcs.status(repository), { upstream: 'origin/feature', ahead: 0 })

        yield* t.git.text(['switch', 'main'], { cwd: t.root })
        yield* t.write(t.path.join(t.root, 'README.md'), 'main\n')
        yield* t.git.text(['commit', '-am', 'main'], { cwd: t.root })
        const merge = yield* t.git.raw(['merge', 'feature'], { cwd: t.root })
        assert.notStrictEqual(merge.exitCode, 0, 'the merge stops on its conflict')
        const stuck = yield* t.folderVcs.status(repository)
        assert.deepInclude(stuck, { state: 'busy', busy: 'merge' })
        assert.match(stuck.hint ?? '', /git merge --abort/u)
        const refused = yield* Effect.flip(t.folderVcs.commit(repository, { message: 'x', files: stuck.files.map(file => file.path) }))
        assert.match(refused.message, /merge is in progress/u)
        assert.match((yield* Effect.flip(t.folderVcs.push(repository))).message, /merge is in progress/u)
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )
})

describe('a jj project folder', () => {
  it.live(
    'commits the files seen onto the bookmark, moves it forward, and refuses a push over a remote that moved sideways',
    () =>
      Effect.gen(function* () {
        const t = yield* tools
        const origin = t.path.join(t.scratch, 'origin.git')
        const root = t.path.join(t.scratch, 'project')
        yield* t.git.text(['init', '--bare', '-b', 'main', origin], { cwd: t.scratch })
        yield* t.fs.makeDirectory(root)
        yield* t.jj.text(['git', 'init'], { cwd: root })
        yield* t.jj.text(['git', 'remote', 'add', 'origin', origin], { cwd: root })
        yield* t.write(t.path.join(root, 'a.txt'), 'a\n')
        yield* t.jj.text(['commit', '-m', 'base'], { cwd: root })
        yield* t.jj.text(['bookmark', 'create', 'feature', '-r', '@-'], { cwd: root })
        const repository = yield* t.folderVcs.locate(root)
        assert.deepStrictEqual(repository, { root, vcs: 'jj' })
        assert.deepInclude(yield* t.folderVcs.status(repository), { branch: 'feature', upstream: null, state: 'clean' })
        yield* t.folderVcs.push(repository)
        assert.deepInclude(yield* t.folderVcs.status(repository), { upstream: 'origin/feature', ahead: 0 })

        yield* t.write(t.path.join(root, 'b.txt'), 'b\n')
        yield* t.fs.rename(t.path.join(root, 'a.txt'), t.path.join(root, 'c.txt'))
        const changed = yield* t.folderVcs.status(repository)
        assert.sameDeepMembers(
          [...changed.files],
          [
            { path: 'b.txt', change: 'added', from: null },
            { path: 'c.txt', change: 'renamed', from: 'a.txt' },
          ],
        )
        const made = yield* t.folderVcs.commit(repository, { message: 'rename and add', files: ['b.txt', 'c.txt'] })
        assert.strictEqual(made.branch, 'feature')
        const after = yield* t.folderVcs.status(repository)
        assert.deepInclude(after, { branch: 'feature', state: 'clean', ahead: 1 })
        const tip = yield* t.jj.text(['log', '--no-graph', '-r', 'feature', '-T', 'commit_id'], { cwd: root, ignoreWorkingCopy: true })
        assert.strictEqual(tip, made.commit, 'the bookmark moved onto the new commit')

        // The remote's feature moves to a commit the local one does not hold: the push is refused before jj runs it.
        const other = t.path.join(t.scratch, 'other')
        yield* t.git.text(['clone', '-b', 'feature', origin, other], { cwd: t.scratch })
        yield* t.write(t.path.join(other, 'theirs.txt'), 'theirs\n')
        yield* t.git.text(['add', '-A'], { cwd: other })
        yield* t.git.text(['commit', '-m', 'theirs'], { cwd: other })
        yield* t.git.text(['push'], { cwd: other })
        yield* t.jj.text(['git', 'fetch'], { cwd: root })
        const refused = yield* Effect.flip(t.folderVcs.push(repository))
        assert.match(refused.message, /moved to commits/u)
        assert.notStrictEqual(yield* t.git.text(['rev-parse', 'feature'], { cwd: origin }), made.commit)
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )
})

describe('the folder operations', () => {
  it.live(
    'refuse a thread that works in its own workspace, with the workspace’s own actions, and a thread with no folder',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* workspaceKernel()
        yield* kernel.invoke(workspacesCreate, { thread: 'w1', project: root })
        const commit = yield* Effect.flip(kernel.invoke(folderCommit, { thread: 'w1', message: 'x', files: ['a'], confirm: true }))
        assert.strictEqual(commit._tag, 'FolderRefused')
        assert.match(commit.message, /works in its own workspace/u)
        assert.match(commit._tag === 'FolderRefused' ? commit.hint : '', /notre workspaces pr open/u)
        const push = yield* Effect.flip(kernel.invoke(folderPush, { thread: 'w1', confirm: true }))
        assert.match(push.message, /works in its own workspace/u)
        const none = yield* Effect.flip(kernel.invoke(folderStatus, { thread: 'nobody' }))
        assert.match(none.message, /has no project folder/u)
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )
})

describe('the folder pull request', () => {
  it.live(
    'waits for the push, then opens the pull request of the folder’s branch on the recorded forge',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const recording = replayGitHub(decodeGitHubPulls(yield* fs.readFileString(path.join(import.meta.dirname, 'fixtures', 'github-pulls.json'))))
        const bare = `${root}-origin.git`
        yield* Effect.addFinalizer(() => fs.remove(bare, { recursive: true, force: true }).pipe(Effect.ignore))
        const git = yield* makeGit({ command: yield* executable('git'), environment })
        yield* git.text(['init', '--bare', '--quiet', bare], { cwd: root })
        yield* jj.text(['git', 'remote', 'add', 'origin', bare], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'work.txt'), 'folder work\n')
        yield* jj.text(['commit', '-m', 'Publish the folder change'], { cwd: root })
        yield* jj.text(['bookmark', 'create', 'topic', '-r', '@-'], { cwd: root })
        const kernel = yield* workspaceKernel({
          plugins: [threadsPlugin],
          pullRequests: { github: { secret: 'secret:GITHUB', apiBase: 'https://api.github.com' }, http: recording.client },
        })
        const thread = yield* kernel.invoke(threadsCreate, { title: 'in the folder', project: root })
        const read = yield* kernel.invoke(folderStatus, { thread: thread.id })
        // A loaded machine may take more than the second the read waits: then it is "not known yet", never a guess.
        if (read.state === 'known') assert.deepInclude(read.status ?? {}, { branch: 'topic', upstream: null })
        else assert.deepStrictEqual([read.status, read.checkedAt], [null, null])
        const early = yield* Effect.flip(kernel.invoke(folderPullRequest, { thread: thread.id, title: 'Publish the folder change', confirm: true }))
        assert.match(early.message, /never pushed/u)
        assert.deepStrictEqual(recording.requests, [])
        yield* jj.text(['git', 'push', '--remote', 'origin', '--bookmark', 'exact:topic'], { cwd: root })
        yield* jj.text(['git', 'remote', 'set-url', 'origin', 'git@github.com:example/project.git'], { cwd: root })
        const opened = yield* kernel.invoke(folderPullRequest, { thread: thread.id, title: 'Publish the folder change', confirm: true })
        assert.strictEqual(opened.number, 7)
        assert.strictEqual(opened.head, 'topic')
        assert.deepStrictEqual(recording.requests, [
          'GET https://api.github.com/repos/example/project/pulls?state=open&per_page=50&head=example%3Atopic',
          'POST https://api.github.com/repos/example/project/pulls',
        ])
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(services, Layer.succeed(Secrets, { resolve: () => Effect.succeed(Redacted.make('fixture-token-never-printed')) }))),
      ),
    30_000,
  )
})
