import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CallerOwner, CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { fsCheckImages, fsReadImage, workspaceRoot } from '@notrecode/tools-core/contracts'
import { Context, Effect, FileSystem, Layer, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { siblingPictures } from '../src/sibling-pictures.ts'
import { makeStore, migrationLedger, migrations } from '../src/store.ts'

/** A whole PNG signature, and what a renamed text file holds instead. */
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const owner = human('alex')
const agent: Invocation = { participant: { id: 'agent:coder', kind: 'agent', onBehalfOf: owner.participant }, scope: {}, correlationId: 'agent' }

/**
 * Two recorded workspaces of one project (`thread-a`, `thread-b`), one of another project (`thread-c`) and a folder
 * beside them nobody recorded, each holding pictures under `.tmp/`, over the real store and the real file tools.
 */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* fs.makeTempDirectoryScoped({ prefix: 'sibling-pictures-' })
  const sql = Context.get(yield* Layer.build(SqlitePlatform.node({ filename: path.join(base, 'workspaces.db') })), SqlClient.SqlClient)
  yield* migrate({ plugin: migrationLedger, migrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  const store = makeStore(sql)
  const folder = (name: string) => path.join(base, 'threads', name)
  for (const name of ['thread-a', 'thread-b', 'thread-c', 'unrecorded']) {
    yield* fs.makeDirectory(path.join(folder(name), '.tmp'), { recursive: true })
    yield* fs.writeFile(path.join(folder(name), '.tmp', 'shot.png'), png)
  }
  for (const [name, project] of [
    ['thread-a', '/project'],
    ['thread-b', '/project'],
    ['thread-c', '/other'],
  ] as const)
    yield* store.insert({ thread: name, project, name, path: folder(name), base: 'main', vcs: 'jj', createdAt: 1, repos: [] })
  const plugin = definePlugin({
    id: 'test-workspaces',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(workspaceRoot).impl({
        name: 'recorded',
        strength: 'normal',
        run: () =>
          Effect.gen(function* () {
            const found = yield* store.find((yield* CurrentInvocation).scope.thread ?? '').pipe(Effect.orDie)

            return { root: Option.isSome(found) ? found.value.path : base }
          }),
      }),
      ...siblingPictures({ store, fs, path }),
    ]),
  })
  const services = yield* Layer.build(Layer.merge(Workspace.layer(base), ShellJobs.layer))
  const kernel = yield* makeKernel([toolsCorePlugin(), plugin]).pipe(Effect.provide(services))
  const read = (file: string) => kernel.invoke(fsReadImage, { path: file, thread: 'thread-a' })

  return { fs, path, kernel, folder, read }
})

describe('a picture in another thread’s workspace of the same project', () => {
  it.live('shows for the owner, also under a hidden folder, and the check says so', () =>
    Effect.gen(function* () {
      const { path, kernel, folder, read } = yield* fixture
      const shot = path.join(folder('thread-b'), '.tmp', 'shot.png')
      const image = yield* read(shot).pipe(withInvocation(owner))
      assert.deepStrictEqual([image.path, image.mediaType, image.bytes], [shot, 'image/png', png.length])
      const served = yield* read(shot).pipe(
        withInvocation(owner),
        Effect.provideService(CallerGrant, new Set<string>()),
        Effect.provideService(CallerOwner, true),
      )
      assert.strictEqual(served.path, shot)
      const elsewhere = path.join(folder('unrecorded'), '.tmp', 'shot.png')
      const gone = path.join(folder('thread-b'), '.tmp', 'gone.png')
      const checked = yield* kernel.invoke(fsCheckImages, { paths: [shot, elsewhere, gone], thread: 'thread-a' }).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        checked.images.map(each => [each.path, each.problem?._tag ?? null]),
        [
          [shot, null],
          [elsewhere, 'PathOutsideWorkspace'],
          [gone, 'PathOutsideWorkspace'],
        ],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('stays closed for an agent and for a caller who is not the owner', () =>
    Effect.gen(function* () {
      const { path, folder, read } = yield* fixture
      const shot = path.join(folder('thread-b'), '.tmp', 'shot.png')
      const byAgent = yield* Effect.flip(read(shot).pipe(withInvocation(agent)))
      assert.strictEqual(byAgent._tag, 'PathOutsideWorkspace')
      const byGuest = yield* Effect.flip(read(shot).pipe(withInvocation(owner), Effect.provideService(CallerGrant, new Set(['fs.readImage']))))
      assert.strictEqual(byGuest._tag, 'PathOutsideWorkspace')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('stays closed for another project, an unrecorded folder, a link that leads out, and a file that is no picture', () =>
    Effect.gen(function* () {
      const { fs, path, folder, read } = yield* fixture
      const within = (thread: string, name: string) => path.join(folder(thread), '.tmp', name)
      yield* fs.symlink(within('unrecorded', 'shot.png'), within('thread-b', 'out.png'))
      yield* fs.symlink(folder('unrecorded'), path.join(folder('thread-b'), 'linked'))
      yield* fs.writeFileString(within('thread-b', 'notes.png'), 'not a picture')
      yield* fs.writeFileString(path.join(folder('thread-b'), '.env'), 'NAME=1')
      yield* fs.symlink(path.join(folder('thread-b'), '.env'), within('thread-b', 'env.png'))
      const refusal = (file: string) => Effect.map(Effect.flip(read(file).pipe(withInvocation(owner))), error => error._tag)
      for (const file of [
        within('thread-c', 'shot.png'),
        within('unrecorded', 'shot.png'),
        within('thread-b', 'out.png'),
        path.join(folder('thread-b'), 'linked', '.tmp', 'shot.png'),
        path.join(folder('thread-b'), '..', 'unrecorded', '.tmp', 'shot.png'),
        within('thread-b', 'env.png'),
      ])
        assert.strictEqual(yield* refusal(file), 'PathOutsideWorkspace', file)
      assert.strictEqual(yield* refusal(within('thread-b', 'notes.png')), 'NotAnImage')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
