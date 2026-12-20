import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Combobox, ComboboxEvents } from '@effect/ui-kit'
import { Effect } from 'effect'
import { AddProject, BrowseFolders, LoadProjects, PickerMessage, ProjectPickerEvents, ProjectPickerNoDeps } from '../src/ui/project-picker.ts'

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
      const known = { path: `${home}/dev/acme-app`, name: 'acme-app', addedAt: 1, lastUsedAt: 1, threads: 0, position: null, image: null, imageSource: null }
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
      const known = { path: `${home}/dev/acme-app`, name: 'acme-app', addedAt: 1, lastUsedAt: 1, threads: 0, position: null, image: null, imageSource: null }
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
})
