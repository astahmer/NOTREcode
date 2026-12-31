import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { annotationsAdd } from '@notrecode/annotations/contracts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesSend } from '@notrecode/threads/contracts'
import { workspacePlugin } from '@notrecode/workspace'
import { workspacesCreate } from '@notrecode/workspace/contracts'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { reviewsMarkViewed, reviewsThreadDiff } from '../src/index.ts'
import { messagesOf, scratch, session, startThread } from './harness.ts'

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

const jj = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* ChildProcess.make('jj', args, { cwd, env: jjEnvironment, extendEnv: true, stdin: 'ignore' })
      const [exitCode, stdout] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })
      if (Number(exitCode) !== 0) return yield* Effect.die(`jj ${args.join(' ')} exited ${exitCode}`)

      return stdout
    }),
  ).pipe(Effect.provide(NodeServices.layer))

/** A repository holding README.md and note.txt on `main`, with an empty working copy above it. */
const initRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-thread-diff-repo-' })
  // A thread workspace defaults to the sibling `<root>-threads`, which the scoped temporary directory does not cover.
  yield* Effect.addFinalizer(() => fs.remove(`${root}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  yield* jj(root, ['git', 'init'])
  yield* fs.writeFileString(path.join(root, 'README.md'), 'base\nsecond\n')
  yield* fs.writeFileString(path.join(root, 'note.txt'), 'to be renamed\n')
  yield* jj(root, ['describe', '-m', 'base'])
  yield* jj(root, ['bookmark', 'create', 'main', '-r', '@'])
  yield* jj(root, ['new'])

  return root
})

/** Node services for the scratch directory and the `jj` child process, scoped to one test. */
describe("a thread's whole change set and its line comments", () => {
  it.live(
    'groups every file against the base with stats, renames and binary markers',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const repo = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            reviews: { mode: 'off' },
            off: ['workspace'],
            plugins: [workspacePlugin({ environment: jjEnvironment })],
            turns: [{ text: ['nothing to do'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('edit files')
            const workspace = yield* kernel.invoke(workspacesCreate, { thread: threadId, project: repo })
            const root = workspace.path
            yield* kernel.invoke(agentRun, { threadId, wait: true })
            yield* fs.writeFileString(path.join(root, 'feature.txt'), 'first\nsecond\n')
            yield* fs.writeFileString(path.join(root, 'README.md'), 'base\nsecond\nthird\n')
            yield* fs.remove(path.join(root, 'note.txt'))
            yield* fs.writeFileString(path.join(root, 'renamed.txt'), 'to be renamed\n')
            yield* fs.writeFile(path.join(root, 'logo.bin'), new Uint8Array([0, 1, 2, 3]))

            const diff = yield* kernel.invoke(reviewsThreadDiff, { threadId })
            assert.strictEqual(diff.source, 'jj')
            assert.strictEqual(diff.note, null)
            assert.strictEqual(diff.base.length > 0, true, 'the base revision is reported')
            assert.deepStrictEqual(
              diff.files.map(file => [file.path, file.oldPath, file.status]),
              [
                ['README.md', null, 'modified'],
                ['feature.txt', null, 'added'],
                ['logo.bin', null, 'added'],
                ['renamed.txt', 'note.txt', 'renamed'],
              ],
            )
            const readme = diff.files.find(file => file.path === 'README.md')
            assert.strictEqual(readme?.additions, 1)
            assert.strictEqual(readme?.deletions, 0)
            assert.strictEqual(diff.files.find(file => file.path === 'logo.bin')?.binary, true)
            assert.deepStrictEqual(diff.stats, { files: 4, additions: 3, deletions: 0, binary: 1 })
            assert.strictEqual(diff.truncated, false)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'a comment on a changed line is an annotation draft, and the message that lists it carries it as a quote of that line',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const repo = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            reviews: { mode: 'off' },
            off: ['workspace'],
            plugins: [workspacePlugin({ environment: jjEnvironment })],
            turns: [{ text: ['nothing to do'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('edit files')
            const workspace = yield* kernel.invoke(workspacesCreate, { thread: threadId, project: repo })
            yield* kernel.invoke(agentRun, { threadId, wait: true })
            yield* fs.writeFileString(path.join(workspace.path, 'feature.txt'), 'first\nsecond\n')

            // A line comment on the change set is an annotation draft (plans/09-decisions.md): the next message sent from the
            // composer carries it, because the composer lists the drafts it shows. `review-panel.system.test.ts` does that by hand.
            const drafts = yield* kernel.invoke(annotationsAdd, {
              threadId,
              text: 'second',
              comment: 'name it better',
              path: 'feature.txt',
              startLine: 2,
            })
            assert.lengthOf(drafts.annotations, 1)
            yield* kernel.invoke(messagesSend, {
              thread: threadId,
              parts: [{ _tag: 'Text', text: 'one more thing' }],
              annotations: drafts.annotations.map(draft => draft.id),
            })
            const messages = yield* messagesOf(threadId)
            const carrying = messages.filter(message => message.parts.some(part => part._tag === 'Extension' && part.kind === 'quote'))
            assert.strictEqual(carrying.length, 1, 'the comment rides one message')
            assert.deepStrictEqual(
              carrying.flatMap(message => message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === 'quote' ? [part.data] : []))),
              [{ text: 'second', comment: 'name it better', messageId: '', path: 'feature.txt', startLine: 2, endLine: 2 }],
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'a file marked viewed stays viewed until its change moves, and the mark is reversible',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const repo = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            reviews: { mode: 'off' },
            off: ['workspace'],
            plugins: [workspacePlugin({ environment: jjEnvironment })],
            turns: [{ text: ['nothing to do'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('edit files')
            const workspace = yield* kernel.invoke(workspacesCreate, { thread: threadId, project: repo })
            yield* kernel.invoke(agentRun, { threadId, wait: true })
            yield* fs.writeFileString(path.join(workspace.path, 'feature.txt'), 'first\nsecond\n')
            yield* fs.writeFileString(path.join(workspace.path, 'README.md'), 'base\nsecond\nthird\n')

            const before = yield* kernel.invoke(reviewsThreadDiff, { threadId })
            assert.deepStrictEqual(
              before.files.map(file => [file.path, file.viewed]),
              [
                ['README.md', false],
                ['feature.txt', false],
              ],
            )
            const marks = yield* kernel.invoke(reviewsMarkViewed, {
              threadId,
              files: before.files.map(file => ({ path: file.path, hunkHash: file.hunkHash })),
              viewed: true,
            })
            assert.deepStrictEqual(
              marks.map(mark => [mark.path, mark.viewed]),
              [
                ['README.md', true],
                ['feature.txt', true],
              ],
            )
            const marked = yield* kernel.invoke(reviewsThreadDiff, { threadId })
            assert.deepStrictEqual(
              marked.files.map(file => [file.path, file.viewed]),
              [
                ['README.md', true],
                ['feature.txt', true],
              ],
            )

            // The agent edits README.md again: that file is a new review, feature.txt keeps its mark.
            yield* fs.writeFileString(path.join(workspace.path, 'README.md'), 'base\nsecond\nthird\nfourth\n')
            const moved = yield* kernel.invoke(reviewsThreadDiff, { threadId })
            assert.deepStrictEqual(
              moved.files.map(file => [file.path, file.viewed]),
              [
                ['README.md', false],
                ['feature.txt', true],
              ],
            )
            assert.notStrictEqual(moved.files[0]?.hunkHash, before.files[0]?.hunkHash)

            // A mark for a version the reviewer never saw (a stale hunkHash) does not mark the current one.
            yield* kernel.invoke(reviewsMarkViewed, {
              threadId,
              files: [{ path: 'README.md', hunkHash: before.files[0]?.hunkHash ?? '' }],
              viewed: true,
            })
            assert.strictEqual((yield* kernel.invoke(reviewsThreadDiff, { threadId })).files[0]?.viewed, false)

            yield* kernel.invoke(reviewsMarkViewed, {
              threadId,
              files: [{ path: 'feature.txt', hunkHash: moved.files[1]?.hunkHash ?? '' }],
              viewed: false,
            })
            assert.deepStrictEqual(
              (yield* kernel.invoke(reviewsThreadDiff, { threadId })).files.map(file => [file.path, file.viewed]),
              [
                ['README.md', false],
                ['feature.txt', false],
              ],
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'a thread with no workspace says so instead of reporting an empty change set',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, turns: [{ text: ['nothing to do'] }] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('read only')
            yield* kernel.invoke(agentRun, { threadId, wait: true })
            const diff = yield* kernel.invoke(reviewsThreadDiff, { threadId })
            assert.strictEqual(diff.source, 'none')
            assert.strictEqual(diff.files.length, 0)
            assert.strictEqual(typeof diff.note, 'string')
            assert.strictEqual((diff.note ?? '').length > 0, true)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
