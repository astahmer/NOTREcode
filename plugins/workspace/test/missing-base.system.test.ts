import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { ModelsConfig } from '@notrecode/models'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Layer, Logger, Path } from 'effect'
import { workspacesCreate, workspacesGet } from '../src/contracts.ts'
import { agentWorkspaceKernel, executable, initRepo, services, workspaceKernel } from './harness.ts'
import { makeJj } from '../src/jj.ts'

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local', JJ_CONFIG: '/dev/null' }

/** A fresh `jj git init` repository with no `main` bookmark, as a folder opened for the first time. */
const freshRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const command = yield* executable('jj')
  const jj = yield* makeJj({ command, environment: jjEnvironment })
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fresh-jj-' })
  yield* Effect.addFinalizer(() => fs.remove(`${root}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  yield* jj.text(['git', 'init'], { cwd: root })

  return { root, jj }
})

const collectLogs = () => {
  const entries: Array<{ readonly event: string | undefined; readonly message: unknown }> = []
  const logger = Logger.map(Logger.formatStructured, output => {
    const event = output.annotations.event
    entries.push({ event: typeof event === 'string' ? event : undefined, message: output.message })
  })
  return { entries, layer: Logger.layer([logger]) }
}

describe.concurrent('a base revision that does not exist yet', () => {
  it.live(
    'a fresh jj repository with no commits starts the thread workspace from root() on the first send',
    () => {
      const { entries, layer } = collectLogs()
      return Effect.gen(function* () {
        const { root } = yield* freshRepo
        const kernel = yield* agentWorkspaceKernel(root)
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Fresh', project: root })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Go.' }] })
        const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
        assert.strictEqual(run.state, 'completed')
        const workspace = yield* kernel.invoke(workspacesGet, { thread: thread.id })
        assert.strictEqual(workspace.base, 'root()')
        const fs = yield* FileSystem.FileSystem
        assert.isTrue(yield* fs.exists(workspace.path))
        const fallbacks = entries.filter(entry => entry.event === 'workspace.base.fallback')
        assert.strictEqual(fallbacks.length, 1, 'the fallback is logged once as a structured event')
      }).pipe(Effect.provide(Layer.mergeAll(services, Layer.succeed(ModelsConfig, {}), layer)))
    },
    60_000,
  )

  it.live(
    'a jj repository with a commit but no main starts from the folder current revision',
    () => {
      const { entries, layer } = collectLogs()
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* freshRepo
        yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
        yield* jj.text(['describe', '-m', 'base'], { cwd: root })
        const current = yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'commit_id'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const kernel = yield* agentWorkspaceKernel(root)
        const thread = yield* kernel.invoke(threadsCreate, { title: 'No main', project: root })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Go.' }] })
        const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
        assert.strictEqual(run.state, 'completed')
        const workspace = yield* kernel.invoke(workspacesGet, { thread: thread.id })
        assert.strictEqual(workspace.base, current.trim())
        assert.isTrue(yield* fs.exists(path.join(workspace.path, 'README.md')))
        const fallbacks = entries.filter(entry => entry.event === 'workspace.base.fallback')
        assert.strictEqual(fallbacks.length, 1, 'the fallback is logged once as a structured event')
      }).pipe(Effect.provide(Layer.mergeAll(services, Layer.succeed(ModelsConfig, {}), layer)))
    },
    60_000,
  )

  it.live(
    'an explicit missing base still fails in a repository that has commits',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const failed = yield* Effect.flip(kernel.invoke(workspacesCreate, { thread: 'explicit-missing', project: root, base: 'typo' }))
        assert.strictEqual(failed._tag, 'JjCommandFailed')
        if (failed._tag === 'JjCommandFailed') {
          assert.include(failed.command, '-r typo')
          assert.include(failed.stderr, "Revision `typo` doesn't exist")
        }
      }).pipe(Effect.provide(services)),
    30_000,
  )
})
