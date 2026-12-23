import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { makeMemoryRemote } from '@notrecode/outside-sync/testing'
import { defineWorkBackend, workstreamPlugin } from '@notrecode/workstream'
import { WorkstreamFailure, workstreamIntake, workstreamProposals, workstreamSync } from '@notrecode/workstream/contracts'
import { Effect } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Stream } from 'effect'
import { vi } from 'vitest'
import { scratchRepository } from './work-fixture.ts'

/**
 * B6 of plans/work/workstream-backends.md: a tracker edit to a repository-owned field reaches the work file as a
 * proposal, never as an overwrite, and one window's proposals land in ONE `notre-sync` revision. A repeat of the same
 * tracker version writes the same lines, and a field the tracker owns (an assignee) proposes nothing.
 */

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const memoryBackend = (remote: Effect.Success<ReturnType<typeof makeMemoryRemote>>) =>
  definePlugin({
    id: 'memory-backend',
    version: '1.0.0',
    setup: Effect.succeed([
      ...defineWorkBackend({
        backend: { id: 'memory', kind: 'github' },
        pull: input => remote.pull(input),
        write: input => remote.write(input.request).pipe(Effect.mapError(error => new WorkstreamFailure({ message: error.message, hint: error.hint }))),
      }),
    ]),
  })

const jjRead = (root: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make('jj', ['--no-pager', ...args], { cwd: root, stdin: 'ignore', extendEnv: true }))
      const [stdout] = yield* Effect.all([Stream.decodeText(handle.stdout).pipe(Stream.mkString), Stream.decodeText(handle.stderr).pipe(Stream.mkString)], {
        concurrency: 2,
      })
      assert.strictEqual(Number(yield* handle.exitCode), 0, `jj ${args.join(' ')}`)

      return stdout
    }),
  )

/**
 * Every case drives real `jj`: the fixture builds a scratch repository (a git init, a commit, two bookmark moves) and the
 * case reads it back with `jj file show` and `jj log`, each a process of its own. That is 2-5 s on an idle host, so the
 * file names its own budget: a subprocess has no clock a test could fake. Each case has its own repository, database and
 * remote, so the cases wait on their processes side by side.
 */
vi.setConfig({ testTimeout: 30_000 })

