import { assert, describe, it } from '@effect/vitest'
import { leftoversPlugin } from '@notrecode/leftovers'
import { leftoversLand } from '@notrecode/leftovers/contracts'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { threadsArchive, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { integrationsList } from '../../integration-queue/src/contracts.ts'
import { integrationQueuePlugin } from '../../integration-queue/src/index.ts'
import { workspacesAutoLand, workspacesCreate, workspacesLandReady, workspacesRevision, workspacesSnapshot } from '../src/contracts.ts'
import { initRepo, services, workspaceKernel } from './harness.ts'

describe('landing.enqueue callers in the workspace plugin', () => {
  it.live(
    'Auto enqueues a ready workspace through landing.enqueue instead of moving the base itself',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* workspaceKernel({ plugins: [runsPlugin(), integrationQueuePlugin({ paused: true })] })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const ready = yield* kernel.invoke(workspacesCreate, { thread: 'ready', project: root })
        yield* fs.writeFileString(path.join(ready.path, 'ready.txt'), 'ready\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 'ready', message: 'feat: ready' })
        const commit = (yield* kernel.invoke(workspacesRevision, { thread: 'ready' })).commitId
        yield* kernel.invoke(workspacesAutoLand, { project: root, enabled: true })

        const queued = yield* kernel.invoke(workspacesLandReady, { thread: 'ready', checkedCommit: commit })
        assert.strictEqual(queued.outcome, 'queued', queued.note)
        assert.include(queued.note, 'Queued integration')
        const entries = yield* kernel.invoke(integrationsList, { thread: 'ready' })
        assert.lengthOf(entries, 1)
        assert.strictEqual(entries[0]?.status, 'queued')
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    'leftovers.land enqueues a thread workspace through landing.enqueue instead of moving the base itself',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel({
          plugins: [threadsPlugin, runsPlugin(), leftoversPlugin({ kinds: ['workspace'] }), integrationQueuePlugin({ paused: true })],
        })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const thread = yield* kernel.invoke(threadsCreate, { title: 'holds work', project: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'work\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: thread.id, message: 'feat: held work' })
        yield* kernel.invoke(threadsArchive, { thread: thread.id })

        const landed = yield* kernel.invoke(leftoversLand, { ids: [`workspace:${thread.id}`], confirm: true, olderThanDays: 0 })
        assert.isTrue(landed.results[0]?.done, landed.results[0]?.message)
        assert.include(landed.results[0]?.message ?? '', 'Queued for landing')
        const entries = yield* kernel.invoke(integrationsList, { thread: thread.id })
        assert.lengthOf(entries, 1)
        assert.strictEqual(entries[0]?.status, 'queued')
        const main = yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'description'], { cwd: root })
        assert.notInclude(main, 'feat: held work', 'queuing moves no base')
      }).pipe(Effect.provide(services)),
    45_000,
  )
})
