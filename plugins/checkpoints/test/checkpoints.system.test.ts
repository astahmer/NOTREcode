import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import { workspacesCreate, workspacesGet } from '@notrecode/workspace/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { checkpointsCreate, checkpointsDiff, checkpointsList, checkpointsRewind } from '../src/contracts.ts'
import { checkpointsPlugin, type CheckpointsOptions } from '../src/plugin.ts'
import { createThread, initGitRepoAt, initRepo, initRepoAt, jjEnvironment, messagesOf, runTurn, send, servicesAt, textsOf, turnPlugin } from './harness.ts'

interface Repo {
  readonly root: string
  readonly kernel: KernelShape
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
}

/**
 * A kernel on a real JJ repository, with `workspace` provisioning a workspace per thread and the checkpoints plugin
 * taking JJ checkpoints. The services live around the whole test (a layer scoped to `makeKernel` would close SQLite).
 */
const withRepo = <A, E>(options: CheckpointsOptions, use: (repo: Repo) => Effect.Effect<A, E>) =>
  Effect.flatMap(initRepo.pipe(Effect.provide(NodeServices.layer)), root =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const kernel = yield* makeKernelWithBus([
        runsPlugin(),
        threadsPlugin,
        workspacePlugin({ environment: jjEnvironment, autoWorkspace: { projectRoot: root } }),
        toolsCorePlugin(),
        turnPlugin,
        checkpointsPlugin(options),
      ])
      return yield* use({ root, kernel, fs, path })
    }).pipe(Effect.provide(servicesAt(root))),
  )

const list = (kernel: KernelShape, threadId: string) => kernel.invoke(checkpointsList, { threadId })

/**
 * A thread with its workspace, as `agent.run`'s auto-workspace around provisions it before a first turn. These tests start
 * the `agent.turn` run kind directly, so nothing runs that around: the workspace is created here instead.
 */
const threadWithWorkspace = (kernel: KernelShape, title: string, project: string) =>
  Effect.tap(createThread(kernel, title, project), thread => kernel.invoke(workspacesCreate, { thread: thread.id, project }))

