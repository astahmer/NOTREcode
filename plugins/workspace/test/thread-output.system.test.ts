import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { leftoversPlugin } from '@notrecode/leftovers'
import { leftoversInspect, leftoversList, leftoversPreview, leftoversRemove } from '@notrecode/leftovers/contracts'
import { threadsArchive, threadsCreate } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { Effect, FileSystem, Path } from 'effect'
import { workspacesCreate } from '../src/contracts.ts'
import { workspacePlugin } from '../src/index.ts'
import { asThread, executable, initRepo, jjEnvironment, services } from './harness.ts'

const kinds = ['thread-output']
const trackedArchive = '.tmp/fixture.tar'
const now = { kinds, olderThanDays: 0 }

const outputKernel = Effect.gen(function* () {
  const jj = yield* executable('jj')
  const git = yield* executable('git')
  return yield* makeKernelWithBus([
    threadsPlugin,
    workspacePlugin({ command: jj, git: { command: git }, environment: jjEnvironment }),
    toolsCorePlugin(),
    leftoversPlugin({ kinds }),
  ])
})

/** A repository that ignores `.tmp`, but for one archive it tracked before it did. */
const ignoringRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const repo = yield* initRepo
  yield* fs.makeDirectory(path.join(repo.root, '.tmp'))
  yield* fs.writeFileString(path.join(repo.root, trackedArchive), 'fixture')
  yield* repo.jj.text(['squash', '-m', 'base'], { cwd: repo.root })
  yield* fs.writeFileString(path.join(repo.root, '.gitignore'), '.tmp/\n')
  yield* repo.jj.text(['squash', '-m', 'base'], { cwd: repo.root })

  return repo
})

/** A thread with its workspace, the `files` written below it (path to content), not archived yet. */
const threadWith = (kernel: KernelShape, project: string, title: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const thread = yield* kernel.invoke(threadsCreate, { title, project })
    const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project }).pipe(withInvocation(asThread(thread.id)))
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(workspace.path, file)
      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.writeFileString(target, content)
    }

    return { thread, root: workspace.path, id: `thread-output:${thread.id}` }
  })

/** The files a finished thread keeps, whatever they are called and wherever they sit. */
const keptFiles = {
  '.tmp/work/report.md': 'report',
  '.tmp/work/change.patch': 'patch',
  '.tmp/work/screen.png': 'picture',
  '.tmp/work/run.log': 'log',
  // An archive named after its patches, and a folder that is only called `build`.
  '.tmp/work/patches.tgz': 'archive',
  '.tmp/build/2026-12-24/report.md': 'report',
  '.tmp/build/2026-12-24/probe.js': 'script',
  '.tmp/work/out/shot.png': 'picture',
  '.tmp/work/out/page.js': 'script',
  // A test home: its database and secrets keep everything beside and below them.
  '.tmp/home/.env': 'KEY=value',
  '.tmp/home/source.tar': 'archive',
  '.tmp/store/dist/data.sqlite': 'database',
  '.tmp/store/dist/main.js': 'code',
  '.tmp/clone/.git/HEAD': 'ref',
  '.tmp/clone/dist/main.js': 'code',
} as const

const clearedFiles = {
  '.tmp/work/source.tar': '12345',
  '.tmp/work/run.tar.gz': '123',
  '.tmp/work/dist-check/main.mjs': '1234',
  '.tmp/work/dist-check/chunks/secrets-panel.mjs': '12',
  '.tmp/web/dist/index.html': '1',
  '.tmp/web/dist/app.js': '1',
  '.tmp/web/dist/icons/icon.png': '1',
} as const

