import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import { hostEditors, hostWhere } from '../src/contracts.ts'
import { whereCard } from '../src/ui-metadata.ts'
import { makeHostOpenPlugin } from '@notrecode/host-open'
import { folderName } from '../src/folder-name.ts'

const inProject = (project: string) => withInvocation({ participant: { id: 'local', kind: 'human' }, scope: { project }, correlationId: 'test' })

/**
 * `machine.where`: the context column's Where card (owner round 39, t3code's machine row and Open in editor). It names the
 * thread's folder as `machine.open` would open it and the editor a bare Open in editor uses, and starts nothing.
 */
describe('machine.where', () => {
  it.effect("names the thread's folder and the editor Open in editor would use, which the Where card draws", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-root-' })
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-bin-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-home-' })
      yield* fs.writeFileString(path.join(bin, 'zed'), '#!/bin/sh\nexit 0\n')
      yield* fs.chmod(path.join(bin, 'zed'), 0o755)
      const kernel = yield* makeKernel([makeHostOpenPlugin({ home, applicationsDirs: [], cacheMillis: 0 }), toolsCorePlugin()], {}).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Workspace.layer(root),
            ShellJobs.layer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: bin, HOME: home } })),
          ),
        ),
      )
      const where = yield* kernel.invoke(hostWhere, { thread: 't1' }).pipe(inProject(root))
      assert.strictEqual(where.folder, root)
      assert.strictEqual(where.name, path.basename(root))
      assert.strictEqual(where.editor, 'Zed')
      const card = ContextCards.view({ now: 0, card: whereCard, answer: where, threadId: 't1' })
      assert.deepStrictEqual(
        card?.facts.find(fact => fact.label === 'Folder'),
        { label: 'Folder', value: path.basename(root), tip: root, copy: root, open: null, icon: 'folder' },
      )
      // Open in editor is the folder's own verb, on its row: no button alone under the card (owner 2026-12-17).
      assert.deepStrictEqual(
        card?.actions.map(action => [action.command, action.input, action.beside]),
        [['page.hostopen.open', {}, 'Folder']],
      )
      assert.deepStrictEqual(
        card?.facts.map(fact => fact.label),
        ['Folder', 'Machine'],
      )
      assert.strictEqual(card?.needs, null, 'where a thread runs never needs the person')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("names a thread's own workspace by its project, keeping the full path for the tooltip and Copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-ws-' })
      const root = path.join(scratch, 'postplan-threads', 'thread-9037b303-d328-4e02-a752-c1743843e56e')
      yield* fs.makeDirectory(root, { recursive: true })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-home-' })
      const kernel = yield* makeKernel([makeHostOpenPlugin({ home, applicationsDirs: [], cacheMillis: 0 }), toolsCorePlugin()], {}).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Workspace.layer(root),
            ShellJobs.layer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: '', HOME: home } })),
          ),
        ),
      )
      const where = yield* kernel.invoke(hostWhere, { thread: 't1' }).pipe(inProject(root))
      assert.strictEqual(where.name, 'postplan own workspace')
      const card = ContextCards.view({ now: 0, card: whereCard, answer: where, threadId: 't1' })
      assert.deepStrictEqual(
        card?.facts.find(fact => fact.label === 'Folder'),
        { label: 'Folder', value: 'postplan own workspace', tip: root, copy: root, open: null, icon: 'folder' },
      )
      assert.notInclude(card?.summary ?? '', 'thread-', 'the folded line never shows the raw id')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an ask on an unchanged machine probes no editor, and a program added to PATH is found at once', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-root-' })
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-bin-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-home-' })
      const program = (name: string) => Effect.andThen(fs.writeFileString(path.join(bin, name), '#!/bin/sh\nexit 0\n'), fs.chmod(path.join(bin, name), 0o755))
      yield* program('zed')
      // Every stat of a would-be editor program on PATH: what one detection costs.
      const probes = { count: 0 }
      const counting = FileSystem.FileSystem.of({
        ...fs,
        stat: file => {
          if (path.dirname(file) === bin) probes.count += 1
          return fs.stat(file)
        },
      })
      const kernel = yield* makeKernel([makeHostOpenPlugin({ home, applicationsDirs: [], cacheMillis: 0 }), toolsCorePlugin()], {}).pipe(
        Effect.provideService(FileSystem.FileSystem, counting),
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Workspace.layer(root),
            ShellJobs.layer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: bin, HOME: home } })),
          ),
        ),
      )
      const first = yield* kernel.invoke(hostEditors, {})
      assert.isAbove(probes.count, 0)
      probes.count = 0
      const second = yield* kernel.invoke(hostEditors, {})
      assert.strictEqual(probes.count, 0, 'the second ask probes no editor')
      assert.deepStrictEqual(second, first)

      yield* program('code')
      const third = yield* kernel.invoke(hostEditors, {})
      assert.include(
        third.editors.map(editor => editor.id),
        'vscode',
        'a new program in a PATH folder moves its mtime, so the editors are detected again',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('machine.where resolves "." with a single fs.realPath call (no duplicate realRoot lookup)', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-realpath-root-' })
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-realpath-bin-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-realpath-home-' })
      yield* fs.writeFileString(path.join(bin, 'zed'), '#!/bin/sh\nexit 0\n')
      yield* fs.chmod(path.join(bin, 'zed'), 0o755)

      let realPathCalls = 0
      const counting = FileSystem.FileSystem.of({
        ...fs,
        realPath: target => {
          realPathCalls += 1
          return fs.realPath(target)
        },
      })
      const kernel = yield* makeKernel([makeHostOpenPlugin({ home, applicationsDirs: [] }), toolsCorePlugin()], {}).pipe(
        Effect.provideService(FileSystem.FileSystem, counting),
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Workspace.layer(root),
            ShellJobs.layer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: bin, HOME: home } })),
          ),
        ),
      )

      const where = yield* kernel.invoke(hostWhere, { thread: 't1' }).pipe(inProject(root))
      assert.strictEqual(where.folder, root)
      assert.strictEqual(realPathCalls, 1, 'resolve(".") reuses realRoot without a second realPath')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it("names a folder as a person reads it: a thread's own workspace by its project, never its raw id", () => {
    assert.strictEqual(folderName('/Users/a/dev/notrecode-threads/thread-9037b303-d328-4e02-a752-c1743843e56e'), 'notrecode own workspace')
    assert.strictEqual(folderName('/srv/work/thread-t1'), 'Own workspace')
    assert.strictEqual(folderName('C:\\dev\\app-threads\\thread-t1'), 'app own workspace')
    assert.strictEqual(folderName('/Users/a/dev/postplan'), 'postplan')
    assert.strictEqual(folderName('/Users/a/dev/postplan/'), 'postplan')
  })
})