describe.concurrent('per-turn checkpoints and rewind (JJ workspace)', () => {
  it.live(
    'turn 1 edits the workspace, turn 2 edits again; a file rewind restores the checkpoint content and a conversation rewind forks the thread',
    () =>
      withRepo({}, repo =>
        Effect.gen(function* () {
          const { kernel, fs, path } = repo
          const thread = yield* threadWithWorkspace(kernel, 'jj turns', repo.root)
          const workspace = yield* kernel.invoke(workspacesGet, { thread: thread.id })
          const file = path.join(workspace.path, 'work.txt')
          const read = () => fs.readFileString(file)

          yield* send(kernel, thread.id, 'write the file')
          const turnOne = yield* runTurn(kernel, { threadId: thread.id, path: 'work.txt', content: 'turn one\n' })
          assert.strictEqual(turnOne.state, 'completed')
          assert.strictEqual(yield* read(), 'turn one\n')

          yield* send(kernel, thread.id, 'edit it again')
          const turnTwo = yield* runTurn(kernel, { threadId: thread.id, path: 'work.txt', content: 'turn two\n' })
          assert.strictEqual(turnTwo.state, 'completed')
          assert.strictEqual(yield* read(), 'turn two\n')

          const listed = yield* list(kernel, thread.id)
          assert.deepStrictEqual(
            listed.map(checkpoint => [checkpoint.messageSeq, checkpoint.kind]),
            [
              [2, 'jj'],
              [1, 'jj'],
            ],
          )
          const [second, first] = listed
          assert.isDefined(second)
          assert.isDefined(first)
          if (second === undefined || first === undefined) return yield* Effect.die('missing checkpoints')
          assert.strictEqual(second.workspacePath, workspace.path)
          assert.isString(second.jjOperationId)
          assert.isString(second.jjChangeId)
          assert.isString(second.jjCommitId)
          assert.strictEqual(second.fileCount, 0)

          const diff = yield* kernel.invoke(checkpointsDiff, { checkpointId: second.id })
          assert.deepStrictEqual(diff.files, [{ path: 'work.txt', change: 'modified', additions: 1, deletions: 1 }])
          assert.include(diff.patch, '+turn two')

          const refused = yield* Effect.flip(kernel.invokeEncoded(checkpointsRewind.id, { checkpointId: second.id, files: true, confirm: false }))
          assert.strictEqual(refused._tag, 'InvalidInput')
          assert.strictEqual(yield* read(), 'turn two\n')

          // Both halves in one transition: files back to the turn-2 start, conversation forked at the same seq.
          const joint = yield* kernel.invoke(checkpointsRewind, { checkpointId: second.id, files: true, conversation: true, confirm: true })
          assert.deepInclude(joint.files, { kind: 'jj', workspacePath: workspace.path, restored: 1, removed: 0, conflicted: false })
          assert.strictEqual(yield* read(), 'turn one\n', 'the second turn started from "turn one"')
          assert.isDefined(joint.conversation)
          if (joint.conversation === null) return yield* Effect.die('missing fork')
          assert.notStrictEqual(joint.conversation.threadId, thread.id)
          assert.strictEqual(joint.conversation.messageSeq, 2)
          const forkedMessages = yield* messagesOf(kernel, joint.conversation.threadId)
          assert.deepStrictEqual(textsOf(forkedMessages), ['write the file', 'edit it again'])
          assert.isAtLeast((yield* messagesOf(kernel, thread.id)).length, 2, 'the source thread keeps its history')

          const toStart = yield* kernel.invoke(checkpointsRewind, { checkpointId: first.id, files: true, conversation: true, confirm: true })
          assert.deepInclude(toStart.files, { restored: 0, removed: 1 })
          assert.isFalse(yield* fs.exists(file), 'the file did not exist when the first turn started')
          assert.isDefined(toStart.conversation)
          if (toStart.conversation === null) return yield* Effect.die('missing fork')
          assert.strictEqual(toStart.conversation.messageSeq, 1)
          assert.deepStrictEqual(textsOf(yield* messagesOf(kernel, toStart.conversation.threadId)), ['write the file'])
        }),
      ),
    90_000,
  )

  it.live(
    'diff since a turn or a message: the checkpoint taken at or before it bounds the file list, counts and patch; a message with none refuses with a hint',
    () =>
      withRepo({}, repo =>
        Effect.gen(function* () {
          const { kernel, fs, path } = repo
          const thread = yield* threadWithWorkspace(kernel, 'diff since', repo.root)
          const workspace = yield* kernel.invoke(workspacesGet, { thread: thread.id })
          const file = path.join(workspace.path, 'work.txt')

          yield* send(kernel, thread.id, 'write the file')
          const turnOne = yield* runTurn(kernel, { threadId: thread.id, path: 'work.txt', content: 'turn one\n' })
          assert.strictEqual(turnOne.state, 'completed')
          yield* send(kernel, thread.id, 'edit it again')
          const turnTwo = yield* runTurn(kernel, { threadId: thread.id, path: 'work.txt', content: 'turn two\n' })
          assert.strictEqual(turnTwo.state, 'completed')
          assert.strictEqual(yield* fs.readFileString(file), 'turn two\n')

          const [firstRequest, secondRequest] = yield* messagesOf(kernel, thread.id)
          if (firstRequest === undefined || secondRequest === undefined) return yield* Effect.die('missing messages')

          // Since turn 2: only the second turn's edit, from the checkpoint recorded at its start.
          const sinceTurnTwo = yield* kernel.invoke(checkpointsDiff, { since: { turn: turnTwo.runId } })
          assert.deepStrictEqual(sinceTurnTwo.files, [{ path: 'work.txt', change: 'modified', additions: 1, deletions: 1 }])
          assert.include(sinceTurnTwo.patch, '-turn one')
          assert.include(sinceTurnTwo.patch, '+turn two')
          assert.isFalse(sinceTurnTwo.patchTruncated)
          const [newest, oldest] = yield* list(kernel, thread.id)
          assert.strictEqual(sinceTurnTwo.checkpointId, newest?.id)

          // Since turn 1: both turns, because the file did not exist when it started.
          const sinceTurnOne = yield* kernel.invoke(checkpointsDiff, { since: { turn: turnOne.runId } })
          assert.strictEqual(sinceTurnOne.checkpointId, oldest?.id)
          assert.deepStrictEqual(sinceTurnOne.files, [{ path: 'work.txt', change: 'added', additions: 1, deletions: 0 }])
          assert.include(sinceTurnOne.patch, '+turn two')

          // A message resolves to the checkpoint of the turn it started: same baseline as that turn.
          const sinceMessage = yield* kernel.invoke(checkpointsDiff, { threadId: thread.id, since: { message: secondRequest.id } })
          assert.strictEqual(sinceMessage.checkpointId, sinceTurnTwo.checkpointId)
          assert.deepStrictEqual(sinceMessage.files, sinceTurnTwo.files)
          const sinceFirst = yield* kernel.invoke(checkpointsDiff, { threadId: thread.id, since: { message: firstRequest.id } })
          assert.strictEqual(sinceFirst.checkpointId, sinceTurnOne.checkpointId)

          // The patch is bounded: past maxBytes it keeps whole files up to the cut and says it was cut.
          yield* fs.writeFileString(path.join(workspace.path, 'big.txt'), 'line\n'.repeat(200))
          const bounded = yield* kernel.invoke(checkpointsDiff, { since: { turn: turnOne.runId }, maxBytes: 1_000 })
          assert.isTrue(bounded.patchTruncated)
          assert.isAtMost(bounded.patch.length, 1_000)
          assert.include(
            bounded.files.map(file => file.path),
            'big.txt',
          )

          // A message no checkpoint was taken at or before refuses, naming the recovery.
          const unanswered = yield* createThread(kernel, 'no turn yet', repo.root)
          yield* send(kernel, unanswered.id, 'not answered yet')
          const [lonely] = yield* messagesOf(kernel, unanswered.id)
          if (lonely === undefined) return yield* Effect.die('missing message')
          const refused = yield* Effect.flip(kernel.invoke(checkpointsDiff, { threadId: unanswered.id, since: { message: lonely.id } }))
          assert.strictEqual(refused._tag, 'CheckpointSinceUnavailable')
          if (refused._tag === 'CheckpointSinceUnavailable') {
            assert.strictEqual(refused.since, 'message')
            assert.strictEqual(refused.reference, lonely.id)
            assert.include(refused.hint.toLowerCase(), 'checkpoint')
          }

          // An unknown turn refuses the same way, and an input naming no target is refused by the contract.
          const unknownTurn = yield* Effect.flip(kernel.invoke(checkpointsDiff, { since: { turn: 'no-such-turn' } }))
          assert.strictEqual(unknownTurn._tag, 'CheckpointSinceUnavailable')
          const noTarget = yield* Effect.flip(kernel.invoke(checkpointsDiff, {}))
          assert.strictEqual(noTarget._tag, 'CheckpointDiffInvalid')
        }),
      ),
    90_000,
  )

  it.live(
    'a broken jj command makes the capture fail as a warning: the turn still completes and records no checkpoint',
    () =>
      withRepo({ jj: { command: 'jj-that-does-not-exist' } }, repo =>
        Effect.gen(function* () {
          const thread = yield* threadWithWorkspace(repo.kernel, 'broken jj', repo.root)
          yield* send(repo.kernel, thread.id, 'write anyway')
          const run = yield* runTurn(repo.kernel, { threadId: thread.id, path: 'work.txt', content: 'still written\n' })
          assert.strictEqual(run.state, 'completed')
          assert.deepStrictEqual(yield* list(repo.kernel, thread.id), [])
        }),
      ),
    90_000,
  )
})

