import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Combobox, ComboboxEvents } from '@effect/ui-kit'
import { Effect } from 'effect'
import {
  AddProject,
  BrowseFolders,
  LoadProjects,
  LoadThread,
  OpenAfterHost,
  PickerMessage,
  ProjectPickerEvents,
  ProjectPickerNoDeps,
} from '../src/ui/project-picker.ts'

/**
 * t3code's folder picker as data (`ui/project-picker.ts`): a typed path reads its folder once and filters
 * the typed name locally, a pick opens a folder, the open folder's own row takes it. The real server is in
 * `project-picker.system.test.ts`.
 */

const home = '/h'
const folder = (name: string, repository = false) => ({ name, path: `${home}/dev/${name}`, repository })
const listing = (directory: string, folders: ReadonlyArray<ReturnType<typeof folder>>) => ({
  directory,
  parent: home,
  home,
  filter: '',
  folders: [...folders],
  truncated: false,
})

describe('the folder picker', () => {
  it.effect('Clone waits for the requested folder, including after a failed listing', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: '', host: 'studio', openInitially: true })
      s.resolve(OpenAfterHost, PickerMessage.Toggled({ open: true })).resolve(
        BrowseFolders,
        PickerMessage.Browsed({ query: '~/', result: listing('/h', []), error: '' }),
      )
      s.send(PickerMessage.Picked({ value: 'open:/h/dev' })).keepPending(BrowseFolders)
      s.send(PickerMessage.Picked({ value: 'clone' }))
      assert.isTrue(s.model.open)
      s.resolve(BrowseFolders, PickerMessage.Browsed({ query: '~/dev/', result: null, error: 'Unavailable' }))
      s.send(PickerMessage.Picked({ value: 'clone' }))
      assert.isTrue(s.model.open)
      s.send(PickerMessage.Typed({ value: '~/dev/' })).keepPending(BrowseFolders)
      s.send(PickerMessage.Typed({ value: 'https://example.com/app.git' }))
      s.send(PickerMessage.Picked({ value: 'clone' }))
      assert.isTrue(s.model.open)
      s.resolve(BrowseFolders, PickerMessage.Browsed({ query: '~/dev/', result: listing('/h/dev', []), error: '' }))
      s.send(PickerMessage.Picked({ value: 'clone' })).emitted(ProjectPickerEvents.RequestedClone({ source: 'https://example.com/app.git', parent: '~/dev' }))
    }),
  )

  it.effect('Add project: a typed folder is read once, Enter on a folder opens it, and its own row adds it', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectPickerNoDeps, { id: 'add-project', mode: 'add', project: '', threadId: '' })
      s.send(PickerMessage.Toggled({ open: true }))
        .expectExact(LoadProjects.make({ host: '' }))
        .resolve(LoadProjects, PickerMessage.Loaded({ projects: [], server: '', home, icons: {} }))
      s.send(PickerMessage.Typed({ value: '~/dev/' }))
        .expectExact(BrowseFolders.make({ query: '~/dev/', host: '' }))
        .resolve(
          BrowseFolders,
          PickerMessage.Browsed({ query: '~/dev/', result: listing(`${home}/dev`, [folder('acme-app', true), folder('notes')]), error: '' }),
        )
      // The name typed inside the same folder filters what was read: no second read, no stale pick.
      s.send(PickerMessage.Typed({ value: '~/dev/acme' })).expectNone()
      assert.strictEqual(s.model.browse?.directory, `${home}/dev`)
      s.send(PickerMessage.Picked({ value: `open:${home}/dev/acme-app` })).expectExact(BrowseFolders.make({ query: '~/dev/acme-app/', host: '' }))
      assert.strictEqual(s.model.query, '~/dev/acme-app/', 'the home folder reads as ~')
      s.resolve(BrowseFolders, PickerMessage.Browsed({ query: '~/dev/acme-app/', result: listing(`${home}/dev/acme-app`, []), error: '' }))
      s.send(PickerMessage.Picked({ value: `open:${home}/dev/acme-app` })).expectExact(AddProject.make({ path: `${home}/dev/acme-app`, host: '' }))
      s.resolve(AddProject, PickerMessage.Added({ path: `${home}/dev/acme-app`, error: '' })).emitted(
        ProjectPickerEvents.Added({ path: `${home}/dev/acme-app` }),
      )
      assert.isFalse(s.model.open)
    }),
  )

  // The project bubbles' `+` (views-and-projects): the picker adds to a view, so the projects that view already names are
  // left out, and its trigger says what it adds to.
  it.effect('Add mode leaves out the projects it is told to, and names its trigger as asked', () =>
    Effect.gen(function* () {
      const known = (name: string) => ({
        path: `${home}/dev/${name}`,
        name,
        addedAt: 1,
        lastUsedAt: 1,
        threads: 0,
        position: null,
        image: null,
        imageSource: null,
        pinnedAt: null,
        archivedAt: null,
      })
      const s = yield* HtmlScene.make(ProjectPickerNoDeps, {
        id: 'view-add',
        mode: 'add',
        project: '',
        threadId: '',
        addLabel: 'Add a project to this view',
        exclude: [`${home}/dev/app`],
      })
      s.expect(Locator.attr('aria-label', 'Add a project to this view')).toExist()
      s.childEmit(Combobox, 'project-picker', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))
      s.resolve(LoadProjects, PickerMessage.Loaded({ projects: [known('app'), known('lib')], server: '', home, icons: {} }))
      s.expect(Locator.attr('data-folder-option', `pick:${home}/dev/lib`)).toExist()
      s.expect(Locator.attr('data-folder-option', `pick:${home}/dev/app`)).toBeAbsent()
      s.expect(Locator.attr('data-folder-option', `open:${home}`)).toHaveText('Browse folders…')
    }),
  )

  it.effect("a paired server's thread names its machine and never offers this machine's folders", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: 'server:build-box/t1' })
      s.expect(Locator.attr('data-machine-chip', 'build-box')).toHaveText('build-box')
      s.expect(Locator.attr('aria-label', 'Pick a folder for this thread')).toBeAbsent()
    }),
  )

  it.effect('the folder chip: a known project or no folder (a plain chat) is chosen at once; a refused add says why and stays open', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: '' })
      const known = {
        path: `${home}/dev/acme-app`,
        name: 'acme-app',
        addedAt: 1,
        lastUsedAt: 1,
        threads: 0,
        position: null,
        image: null,
        imageSource: null,
        pinnedAt: null,
        archivedAt: null,
      }
      s.resolve(LoadProjects, PickerMessage.Loaded({ projects: [known], server: `${home}/srv`, home, icons: {} }))
      s.send(PickerMessage.Toggled({ open: true }))
        .expectExact(LoadProjects.make({ host: '' }))
        .resolve(LoadProjects, PickerMessage.Loaded({ projects: [known], server: `${home}/srv`, home, icons: {} }))
      s.send(PickerMessage.Picked({ value: `pick:${known.path}` })).emitted(ProjectPickerEvents.Chose({ project: known.path }))
      s.send(PickerMessage.Toggled({ open: true }))
        .expectExact(LoadProjects.make({ host: '' }))
        .resolve(LoadProjects, PickerMessage.Loaded({ projects: [known], server: `${home}/srv`, home, icons: {} }))
      s.send(PickerMessage.Picked({ value: 'none' })).emitted(ProjectPickerEvents.Chose({ project: '' }))
      s.send(PickerMessage.Toggled({ open: true }))
        .expectExact(LoadProjects.make({ host: '' }))
        .resolve(LoadProjects, PickerMessage.Loaded({ projects: [known], server: `${home}/srv`, home, icons: {} }))
      s.send(PickerMessage.Picked({ value: `pick:${home}/elsewhere` })).expectExact(AddProject.make({ path: `${home}/elsewhere`, host: '' }))
      s.resolve(AddProject, PickerMessage.Added({ path: `${home}/elsewhere`, error: 'ProjectUnavailable: /h/elsewhere does not exist on the server' }))
      assert.isTrue(s.model.open)
      assert.include(s.model.error, 'does not exist')
    }),
  )

  it.effect('Clone a repository…: the new-thread chip offers it beside Browse, and a pasted URL offers to clone it, beside the latest project', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: '' })
      const known = {
        path: `${home}/dev/acme-app`,
        name: 'acme-app',
        addedAt: 1,
        lastUsedAt: 1,
        threads: 0,
        position: null,
        image: null,
        imageSource: null,
        pinnedAt: null,
        archivedAt: null,
      }
      s.resolve(LoadProjects, PickerMessage.Loaded({ projects: [known], server: '', home, icons: {} }))
      s.send(PickerMessage.Toggled({ open: true }))
        .expectExact(LoadProjects.make({ host: '' }))
        .resolve(LoadProjects, PickerMessage.Loaded({ projects: [known], server: '', home, icons: {} }))
      s.send(PickerMessage.Picked({ value: 'clone' })).emitted(ProjectPickerEvents.RequestedClone({ source: '', parent: '~/dev' }))
      assert.isFalse(s.model.open)
      s.send(PickerMessage.Toggled({ open: true }))
        .expectExact(LoadProjects.make({ host: '' }))
        .resolve(LoadProjects, PickerMessage.Loaded({ projects: [known], server: '', home, icons: {} }))
      s.send(PickerMessage.Typed({ value: 'https://github.com/effect-ts/effect' }))
      s.send(PickerMessage.Picked({ value: 'clone' })).emitted(
        ProjectPickerEvents.RequestedClone({ source: 'https://github.com/effect-ts/effect', parent: '~/dev' }),
      )
    }),
  )

  const knownProject = (name: string, image: string | null = null) => ({
    path: `${home}/dev/${name}`,
    name,
    addedAt: 1,
    lastUsedAt: 1,
    threads: 0,
    position: null,
    image,
    imageSource: image === null ? null : ('set' as const),
    pinnedAt: null,
    archivedAt: null,
  })

  const openedNewPage = (
    s: HtmlScene.Steps<typeof ProjectPickerNoDeps>,
    projects: ReadonlyArray<ReturnType<typeof knownProject>>,
    options: { readonly server?: string; readonly icons?: Readonly<Record<string, string | null>> } = {},
  ) => {
    const loaded = PickerMessage.Loaded({
      projects: [...projects],
      server: options.server ?? '',
      home,
      icons: options.icons ?? {},
    })
    s.resolve(LoadProjects, loaded)
    s.childEmit(Combobox, 'project-picker', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))
    s.resolve(LoadProjects, loaded)
    return s
  }

  it.effect('threads.projectTiles off: the New page picker keeps its rows', () =>
    Effect.gen(function* () {
      const app = knownProject('acme-app')
      const s = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: '' })
      assert.include(s.subscriptions, 'project-tiles', 'read before the picker opens, so its rows never flash first')
      openedNewPage(s, [app])
      s.subscription('project-tiles', PickerMessage.LoadedProjectTiles({ projectTiles: false }))
      s.expect(Locator.attr('data-folder-option', `pick:${app.path}`)).toExist()
      s.expect(Locator.attr('data-project-tile')).toBeAbsent()
    }),
  )

  it.effect('threads.projectTiles on: recent projects are large picture tiles and the other choices stay rows in order', () =>
    Effect.gen(function* () {
      const app = knownProject('acme-app')
      const lib = knownProject('lib')
      const icon = 'data:image/png;base64,AA=='
      const s = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: '' })
      openedNewPage(s, [app, lib], { server: `${home}/srv`, icons: { [app.path]: icon } })
      s.subscription('project-tiles', PickerMessage.LoadedProjectTiles({ projectTiles: true }))
      s.expect(Locator.attr('data-project-tile')).toHaveCount(2)
      s.expect(Locator.attr('data-project-tile', app.path)).toExist()
      s.expect(Locator.attr('data-project-tile', app.path)).toHaveAttribute('aria-selected', 'false')
      s.expect(Locator.inside(Locator.attr('data-project-tile', app.path), Locator.attr('data-project-mark', 'icon'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-project-tile', app.path), Locator.tag('img'))).toHaveAttribute('src', icon)
      s.expect(Locator.attr('data-project-tile', lib.path)).toHaveText(/lib/u)
      s.expect(Locator.inside(Locator.attr('data-project-tile', lib.path), Locator.attr('data-project-mark', 'badge'))).toExist()
      // No folder, the server's folder, Browse and Clone stay rows, in today's order around the tiles.
      s.expect(Locator.attr('data-folder-option', 'none')).toExist()
      s.expect(Locator.attr('data-folder-option', `pick:${home}/srv`)).toExist()
      s.expect(Locator.attr('data-folder-option', `open:${home}`)).toExist()
      s.expect(Locator.attr('data-folder-option', 'clone')).toExist()
      s.expect(Locator.attr('data-project-tile', `${home}/srv`)).toBeAbsent()
    }),
  )

  it.effect('threads.projectTiles on: the chosen project’s tile is marked aria-selected', () =>
    Effect.gen(function* () {
      const app = knownProject('acme-app')
      const lib = knownProject('lib')
      const s = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: app.path, threadId: '' })
      openedNewPage(s, [app, lib])
      s.subscription('project-tiles', PickerMessage.LoadedProjectTiles({ projectTiles: true }))
      s.expect(Locator.attr('data-project-tile', app.path)).toHaveAttribute('aria-selected', 'true')
      s.expect(Locator.attr('data-project-tile', lib.path)).toHaveAttribute('aria-selected', 'false')
    }),
  )

  it.effect('threads.projectTiles on: picking a tile emits Chose with its path', () =>
    Effect.gen(function* () {
      const app = knownProject('acme-app')
      const s = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: '' })
      openedNewPage(s, [app])
      s.subscription('project-tiles', PickerMessage.LoadedProjectTiles({ projectTiles: true }))
      s.expect(Locator.attr('data-project-tile', app.path)).toHaveAttribute('data-folder-option', `pick:${app.path}`)
      s.childEmit(Combobox, 'project-picker', ComboboxEvents.Picked({ value: `pick:${app.path}`, reason: 'item-press' })).emitted(
        ProjectPickerEvents.Chose({ project: app.path }),
      )
    }),
  )

  it.effect('threads.projectTiles on: typing a search returns to rows', () =>
    Effect.gen(function* () {
      const app = knownProject('acme-app')
      const lib = knownProject('lib')
      const s = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: '' })
      openedNewPage(s, [app, lib])
      s.subscription('project-tiles', PickerMessage.LoadedProjectTiles({ projectTiles: true }))
      s.expect(Locator.attr('data-project-tile')).toHaveCount(2)
      s.childEmit(Combobox, 'project-picker', ComboboxEvents.RequestedInputValue({ inputValue: 'acme', reason: 'input-change' }))
      s.resolve(BrowseFolders, PickerMessage.Browsed({ query: 'acme', result: null, error: '' }))
      s.expect(Locator.attr('data-project-tile')).toBeAbsent()
      s.expect(Locator.attr('data-folder-option', `pick:${app.path}`)).toExist()
      s.expect(Locator.attr('data-folder-option', `pick:${lib.path}`)).toBeAbsent()
    }),
  )

  it.effect('threads.projectTiles on: two projects of the same name keep their tell-apart suffix', () =>
    Effect.gen(function* () {
      const left = { ...knownProject('app'), path: `${home}/dev/left/app` }
      const right = { ...knownProject('app'), path: `${home}/dev/right/app` }
      const s = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: '' })
      openedNewPage(s, [left, right])
      s.subscription('project-tiles', PickerMessage.LoadedProjectTiles({ projectTiles: true }))
      s.expect(Locator.attr('data-project-tile', left.path)).toHaveText(/app · left/u)
      s.expect(Locator.attr('data-project-tile', right.path)).toHaveText(/app · right/u)
    }),
  )

  it.effect('threads.projectTiles: add mode and a thread’s folder picker are unaffected', () =>
    Effect.gen(function* () {
      const app = knownProject('acme-app')
      const add = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'add-project', mode: 'add', project: '', threadId: '' })
      add.childEmit(Combobox, 'project-picker', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))
      add.resolve(LoadProjects, PickerMessage.Loaded({ projects: [app], server: '', home, icons: {} }))
      assert.notInclude(add.subscriptions, 'project-tiles')
      add.expect(Locator.attr('data-project-tile')).toBeAbsent()
      add.expect(Locator.attr('data-folder-option', `pick:${app.path}`)).toExist()

      const thread = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: 't1' })
      thread.resolve(LoadThread, PickerMessage.LoadedThread({ project: null }))
      assert.notInclude(thread.subscriptions, 'project-tiles')
    }),
  )
})
