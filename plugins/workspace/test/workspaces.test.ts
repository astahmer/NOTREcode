import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsPlugin } from '@notrecode/threads'
import { fsWrite, workspaceRoot } from '@notrecode/tools-core/contracts'
import { threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { Cause, Effect, Exit, FileSystem, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { workspacesCreate, workspacesGet, workspacesList, workspacesRemove, workspacesStatus } from '../src/contracts.ts'
import { workspacePlugin } from '../src/index.ts'
import { makeStore } from '../src/store.ts'
import { asThread, autoWorkspaceKernel, installationRoot, services, workspaceKernel } from './harness.ts'

describe('workspace records', () => {
  it.live('queries read what was recorded; a thread without a workspace is WorkspaceNotFound', () =>
    Effect.gen(function* () {
      const kernel = yield* workspaceKernel()
      const store = makeStore(yield* SqlClient.SqlClient)
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const recorded = { thread: 't1', project: '/project', name: 'thread-t1', path: directory, base: 'main', vcs: 'jj' as const, createdAt: 1, repos: [] }
      yield* store.insert(recorded)
      assert.deepStrictEqual(yield* kernel.invoke(workspacesGet, { thread: 't1' }), recorded)
      assert.deepStrictEqual(
        (yield* kernel.invoke(workspacesList, { project: '/project' })).map(workspace => workspace.thread),
        ['t1'],
      )
      assert.deepStrictEqual(yield* kernel.invoke(workspacesList, { project: '/other' }), [])
      assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesGet, { thread: 't2' })))._tag, 'WorkspaceNotFound')
      // The directory is unique: another thread cannot claim it.
      assert.strictEqual((yield* Effect.flip(store.insert({ ...recorded, thread: 't2' })))._tag, 'WorkspaceExists')
    }).pipe(Effect.provide(services)),
  )

  it.live("workspace.root serves the calling thread's workspace, even a missing one, and falls back to the installation root without one", () =>
    Effect.gen(function* () {
      const kernel = yield* workspaceKernel()
      const store = makeStore(yield* SqlClient.SqlClient)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped()
      yield* store.insert({ thread: 't1', project: '/project', name: 'thread-t1', path: directory, base: 'main', vcs: 'jj' as const, createdAt: 1, repos: [] })
      // A record whose folder is gone stays the root: falling back would let the thread's tools edit the project checkout.
      const gone = path.join(directory, 'gone')
      yield* store.insert({ thread: 't2', project: '/project', name: 'thread-t2', path: gone, base: 'main', vcs: 'jj' as const, createdAt: 2, repos: [] })
      assert.deepStrictEqual(yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(asThread('t1'))), { root: directory })
      assert.deepStrictEqual(yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(asThread('t2'))), { root: gone })
      const refused = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'x.txt', content: 'x' }).pipe(withInvocation(asThread('t2'))))
      assert.strictEqual(refused._tag, 'FsFailure')
      if (refused._tag === 'FsFailure') assert.include(refused.hint, 'workspaces.remove')
      assert.deepStrictEqual(yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(asThread('t3'))), { root: installationRoot })
      assert.deepStrictEqual(yield* kernel.invoke(workspaceRoot, {}), { root: installationRoot })
    }).pipe(Effect.provide(services)),
  )

  it.live("workspace.root answers the thread's project folder even when no installation default is registered", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const project = yield* fs.makeTempDirectoryScoped()
      // Matches tools-core on a server booted with project = null (e.g. from $HOME): workspace.root is declared,
      // but no installation-wide default impl is contributed.
      const declaredWithoutDefault = definePlugin({
        id: 'tools-core',
        version: '1.0.0',
        operations: [workspaceRoot],
        setup: Effect.succeed([]),
      })
      const kernel = yield* makeKernelWithBus([threadsPlugin, workspacePlugin(), declaredWithoutDefault])
      const withProject = yield* kernel.invoke(threadsCreate, { title: 'project-thread', project })
      assert.deepStrictEqual(yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(asThread(withProject.id))), { root: project })

      // Without a workspace, a thread project, or an installation default, workspace.root still dies with WorkspaceRootMissing.
      const withoutProject = yield* kernel.invoke(threadsCreate, { title: 'no-project-thread' })
      const exit = yield* Effect.exit(kernel.invoke(workspaceRoot, {}).pipe(withInvocation(asThread(withoutProject.id))))
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) {
        const defect = Cause.squash(exit.cause)
        assert.strictEqual(typeof defect === 'object' && defect !== null && '_tag' in defect ? defect._tag : undefined, 'WorkspaceRootMissing')
      }
    }).pipe(Effect.provide(services)),
  )

  it.live('create refuses a known thread and a missing project before it touches JJ', () =>
    Effect.gen(function* () {
      const kernel = yield* workspaceKernel()
      const store = makeStore(yield* SqlClient.SqlClient)
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      yield* store.insert({ thread: 't1', project: '/project', name: 'thread-t1', path: directory, base: 'main', vcs: 'jj' as const, createdAt: 1, repos: [] })
      const exists = yield* Effect.flip(kernel.invoke(workspacesCreate, { thread: 't1', project: '/missing' }))
      assert.strictEqual(exists._tag, 'WorkspaceExists')
      const missing = yield* Effect.flip(kernel.invoke(workspacesCreate, { thread: 't2', project: '/missing' }))
      assert.strictEqual(missing._tag, 'WorkspaceProjectNotFound')
    }).pipe(Effect.provide(services)),
  )

  it.live('removal needs an explicit confirm and refuses a workspace whose folder is gone unless forced', () =>
    Effect.gen(function* () {
      const kernel = yield* workspaceKernel()
      const store = makeStore(yield* SqlClient.SqlClient)
      const path = yield* Path.Path
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const recorded = {
        thread: 't1',
        project: '/project',
        name: 'thread-t1',
        path: path.join(directory, 'gone'),
        base: 'main',
        vcs: 'jj' as const,
        createdAt: 1,
        repos: [],
      }
      yield* store.insert(recorded)
      assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded(workspacesRemove.id, { thread: 't1', confirm: false })))._tag, 'InvalidInput')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesRemove, { thread: 't1', confirm: true })))._tag, 'WorkspaceMissingDirectory')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesRemove, { thread: 't2', confirm: true })))._tag, 'WorkspaceNotFound')
      // A refused removal changes nothing.
      assert.deepStrictEqual(yield* store.get('t1'), recorded)
    }).pipe(Effect.provide(services)),
  )

  it.live('a folder that lost its checkout reads as gone, so a status names the recovery instead of a VCS error', () =>
    Effect.gen(function* () {
      const kernel = yield* workspaceKernel()
      const store = makeStore(yield* SqlClient.SqlClient)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(directory, '.tmp'))
      yield* store.insert({ thread: 't1', project: '/project', name: 'thread-t1', path: directory, base: 'main', vcs: 'jj' as const, createdAt: 1, repos: [] })
      assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesStatus, { thread: 't1' })))._tag, 'WorkspaceMissingDirectory')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesRemove, { thread: 't1', confirm: true })))._tag, 'WorkspaceMissingDirectory')
    }).pipe(Effect.provide(services)),
  )

  it.live('the contracts reject invalid input at the boundary', () =>
    Effect.gen(function* () {
      const kernel = yield* workspaceKernel()
      assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded('workspaces.remove', { thread: 't1' })))._tag, 'InvalidInput')
      assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded('workspaces.snapshot', { thread: 't1', message: '   ' })))._tag, 'InvalidInput')
      // An omitted `project` is no longer an input error: the installation that runs the call resolves it from the
      // project the thread records, else its own `workspace.root`. This kernel registers no `threads.get` to read that
      // record, and a missing operation is reported instead of being read as "no project recorded".
      assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded('workspaces.create', { thread: 't1' })))._tag, 'ResolutionError')
    }).pipe(Effect.provide(services)),
  )
})

describe('auto workspace', () => {
  it.live('threads.create stays workspace-free unless autoWorkspace names a project', () =>
    Effect.gen(function* () {
      const kernel = yield* autoWorkspaceKernel()
      const thread = yield* kernel.invoke(threadsCreate, { title: 'explicit' })
      assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesGet, { thread: thread.id })))._tag, 'WorkspaceNotFound')
    }).pipe(Effect.provide(services)),
  )

  it.live('threads.create returns at once with autoWorkspace on and never archives', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const notARepo = yield* fs.makeTempDirectoryScoped()
      const kernel = yield* autoWorkspaceKernel(notARepo)
      const thread = yield* kernel.invoke(threadsCreate, { title: 'auto' })
      const listed = yield* kernel.invoke(threadsList, { includeArchived: true })
      assert.lengthOf(listed.threads, 1, 'the thread exists so it can be inspected')
      const entry = listed.threads[0]
      assert.strictEqual(entry?.id, thread.id)
      assert.isNull(entry?.archivedAt, 'the thread is not archived')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesGet, { thread: thread.id })))._tag, 'WorkspaceNotFound')
    }).pipe(Effect.provide(services)),
  )
})