describe.concurrent('per-turn checkpoints and rewind (multi-repo workspace)', () => {
  /**
   * A project folder of two JJ repositories, with `workspace` provisioning one thread workspace that branches both and
   * the checkpoints plugin recording one commit id per repository.
   */
  const withFolder = <A, E>(
    options: CheckpointsOptions,
    use: (repo: {
      readonly project: string
      readonly kernel: KernelShape
      readonly fs: FileSystem.FileSystem
      readonly path: Path.Path
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectory({ prefix: 'notrecode-checkpoints-multi-' })
      const project = path.join(root, 'workspace')
      yield* fs.makeDirectory(project, { recursive: true })
      yield* initRepoAt(path.join(project, 'api'))
      yield* initRepoAt(path.join(project, 'web'))
      yield* initGitRepoAt(path.join(project, 'cli'))

      return { root, project, fs, path }
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.flatMap(({ root, project, fs, path }) =>
        Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([
            runsPlugin(),
            threadsPlugin,
            workspacePlugin({ environment: jjEnvironment, autoWorkspace: { projectRoot: project } }),
            toolsCorePlugin(),
            turnPlugin,
            checkpointsPlugin(options),
          ])
          return yield* use({ project, kernel, fs, path })
        }).pipe(Effect.provide(servicesAt(project)), Effect.ensuring(fs.remove(root, { recursive: true, force: true }).pipe(Effect.ignore))),
      ),
    )

  it.live(
    'a workspace that spans repositories records one commit per repository, diffs both, and rewinds both in one action',
    () =>
      withFolder({}, ({ project, kernel, fs, path }) =>
        Effect.gen(function* () {
          const thread = yield* threadWithWorkspace(kernel, 'multi checkpoints', project)
          yield* send(kernel, thread.id, 'write in both repositories')
          const workspace = yield* kernel.invoke(workspacesGet, { thread: thread.id })
          assert.strictEqual(workspace.vcs, 'multi')

          const checkpoint = yield* kernel.invoke(checkpointsCreate, { threadId: thread.id, label: 'before edits' })
          assert.strictEqual(checkpoint.kind, 'repos')
          assert.strictEqual(checkpoint.fileCount, 0)
          assert.deepStrictEqual(
            checkpoint.repos.map(repo => [repo.name, repo.vcs]),
            [
              ['api', 'jj'],
              ['cli', 'git'],
              ['web', 'jj'],
            ],
          )
          for (const repo of checkpoint.repos) {
            assert.isString(repo.commitId)
            assert.isString(repo.changeId)
            // Git has no operation log; the JJ members do.
            assert.strictEqual(repo.vcs === 'git', repo.operationId === null)
          }

          yield* fs.writeFileString(path.join(workspace.path, 'api', 'a.txt'), 'api work\n')
          yield* fs.writeFileString(path.join(workspace.path, 'web', 'w.txt'), 'web work\n')
          yield* fs.writeFileString(path.join(workspace.path, 'cli', 'c.txt'), 'cli work\n')
          yield* fs.writeFileString(path.join(workspace.path, 'api', 'README.md'), 'api edited\n')
          yield* fs.writeFileString(path.join(workspace.path, 'web', 'README.md'), 'web edited\n')
          yield* fs.writeFileString(path.join(workspace.path, 'cli', 'README.md'), 'cli edited\n')

          const diff = yield* kernel.invoke(checkpointsDiff, { checkpointId: checkpoint.id })
          assert.deepStrictEqual(diff.files, [
            { path: 'api/a.txt', change: 'added', additions: 1, deletions: 0 },
            { path: 'api/README.md', change: 'modified', additions: 1, deletions: 1 },
            // An untracked file of a git member: listed, but `git diff` has no section for it.
            { path: 'cli/c.txt', change: 'added', additions: null, deletions: null },
            { path: 'cli/README.md', change: 'modified', additions: 1, deletions: 1 },
            { path: 'web/README.md', change: 'modified', additions: 1, deletions: 1 },
            { path: 'web/w.txt', change: 'added', additions: 1, deletions: 0 },
          ])
          assert.include(diff.patch, 'diff --git a/a.txt b/a.txt')
          assert.include(diff.patch, '# web')

          const rewound = yield* kernel.invoke(checkpointsRewind, { checkpointId: checkpoint.id, files: true, confirm: true })
          assert.isDefined(rewound.files)
          if (rewound.files === null) return yield* Effect.die('missing file rewind')
          assert.strictEqual(rewound.files.kind, 'repos')
          assert.strictEqual(rewound.files.restored, 3)
          assert.strictEqual(rewound.files.removed, 3)
          assert.isFalse(rewound.files.conflicted)
          assert.deepStrictEqual(
            rewound.files.repos.map(repo => [repo.name, repo.restored, repo.removed]),
            [
              ['api', 1, 1],
              ['cli', 1, 1],
              ['web', 1, 1],
            ],
          )
          assert.isFalse(yield* fs.exists(path.join(workspace.path, 'cli', 'c.txt')))
          assert.strictEqual(yield* fs.readFileString(path.join(workspace.path, 'cli', 'README.md')), 'base\n')
          assert.isFalse(yield* fs.exists(path.join(workspace.path, 'api', 'a.txt')))
          assert.isFalse(yield* fs.exists(path.join(workspace.path, 'web', 'w.txt')))
          assert.strictEqual(yield* fs.readFileString(path.join(workspace.path, 'api', 'README.md')), 'base\n')
          assert.strictEqual(yield* fs.readFileString(path.join(workspace.path, 'web', 'README.md')), 'base\n')
        }),
      ),
    90_000,
  )
})