describe.concurrent('workstream intake', () => {
  it.effect('writes one binding’s proposals into the work file as one notre-sync revision', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      const remote = yield* makeMemoryRemote()
      yield* Effect.gen(function* () {
        const kernel: KernelShape = yield* makeKernel([exposureBase, runsPlugin(), workstreamPlugin(), memoryBackend(remote)])
        const sync = (dryRun?: boolean) =>
          dryRun === undefined
            ? kernel.invoke(workstreamSync, { root: scratch.root, from: 'base', to: 'main' })
            : kernel.invoke(workstreamSync, { root: scratch.root, from: 'base', to: 'main', dryRun })
        yield* sync(false)
        const created = yield* remote.pull({ cursor: null })
        const files = created.items.find(entity => entity.fields.title === 'Files and search')
        assert.isDefined(files, 'the plan was created')
        yield* remote.edit(files.remoteId, { title: 'Files and search (edited in the tracker)' })
        yield* sync(false)
        const waiting = yield* kernel.invoke(workstreamProposals, { root: scratch.root })
        assert.strictEqual(waiting.length, 1, 'the tracker edit waits on a person')
        assert.strictEqual(waiting[0]?.field, 'title')
        const wrote = yield* kernel.invoke(workstreamIntake, { root: scratch.root })
        assert.deepStrictEqual(wrote.files, ['plans/work/files.md'], 'the proposal went into the plan its node names')
        assert.strictEqual(wrote.amended, false, 'the first window opens a revision')
        const text = yield* jjRead(scratch.root, ['file', 'show', 'root-file:plans/work/files.md'])
        assert.include(text, 'proposals:', 'the block is in the front matter')
        assert.include(text, 'Files and search (edited in the tracker)', 'the proposed value is legible')
        assert.include(text, '# Files and search\n', 'the field itself is not overwritten')
        const log = yield* jjRead(scratch.root, ['log', '--no-graph', '-r', 'author("sync@notrecode.local")', '-T', 'commit_id'])
        assert.lengthOf(log.trim().split('\n').filter(Boolean), 1, 'one notre-sync revision')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('amends the open window instead of adding a second revision', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      const remote = yield* makeMemoryRemote()
      yield* Effect.gen(function* () {
        const kernel: KernelShape = yield* makeKernel([exposureBase, runsPlugin(), workstreamPlugin(), memoryBackend(remote)])
        const sync = (dryRun?: boolean) =>
          dryRun === undefined
            ? kernel.invoke(workstreamSync, { root: scratch.root, from: 'base', to: 'main' })
            : kernel.invoke(workstreamSync, { root: scratch.root, from: 'base', to: 'main', dryRun })
        yield* sync(false)
        const created = yield* remote.pull({ cursor: null })
        const files = created.items.find(entity => entity.fields.title === 'Files and search')
        assert.isDefined(files, 'the plan was created')
        yield* remote.edit(files.remoteId, { title: 'First tracker title' })
        yield* sync(false)
        const revisions = jjRead(scratch.root, ['log', '--no-graph', '-r', '::@-', '-T', 'commit_id ++ "\\n"'])
        yield* kernel.invoke(workstreamIntake, { root: scratch.root })
        const afterFirst = yield* revisions
        yield* remote.edit(files.remoteId, { title: 'Second tracker title' })
        yield* sync(false)
        const second = yield* kernel.invoke(workstreamIntake, { root: scratch.root })
        assert.strictEqual(second.amended, true, 'the open window is amended, not duplicated')
        assert.deepStrictEqual(second.files, ['plans/work/files.md'])
        // Every author counts: a second revision would be written as the person, not as the sync.
        assert.lengthOf((yield* revisions).split('\n'), afterFirst.split('\n').length, 'no revision was added')
        const log = yield* jjRead(scratch.root, ['log', '--no-graph', '-r', 'author("sync@notrecode.local")', '-T', 'commit_id'])
        assert.lengthOf(log.trim().split('\n').filter(Boolean), 1, 'still one notre-sync revision')
        const text = yield* jjRead(scratch.root, ['file', 'show', 'root-file:plans/work/files.md'])
        assert.include(text, 'Second tracker title', 'the newer value is the one proposed')
        assert.notInclude(text, 'First tracker title', 'the superseded value is gone')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('proposes nothing for a field the tracker owns', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      const remote = yield* makeMemoryRemote()
      yield* Effect.gen(function* () {
        const kernel: KernelShape = yield* makeKernel([exposureBase, runsPlugin(), workstreamPlugin(), memoryBackend(remote)])
        const sync = (dryRun?: boolean) =>
          dryRun === undefined
            ? kernel.invoke(workstreamSync, { root: scratch.root, from: 'base', to: 'main' })
            : kernel.invoke(workstreamSync, { root: scratch.root, from: 'base', to: 'main', dryRun })
        yield* sync(false)
        const created = yield* remote.pull({ cursor: null })
        const files = created.items.find(entity => entity.fields.title === 'Files and search')
        assert.isDefined(files, 'the plan was created')
        yield* remote.edit(files.remoteId, { assignee: 'alice' })
        yield* sync(false)
        const waiting = yield* kernel.invoke(workstreamProposals, { root: scratch.root })
        assert.deepStrictEqual(waiting, [], 'an assignee belongs to the tracker: no proposal, no overwrite')
        const wrote = yield* kernel.invoke(workstreamIntake, { root: scratch.root })
        assert.deepStrictEqual(wrote.files, [], 'and the intake writes no revision')
        assert.strictEqual(wrote.revision, null)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
