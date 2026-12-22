import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { shellRun } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { workspacesCreate } from '../src/contracts.ts'
import { landingQueueMarker } from '../src/local-main-guard.ts'
import { asThread, autoWorkspaceKernel, initRepo, services } from './harness.ts'

/** The shell guard: an agent command that would move local main is refused before it spawns, in a real jj repo. */
describe('local main shell guard', () => {
  it.live(
    'refuses `jj bookmark set main` from an agent shell and leaves the bookmark where it was',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const before = yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root })
        const kernel = yield* autoWorkspaceKernel()
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'guard', project: root })
        // The guard refuses only where the landing queue lands into the repository the shell runs in: the checkout at its
        // root carries the queue's own script, as every workspace of this repository does (the script is tracked content).
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(path.join(workspace.path, ...landingQueueMarker.slice(0, -1)), { recursive: true })
        yield* fs.writeFileString(path.join(workspace.path, ...landingQueueMarker), '#!/bin/sh\n')
        const refused = yield* kernel.invoke(shellRun, { command: 'jj bookmark set main -r @' }).pipe(withInvocation(asThread('guard')), Effect.flip)
        assert.strictEqual(refused._tag, 'OperationDenied')
        if (refused._tag === 'OperationDenied') {
          assert.include(refused.reason, 'landing.enqueue')
          assert.include(refused.reason, 'local main')
        }
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root }), before)
        // A bookmark of the thread's own still works in the same workspace.
        const announced = yield* kernel.invoke(shellRun, { command: 'jj bookmark set feature -r @' }).pipe(withInvocation(asThread('guard')))
        assert.strictEqual(announced._tag, 'Completed')
        assert.strictEqual(announced._tag === 'Completed' ? announced.exitCode : -1, 0)
        assert.isTrue(workspace.path.length > 0)
      }).pipe(Effect.provide(services)),
    30_000,
  )
})
