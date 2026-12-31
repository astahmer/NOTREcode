import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { ConfigProvider, Effect, FileSystem, Path } from 'effect'
import { threadsArchive, threadsCreateTemporary, threadsList } from '../src/contracts.ts'
import {
  byPlacement,
  projectsAdd,
  projectsArchive,
  projectsBrowse,
  projectsList,
  projectsMove,
  projectsPin,
  projectsRemove,
} from '../src/projects-contracts.ts'
import { makePortableThreadsPlugin } from '../src/portable.ts'
import { threadsPlugin } from '../src/index.ts'
import { alice, createThread, database } from './harness.ts'

/** A scratch home with `dev/harness` (a jj repository), `dev/notes`, a hidden `.config` and a plain file. */
const scratchHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'projects-home-' }))
  yield* fs.makeDirectory(path.join(home, 'dev', 'harness', '.jj'), { recursive: true })
  yield* fs.makeDirectory(path.join(home, 'dev', 'notes'), { recursive: true })
  yield* fs.makeDirectory(path.join(home, '.config'), { recursive: true })
  yield* fs.writeFileString(path.join(home, 'dev', 'README.md'), 'not a folder')

  return { home, path }
})

const withHome = (home: string) => ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } }))

/** t3code's sidebar projects: the folders threads run in, added by browsing the server's folders. */
describe('projects', () => {
  it.live('browse lists folders under a typed path, filters by the typed name and marks repositories', () =>
    Effect.gen(function* () {
      const { home, path } = yield* scratchHome
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const browse = (typed?: string) => kernel.invoke(projectsBrowse, typed === undefined ? {} : { path: typed }).pipe(Effect.provide(withHome(home)))

      const atHome = yield* browse()
      assert.strictEqual(atHome.directory, home)
      assert.deepStrictEqual(
        atHome.folders.map(folder => folder.name),
        ['dev'],
        'hidden folders stay out until the typed name starts with a dot',
      )
      const dev = yield* browse('~/dev/')
      assert.deepStrictEqual(
        dev.folders.map(folder => [folder.name, folder.repository]),
        [
          ['harness', true],
          ['notes', false],
        ],
        'files are not listed',
      )
      assert.strictEqual(dev.parent, home)
      const filtered = yield* browse('~/dev/har')
      assert.deepStrictEqual(
        [filtered.directory, filtered.filter, filtered.folders.map(folder => folder.path)],
        [path.join(home, 'dev'), 'har', [path.join(home, 'dev', 'harness')]],
      )
      assert.deepStrictEqual(
        (yield* browse('~/.c')).folders.map(folder => folder.name),
        ['.config'],
      )
      const missing = yield* Effect.flip(browse('~/nowhere/'))
      assert.strictEqual(missing._tag, 'ProjectUnavailable')
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('move: the rail order is the dragged one, a thread-only folder too, and an unknown path says how to recover', () =>
    Effect.gen(function* () {
      const { home, path } = yield* scratchHome
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const harness = path.join(home, 'dev', 'harness')
      const notes = path.join(home, 'dev', 'notes')
      const elsewhere = path.join(home, 'dev', 'elsewhere')
      yield* (yield* FileSystem.FileSystem).makeDirectory(elsewhere)
      yield* kernel.invoke(projectsAdd, { path: notes })
      yield* kernel.invoke(projectsAdd, { path: harness })
      // Known only from its thread: no row until a person drags it.
      yield* createThread(kernel, { title: 'Elsewhere', project: elsewhere })
      const rail = kernel.invoke(projectsList, {}).pipe(Effect.map(result => result.projects.toSorted(byPlacement).map(project => project.name)))
      assert.deepStrictEqual(yield* rail, ['elsewhere', 'harness', 'notes'], 'nobody dragged: by name')

      assert.deepStrictEqual((yield* kernel.invoke(projectsMove, { path: notes, before: elsewhere })).order, [notes, elsewhere, harness])
      assert.deepStrictEqual(yield* rail, ['notes', 'elsewhere', 'harness'])
      yield* kernel.invoke(projectsMove, { path: notes })
      assert.deepStrictEqual(yield* rail, ['elsewhere', 'harness', 'notes'], 'no `before`: last')
      yield* kernel.invoke(projectsMove, { path: harness, before: harness })
      assert.deepStrictEqual(yield* rail, ['elsewhere', 'harness', 'notes'], 'before itself: it stays')

      const unknown = yield* Effect.flip(kernel.invoke(projectsMove, { path: path.join(home, 'nowhere') }))
      assert.strictEqual(unknown._tag, 'ProjectUnavailable')
      assert.include(unknown._tag === 'ProjectUnavailable' ? unknown.hint : '', 'notre projects list')
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('pin and archive: pinned projects lead the list, archived ones leave it until asked for and come back restored', () =>
    Effect.gen(function* () {
      const { home, path } = yield* scratchHome
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const harness = path.join(home, 'dev', 'harness')
      const notes = path.join(home, 'dev', 'notes')
      const elsewhere = path.join(home, 'dev', 'elsewhere')
      yield* (yield* FileSystem.FileSystem).makeDirectory(elsewhere)
      yield* kernel.invoke(projectsAdd, { path: notes })
      yield* kernel.invoke(projectsAdd, { path: harness })
      yield* createThread(kernel, { title: 'In elsewhere', project: elsewhere })
      const names = (input: { readonly images?: boolean; readonly includeArchived?: boolean } = {}) =>
        kernel.invoke(projectsList, input).pipe(Effect.map(result => result.projects.map(project => project.name)))

      assert.deepStrictEqual(yield* names(), ['elsewhere', 'harness', 'notes'])
      const pinned = yield* kernel.invoke(projectsPin, { path: notes, pinned: true })
      assert.isNumber(pinned.pinnedAt)
      assert.isNull(pinned.archivedAt)
      assert.deepStrictEqual(yield* names(), ['notes', 'elsewhere', 'harness'], 'the pinned project leads the list')
      assert.deepStrictEqual(
        (yield* kernel.invoke(projectsList, {})).projects.filter(project => project.pinnedAt !== null).map(project => project.name),
        ['notes'],
      )

      const archived = yield* kernel.invoke(projectsArchive, { path: notes, archived: true })
      assert.isNumber(archived.archivedAt)
      assert.isNumber(archived.pinnedAt, 'archiving keeps the pin')
      assert.deepStrictEqual(yield* names(), ['elsewhere', 'harness'], 'archived projects leave the default list')
      assert.deepStrictEqual(yield* names({ includeArchived: true }), ['notes', 'elsewhere', 'harness'])
      const listed = (yield* kernel.invoke(projectsList, { includeArchived: true })).projects.find(project => project.path === notes)
      assert.strictEqual(listed?.threads, 0, 'the project still reports its folder')
      const elsewhereListed = (yield* kernel.invoke(projectsList, {})).projects.find(project => project.path === elsewhere)
      assert.strictEqual(elsewhereListed?.threads, 1, 'its thread stays')
      assert.deepInclude(
        (yield* kernel.invoke(projectsList, { includeArchived: true })).projects.find(project => project.path === elsewhere),
        { threads: 1, archivedAt: null, pinnedAt: null },
      )
      assert.strictEqual((yield* kernel.invoke(threadsList, {})).threads.length, 1, 'archiving the project keeps its threads')

      const restored = yield* kernel.invoke(projectsArchive, { path: notes, archived: false })
      assert.isNull(restored.archivedAt)
      assert.isNumber(restored.pinnedAt, 'restoring keeps the pin')
      assert.deepStrictEqual(yield* names(), ['notes', 'elsewhere', 'harness'])
      const unpinned = yield* kernel.invoke(projectsPin, { path: notes, pinned: false })
      assert.isNull(unpinned.pinnedAt)
      assert.deepStrictEqual(yield* names(), ['elsewhere', 'harness', 'notes'])

      // Adding an archived project again brings it back into the pickers.
      yield* kernel.invoke(projectsArchive, { path: harness, archived: true })
      assert.notInclude(yield* names(), 'harness')
      const addedAgain = yield* kernel.invoke(projectsAdd, { path: harness })
      assert.isNull(addedAgain.archivedAt)
      assert.include(yield* names(), 'harness')

      const unknown = yield* Effect.flip(kernel.invoke(projectsPin, { path: path.join(home, 'nowhere'), pinned: true }))
      assert.strictEqual(unknown._tag, 'ProjectUnavailable')
      assert.include(unknown._tag === 'ProjectUnavailable' ? unknown.hint : '', 'notre projects list')
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  // `projects.icons` read these app icon folders apart from `projects.list`'s image; the list now looks in them itself.
  it.live("list: a project's image is also its app's icon, such as Next.js's `app/icon.svg`", () =>
    Effect.gen(function* () {
      const { home, path } = yield* scratchHome
      const fs = yield* FileSystem.FileSystem
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const harness = path.join(home, 'dev', 'harness')
      const notes = path.join(home, 'dev', 'notes')
      const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
      yield* fs.makeDirectory(path.join(harness, 'app'), { recursive: true })
      yield* fs.writeFileString(path.join(harness, 'app', 'icon.svg'), svg)
      yield* kernel.invoke(projectsAdd, { path: harness })
      yield* kernel.invoke(projectsAdd, { path: notes })

      const listed = new Map((yield* kernel.invoke(projectsList, {})).projects.map(project => [project.path, [project.image, project.imageSource]]))
      assert.deepStrictEqual(listed.get(harness), [`data:image/svg+xml;base64,${btoa(svg)}`, 'detected'])
      assert.deepStrictEqual(listed.get(notes), [null, null])
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('add, list and remove: a thread folder is known too, newest use first, and a removed one stays removed', () =>
    Effect.gen(function* () {
      const { home, path } = yield* scratchHome
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const harness = path.join(home, 'dev', 'harness')
      const notes = path.join(home, 'dev', 'notes')
      const list = kernel.invoke(projectsList, {}).pipe(Effect.map(result => result.projects.map(project => [project.name, project.threads])))

      const added = yield* kernel.invoke(projectsAdd, { path: '~/dev/notes' }).pipe(Effect.provide(withHome(home)))
      assert.deepStrictEqual([added.path, added.name, added.threads], [notes, 'notes', 0])
      const thread = yield* createThread(kernel, { title: 'In harness', project: harness })
      assert.deepStrictEqual(yield* list, [
        ['harness', 1],
        ['notes', 0],
      ])
      yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(withInvocation(alice))
      const removed = yield* kernel.invoke(projectsRemove, { path: harness })
      assert.isTrue(removed.removed)
      assert.deepStrictEqual(yield* list, [['notes', 0]], 'its threads are kept, the list forgets the folder')
      assert.isFalse((yield* kernel.invoke(projectsRemove, { path: harness })).removed, 'removing twice changes nothing')
      yield* kernel.invoke(projectsAdd, { path: harness })
      assert.deepStrictEqual(
        (yield* list).map(([name]) => name),
        ['harness', 'notes'],
        'adding it again brings it back on top',
      )
      const notAFolder = yield* Effect.flip(kernel.invoke(projectsAdd, { path: path.join(home, 'dev', 'README.md') }))
      assert.strictEqual(notAFolder._tag, 'ProjectUnavailable')
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('a temporary thread folder is not listed as a project and counts in no project', () =>
    Effect.gen(function* () {
      const { home, path } = yield* scratchHome
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const folder = path.join(home, 'dev', 'notes')
      yield* kernel.invoke(threadsCreateTemporary, { title: 'Hidden title', project: folder }).pipe(withInvocation(alice))
      const listed = yield* kernel.invoke(projectsList, {})
      assert.deepStrictEqual(listed.projects, [])
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('a remote caller browses and adds only inside the known projects', () =>
    Effect.gen(function* () {
      const { home, path } = yield* scratchHome
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const remote = Effect.provideService(CallerGrant, new Set(['projects.browse', 'projects.add']))
      const asAlice = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(withInvocation(alice), remote)
      const refused = yield* Effect.flip(kernel.invoke(projectsBrowse, { path: '~/' }).pipe(Effect.provide(withHome(home)), asAlice))
      assert.strictEqual(refused._tag, 'ProjectBrowseRefused')
      assert.include(refused.hint, 'Add project')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(projectsAdd, { path: home }).pipe(asAlice)))._tag, 'ProjectBrowseRefused')
      yield* kernel.invoke(projectsAdd, { path: path.join(home, 'dev') })
      const inside = yield* kernel.invoke(projectsBrowse, { path: path.join(home, 'dev') + '/' }).pipe(asAlice)
      assert.deepStrictEqual(
        inside.folders.map(folder => folder.name),
        ['harness', 'notes'],
      )
      const outside = yield* Effect.flip(createThread(kernel, { title: 'Elsewhere', project: home }).pipe(remote))
      assert.strictEqual(outside._tag, 'ThreadProjectUnavailable', 'a remote caller cannot start a thread outside the known projects')
      const started = yield* createThread(kernel, { title: 'In dev', project: path.join(home, 'dev', 'notes') }).pipe(remote)
      assert.strictEqual(started.project, path.join(home, 'dev', 'notes'))
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('a portable runtime keeps paths as labels: nothing to browse, and it says what to do', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makePortableThreadsPlugin()])
      const failure = yield* Effect.flip(kernel.invoke(projectsBrowse, {}))
      assert.strictEqual(failure._tag, 'ProjectUnavailable')
      assert.include(failure.hint, 'notre serve')
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})
