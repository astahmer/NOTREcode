import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { WorkspaceConfig, workspaceBuiltin } from '../src/builtin.ts'
import { workspacesCreate, workspacesRemove } from '../src/contracts.ts'
import { initGitRepo, services, workspaceKernel } from './harness.ts'

const decodeConfig = Schema.decodeUnknownOption(WorkspaceConfig)

describe('workspace settings', () => {
  it('decodes the workspace folder setting trimmed and refuses a blank folder', () => {
    assert.deepStrictEqual(Option.getOrUndefined(decodeConfig({})), {})
    assert.deepStrictEqual(Option.getOrUndefined(decodeConfig({ workspacesDirectory: '  /tmp/notrecode-ws  ' })), {
      workspacesDirectory: '/tmp/notrecode-ws',
    })
    assert.isTrue(Option.isNone(decodeConfig({ workspacesDirectory: '   ' })), 'a blank folder is refused')
    assert.include(workspaceBuiltin.machineSettings ?? [], 'workspacesDirectory', 'the folder belongs to the machine, not a profile')
  })

  it.live(
    'a configured workspacesDirectory holds the created workspace and remove deletes its git branch',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-ws-settings-' }), 'project')
        const { git } = yield* initGitRepo(root)
        const parent = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-ws-parent-' }), 'nested', 'workspaces')
        const kernel = yield* workspaceKernel({ workspacesDirectory: parent })

        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        const expected = path.join(parent, 'thread-t1')
        assert.strictEqual(workspace.path, expected, 'the workspace folder goes under workspacesDirectory')
        assert.isTrue(yield* fs.exists(path.join(expected, 'README.md')), 'the checkout is there')
        assert.include((yield* git.text(['branch', '--list', 'thread-t1'], { cwd: root })).trim(), 'thread-t1')

        yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true })
        assert.strictEqual((yield* git.text(['branch', '--list', 'thread-t1'], { cwd: root })).trim(), '', 'the branch is deleted')
        assert.isFalse(yield* fs.exists(expected), 'the folder is gone')
      }).pipe(Effect.provide(services)),
    30_000,
  )
})