describe.concurrent('leftovers kind thread-output', () => {
  it.live(
    'previews and deletes only the archives and builds of an archived, landed thread, and never follows a link',
    () =>
      Effect.gen(function* () {
        const { root: project } = yield* ignoringRepo
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const kernel = yield* outputKernel
        const { thread, root, id } = yield* threadWith(kernel, project, 'finished', { ...keptFiles, ...clearedFiles })
        const outside = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(path.join(outside, 'dist'))
        yield* fs.writeFileString(path.join(outside, 'dist/main.js'), 'code')
        yield* fs.symlink(path.join(outside, 'dist'), path.join(root, '.tmp/work/dist'))
        yield* fs.symlink(outside, path.join(root, '.tmp/linked'))

        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, now)).items, [], 'an open thread keeps its output')
        yield* kernel.invoke(threadsArchive, { thread: thread.id })
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds, olderThanDays: 1 })).items, [], 'archived less than a day ago')

        const listed = yield* kernel.invoke(leftoversList, now)
        assert.deepStrictEqual(
          listed.items.map(item => [item.id, item.title, item.removable, item.sizeBytes]),
          [[id, 'finished', true, 17]],
        )
        const inspected = yield* kernel.invoke(leftoversInspect, { ids: [id], olderThanDays: 0 })
        assert.deepStrictEqual(inspected.details[0]?.files.map(file => file.path).toSorted(), [
          '.tmp/web/dist/',
          '.tmp/work/dist-check/',
          '.tmp/work/run.tar.gz',
          '.tmp/work/source.tar',
        ])
        const receipt = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids: [id], olderThanDays: 0 })
        assert.deepStrictEqual([receipt.counts.will, receipt.bytes], [1, 17])
        for (const file of Object.keys(clearedFiles)) assert.isTrue(yield* fs.exists(path.join(root, file)), `a preview changes nothing: ${file}`)

        const removed = yield* kernel.invoke(leftoversRemove, { ids: [id], confirm: true, olderThanDays: 0, expectedToken: receipt.token })
        assert.deepStrictEqual(removed.outcomes, [{ id, removed: true, message: '4 of 4 archives and build folders deleted; the rest of .tmp stays.' }])
        for (const file of Object.keys(clearedFiles)) assert.isFalse(yield* fs.exists(path.join(root, file)), file)
        for (const file of Object.keys(keptFiles)) assert.isTrue(yield* fs.exists(path.join(root, file)), file)
        assert.isTrue(yield* fs.exists(path.join(root, trackedArchive)), 'a tracked file is work')
        assert.isTrue(yield* fs.exists(path.join(outside, 'dist/main.js')), 'what a link points at stays')
        assert.isTrue(yield* fs.exists(path.join(root, '.tmp/work/dist/main.js')), 'the link itself stays')
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, now)).items, [])
      }).pipe(Effect.scoped, Effect.provide(services)),
    // Real jj workspaces.
    30_000,
  )

  it.live(
    'keeps the output of a thread whose work has not landed, and expands several rows in one read',
    () =>
      Effect.gen(function* () {
        const { root: project, jj } = yield* ignoringRepo
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const kernel = yield* outputKernel
        const archive = { '.tmp/source.tar': 'archive' }
        const first = yield* threadWith(kernel, project, 'first', archive)
        const second = yield* threadWith(kernel, project, 'second', archive)
        const holding = yield* threadWith(kernel, project, 'holding', archive)
        yield* fs.writeFileString(path.join(holding.root, 'work.ts'), 'export {}\n')
        yield* jj.text(['describe', '-m', 'unlanded work'], { cwd: holding.root })
        for (const { thread } of [first, second, holding]) yield* kernel.invoke(threadsArchive, { thread: thread.id })

        const ids = (yield* kernel.invoke(leftoversList, now)).items.map(item => item.id)
        assert.deepStrictEqual(ids.toSorted(), [first.id, second.id].toSorted())
        const inspected = yield* kernel.invoke(leftoversInspect, { ids, olderThanDays: 0 })
        assert.deepStrictEqual(
          inspected.details.map(detail => [detail.error, detail.files.map(file => file.path)]),
          [
            [null, ['.tmp/source.tar']],
            [null, ['.tmp/source.tar']],
          ],
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    // Real jj workspaces.
    30_000,
  )
})
