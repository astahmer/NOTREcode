import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { workspacePlugin } from '@notrecode/workspace'
import { workspacesCreate } from '@notrecode/workspace/contracts'
import { Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { integrationsWatch, isSettled } from '@notrecode/integration-queue/contracts'
import { integrationQueuePlugin } from '@notrecode/integration-queue'
import { reviewsAccept, reviewsComment, reviewsGet, reviewsList } from '../src/index.ts'
import { scratch, session, startThread, untilState } from './harness.ts'

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

/** Runs `jj` in `cwd` and returns its stdout (the same `jj` the plugin spawns). */
const jj = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* ChildProcess.make('jj', args, { cwd, env: jjEnvironment, extendEnv: true, stdin: 'ignore' })
      const [exitCode, stdout] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })
      if (Number(exitCode) !== 0) return yield* Effect.die(`jj ${args.join(' ')} exited ${exitCode}`)

      return stdout
    }),
  ).pipe(Effect.provide(NodeServices.layer))

/** A repository with a `main` bookmark holding README.md and an empty working copy on top. */
const initRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-reviews-repo-' })
  // A thread workspace defaults to the sibling `<root>-threads`, which the scoped temporary directory does not cover.
  yield* Effect.addFinalizer(() => fs.remove(`${root}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  yield* jj(root, ['git', 'init'])
  yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
  yield* jj(root, ['describe', '-m', 'base'])
  yield* jj(root, ['bookmark', 'create', 'main', '-r', '@'])
  yield* jj(root, ['new'])

  return root
})

/** Waits for the landing queue entry of `thread` to settle. */
const waitLanded = (kernel: KernelShape, thread: string) =>
  kernel.stream(integrationsWatch, { thread }).pipe(
    Stream.filter(entry => entry.thread === thread && isSettled(entry.status)),
    Stream.runHead,
    Effect.flatMap(Option.match({ onNone: () => Effect.die('no settled integration entry'), onSome: Effect.succeed })),
  )

describe('review gates on a JJ thread workspace', () => {
  it.live(
    'the review shows the workspace diff with line anchors; accepting with integrate lands the work on main',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const repo = yield* initRepo
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            reviews: { mode: 'human' },
            plugins: [workspacePlugin({ environment: jjEnvironment }), integrationQueuePlugin({ batchSize: 1, ownAuthors: [jjEnvironment.JJ_EMAIL] })],
            turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'feature.txt', content: 'first\nsecond\n' } }] }, { text: ['added feature.txt'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('add feature.txt')
            yield* kernel.invoke(workspacesCreate, { thread: threadId, project: repo })
            const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(held.state, 'waiting')
            yield* untilState(held.runId, 'waiting')

            const [summary] = yield* kernel.invoke(reviewsList, { threadId, status: 'pending' })
            const review = yield* kernel.invoke(reviewsGet, { reviewId: summary?.id ?? '' })
            assert.strictEqual(review.changes.source, 'jj')
            const file = review.changes.files.find(entry => entry.path === 'feature.txt')
            assert.strictEqual(file?.status, 'added')
            assert.deepStrictEqual(
              file?.hunks.flatMap(hunk => hunk.lines.map(line => [line.kind, line.newLine, line.text])),
              [
                ['add', 1, 'first'],
                ['add', 2, 'second'],
              ],
            )

            const comment = yield* kernel.invoke(reviewsComment, { reviewId: review.id, file: 'feature.txt', line: 2, body: 'rename' })
            assert.strictEqual(comment.line, 2)
            const offLine = yield* Effect.flip(kernel.invoke(reviewsComment, { reviewId: review.id, file: 'feature.txt', line: 9, body: 'x' }))
            assert.strictEqual(offLine._tag, 'ReviewInvalid', 'a comment needs a line the diff shows')

            const acceptedOutcome = (yield* kernel.invoke(reviewsAccept, { reviewIds: [review.id], integrate: true })).outcomes[0]
            assert.strictEqual(acceptedOutcome?._tag, 'Accepted')
            if (acceptedOutcome?._tag !== 'Accepted') return yield* Effect.die('expected the review to be accepted')
            const accepted = acceptedOutcome.review
            assert.strictEqual(accepted.integration?.baseAdvanced, false)
            assert.include(accepted.integration?.note ?? '', 'queued for landing')
            const landed = yield* waitLanded(kernel, threadId)
            assert.strictEqual(landed.status, 'landed', landed.note ?? undefined)
            yield* untilState(held.runId, 'completed')
            assert.strictEqual((yield* jj(repo, ['file', 'show', '-r', 'main', 'feature.txt'])).trim(), 'first\nsecond')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Spawns jj a dozen times (init, workspace add, diff, rebase) plus the landing queue run; each spawn is ~50-200 ms here.
    45_000,
  )
})

describe('review gates on a multi-repo thread workspace', () => {
  /** A jj repository at `root`, for a folder-of-repositories project. */
  const initRepoAt = (root: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(root, { recursive: true })
      yield* jj(root, ['git', 'init'])
      yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
      yield* jj(root, ['describe', '-m', 'base'])
      yield* jj(root, ['bookmark', 'create', 'main', '-r', '@'])
      yield* jj(root, ['new'])
    })

  it.live(
    "the review shows every repository's diff and accepting with integrate lands them all in one action",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-reviews-multi-' })
        const project = path.join(root, 'workspace')
        yield* fs.makeDirectory(project, { recursive: true })
        yield* initRepoAt(path.join(project, 'api'))
        yield* initRepoAt(path.join(project, 'web'))

        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            reviews: { mode: 'human' },
            plugins: [workspacePlugin({ environment: jjEnvironment }), integrationQueuePlugin({ batchSize: 1, ownAuthors: [jjEnvironment.JJ_EMAIL] })],
            turns: [
              {
                toolCalls: [
                  { name: 'fs_write', params: { path: 'api/a.txt', content: 'api line\n' } },
                  { name: 'fs_write', params: { path: 'web/w.txt', content: 'web line\n' } },
                ],
              },
              { text: ['touched both repositories'] },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('touch two repositories')
            yield* kernel.invoke(workspacesCreate, { thread: threadId, project })
            const held = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(held.state, 'waiting')
            yield* untilState(held.runId, 'waiting')

            const [summary] = yield* kernel.invoke(reviewsList, { threadId, status: 'pending' })
            const review = yield* kernel.invoke(reviewsGet, { reviewId: summary?.id ?? '' })
            assert.strictEqual(review.changes.source, 'jj')
            assert.deepStrictEqual(review.changes.files.map(file => [file.path, file.status]).sort(), [
              ['api/a.txt', 'added'],
              ['web/w.txt', 'added'],
            ])
            // The review's paths are their paths under the thread workspace root, so a comment on one resolves.
            const comment = yield* kernel.invoke(reviewsComment, { reviewId: review.id, file: 'web/w.txt', line: 1, body: 'nice' })
            assert.strictEqual(comment.file, 'web/w.txt')

            const acceptedOutcome = (yield* kernel.invoke(reviewsAccept, { reviewIds: [review.id], integrate: true })).outcomes[0]
            assert.strictEqual(acceptedOutcome?._tag, 'Accepted')
            if (acceptedOutcome?._tag !== 'Accepted') return yield* Effect.die('expected the review to be accepted')
            const accepted = acceptedOutcome.review
            assert.strictEqual(accepted.integration?.baseAdvanced, false)
            assert.include(accepted.integration?.note ?? '', 'queued for landing')
            const landed = yield* waitLanded(kernel, threadId)
            assert.strictEqual(landed.status, 'landed', landed.note ?? undefined)
            yield* untilState(held.runId, 'completed')
            assert.strictEqual((yield* jj(path.join(project, 'api'), ['file', 'show', '-r', 'main', 'a.txt'])).trim(), 'api line')
            assert.strictEqual((yield* jj(path.join(project, 'web'), ['file', 'show', '-r', 'main', 'w.txt'])).trim(), 'web line')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    45_000,
  )
})
