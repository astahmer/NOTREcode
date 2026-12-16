import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Cause, Effect, Exit } from 'effect'
import { fsRead, fsWrite, shellRun, workspaceRoot } from '../src/contracts.ts'
import { agentIn, workspace } from './harness.ts'

/**
 * A thread's workspace root (the JJ workspace a workspace plugin contributes, or the folder a thread started in) is what
 * every file and shell tool resolves against: never the server process's cwd and never the installation root when the
 * thread has its own folder.
 */
describe('workspace root of a thread', () => {
  it.live(
    'fs.read, fs.write and shell.run resolve in the thread workspace root, not the installation root or the server cwd',
    () =>
      Effect.gen(function* () {
        const install = yield* workspace({ files: { 'only-server.txt': 'server\n' } })
        const threadRoot = yield* install.fs.makeTempDirectoryScoped({ prefix: 'tools-core-thread-ws-' })
        const realThreadRoot = yield* install.fs.realPath(threadRoot)
        yield* install.fs.writeFileString(install.path.join(threadRoot, 'only-thread.txt'), 'thread\n')
        const perThread = definePlugin({
          id: 'per-thread-root',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(workspaceRoot).impl({
              name: 'per-thread',
              strength: 'normal',
              run: () => Effect.succeed({ root: threadRoot }),
            }),
          ]),
        })
        const { kernel, root } = yield* workspace({ root: install.root, plugins: [perThread], files: { 'only-server.txt': 'server\n' } })
        const as = withInvocation(agentIn('thread-ws'))

        assert.strictEqual((yield* kernel.invoke(workspaceRoot, {}).pipe(as)).root, threadRoot)
        assert.strictEqual((yield* kernel.invoke(fsRead, { path: 'only-thread.txt' }).pipe(as)).content, '1: thread')
        assert.strictEqual((yield* Effect.flip(kernel.invoke(fsRead, { path: 'only-server.txt' }).pipe(as)))._tag, 'FileNotFound')
        assert.strictEqual((yield* Effect.flip(kernel.invoke(fsRead, { path: '../only-server.txt' }).pipe(as)))._tag, 'PathOutsideWorkspace')

        yield* kernel.invoke(fsWrite, { path: 'made-by-thread.txt', content: 'written\n' }).pipe(as)
        assert.isTrue(yield* install.fs.exists(install.path.join(threadRoot, 'made-by-thread.txt')))
        assert.isFalse(yield* install.fs.exists(install.path.join(root, 'made-by-thread.txt')))

        const shell = yield* kernel.invoke(shellRun, { command: 'pwd -P; /bin/cat only-thread.txt' }).pipe(as)
        assert.isTrue(shell._tag === 'Completed')
        if (shell._tag !== 'Completed') return
        assert.strictEqual(shell.status, 'exited')
        assert.strictEqual(shell.exitCode, 0)
        assert.strictEqual(shell.stdout, `${realThreadRoot}\nthread\n`)
      }),
    20_000,
  )
  it.live(
    'a thread with no project fails its own calls with WorkspaceRootMissing instead of using the boot root, and a thread project resolves',
    () =>
      Effect.gen(function* () {
        const boot = yield* workspace({ files: { 'boot.txt': 'boot\n' } })
        const asNone = withInvocation(agentIn('thread-no-project'))
        const refusedRoot = yield* Effect.exit(boot.kernel.invoke(workspaceRoot, {}).pipe(asNone))
        assert.isTrue(Exit.isFailure(refusedRoot))
        if (Exit.isFailure(refusedRoot)) {
          const defect = Cause.squash(refusedRoot.cause)
          assert.strictEqual(typeof defect === 'object' && defect !== null && '_tag' in defect ? defect._tag : undefined, 'WorkspaceRootMissing')
        }
        const refusedRead = yield* Effect.exit(boot.kernel.invoke(fsRead, { path: 'boot.txt' }).pipe(asNone))
        assert.isTrue(Exit.isFailure(refusedRead), 'a thread with no folder never falls back to the boot root')

        const project = yield* boot.fs.makeTempDirectoryScoped({ prefix: 'tools-core-thread-project-' })
        const realProject = yield* boot.fs.realPath(project)
        yield* boot.fs.writeFileString(boot.path.join(project, 'project.txt'), 'project\n')
        const asProject = withInvocation(agentIn('thread-with-project', project))
        assert.strictEqual((yield* boot.kernel.invoke(workspaceRoot, {}).pipe(asProject)).root, project)
        assert.deepInclude(yield* boot.kernel.invoke(fsRead, { path: 'project.txt' }).pipe(asProject), {
          path: 'project.txt',
          content: '1: project',
        })
        yield* boot.kernel.invoke(fsWrite, { path: 'written.txt', content: 'ok\n' }).pipe(asProject)
        assert.isTrue(yield* boot.fs.exists(boot.path.join(project, 'written.txt')))
        const shell = yield* boot.kernel.invoke(shellRun, { command: 'pwd -P' }).pipe(asProject)
        assert.isTrue(shell._tag === 'Completed')
        if (shell._tag !== 'Completed') return
        assert.strictEqual(shell.stdout, `${realProject}\n`)
        assert.deepStrictEqual(yield* boot.kernel.invoke(workspaceRoot, {}), { root: boot.root }, 'a standalone call keeps the runtime root')
      }),
    20_000,
  )
  it.live(
    'two threads on different projects run concurrently with their own cwd, environment and writes',
    () =>
      Effect.gen(function* () {
        const boot = yield* workspace({ tools: { turnContext: { project: '/boot' } } })
        const projectA = yield* boot.fs.makeTempDirectoryScoped({ prefix: 'tools-core-project-a-' })
        const projectB = yield* boot.fs.makeTempDirectoryScoped({ prefix: 'tools-core-project-b-' })
        const runIn = (thread: string, project: string, file: string) =>
          boot.kernel
            .invoke(shellRun, { command: `printf %s "$NOTRE_PROJECT|$PWD"; printf ${file} > ${file}.txt` })
            .pipe(withInvocation(agentIn(thread, project)))
        const [a, b] = yield* Effect.all([runIn('thread-a', projectA, 'a'), runIn('thread-b', projectB, 'b')], { concurrency: 2 })
        assert.isTrue(a._tag === 'Completed')
        assert.isTrue(b._tag === 'Completed')
        if (a._tag !== 'Completed' || b._tag !== 'Completed') return
        assert.include(a.stdout, `${projectA}|`)
        assert.include(b.stdout, `${projectB}|`)
        assert.isTrue(yield* boot.fs.exists(boot.path.join(projectA, 'a.txt')))
        assert.isTrue(yield* boot.fs.exists(boot.path.join(projectB, 'b.txt')))
        assert.isFalse(yield* boot.fs.exists(boot.path.join(projectA, 'b.txt')))
        assert.isFalse(yield* boot.fs.exists(boot.path.join(projectB, 'a.txt')))
      }),
    20_000,
  )
})
