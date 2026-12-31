// @vitest-environment happy-dom
import { Component, Subscription } from '@effect/ui'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { Effect } from 'effect'
import { afterEach } from 'vitest'
import type { Thread } from '../src/contracts.ts'
import type { FolderPlacement, ThreadFolder } from '../src/folder-rules.ts'
import { FolderCommands } from '../src/ui/folder-commands.ts'
import { RememberListFolds } from '../src/ui/list-folds.ts'
import { LoadThreadsPage, ReadClock, RowPrefetch, SelectRenameTitle, ThreadListMessage, ThreadListNoDeps } from '../src/ui/thread-list.ts'

/** The thread list grouped by the person's folders: its headers, its menus, its drops and what each one runs. */

const thread = (id: string, updatedAt: number): Thread => ({
  id,
  title: id,
  project: null,
  createdBy: { id: 'web-dev', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const folder = (id: string, name: string, parent: string | null = null, path = name): ThreadFolder => ({ id, name, parent, path, threads: 0 })
const work = folder('f1', 'Work')
const client = folder('f2', 'Client', 'f1', 'Work / Client')
const home = folder('f3', 'Home')
const placements: ReadonlyArray<FolderPlacement> = [{ thread: 'a', folder: 'f2', archived: false }]

const served = ['threads.folders.list', 'threads.folders.create', 'threads.folders.place']

beforeEach(() => {
  window.history.replaceState(null, '', '/')
  pageOperations.provide(new Set(served))
})
afterEach(() => pageOperations.provide(null))

const scene = (options: { readonly folders?: ReadonlyArray<ThreadFolder>; readonly search?: string; readonly read?: boolean } = {}) =>
  Effect.gen(function* () {
    window.history.replaceState(null, '', options.search ?? '/?p.threads.group=folder')
    const laid = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
    laid.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('a', 5_000), thread('b', 4_000)], next: null, append: false, empty: [] }))
    laid.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    laid.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    if (options.read !== false)
      laid.subscription(Subscription.keyOf('folders', 0), ThreadListMessage.ReceivedFolders({ folders: options.folders ?? [home, work, client], placements }))

    return laid
  })

const head = (id: string) => Locator.attr('data-folder', id)
/** A folder's header row: the place that takes a drop, and the button that folds it and is carried. */
const place = (id: string) => Locator.inside(head(id), Locator.attr('data-part', 'folder-head'))
const header = (id: string) => Locator.attr('id', `folder-${id}`)
const nameField = (id: string) => Locator.attr('id', `rename-folder-${id}`)
const rowType = 'application/x-notrecode-thread'
const folderType = 'application/x-notrecode-thread-folder'
const written = ThreadListMessage.FoldersWritten({ error: '' })

describe('the thread list grouped by folder', () => {
  it.effect('draws each folder with its own threads, and the rest under No folder', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      for (const id of ['f1', 'f2', 'f3', 'none']) s.expect(head(id)).toExist()
      s.expect(Locator.inside(head('f2'), Locator.attr('data-thread', 'a'))).toExist()
      s.expect(Locator.inside(head('none'), Locator.attr('data-thread', 'b'))).toExist()
      s.expect(Locator.inside(head('f1'), Locator.attr('data-thread', 'a'))).toBeAbsent()
    }),
  )

  it.effect('waits for the folders before it draws, so no thread stands under No folder and then jumps', () =>
    Effect.gen(function* () {
      const s = yield* scene({ read: false })
      s.expect(head('none')).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'a')).toBeAbsent()
      s.expect(Locator.attr('id', 'new-folder')).toBeAbsent()
    }),
  )

  it.effect('a folded folder hides what is in it, folders included, and counts it', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.click(header('f1')).resolve(RememberListFolds, Component.noop)
      s.expect(header('f1')).toHaveAttribute('aria-expanded', 'false')
      s.expect(head('f2')).toBeAbsent()
      s.expect(Locator.inside(head('f1'), Locator.attr('data-part', 'folder-count'))).toHaveText('1')
    }),
  )

  it.effect('a row dropped on a folder moves there at once, and on No folder back out', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.fire(Locator.attr('data-thread', 'b'), 'dragstart')
      s.expect(place('f3')).toHaveAttribute('data-drop', 'true')
      // It stands under No folder already: that header takes nothing.
      s.expect(place('none')).toHaveAttribute('data-drop', 'false')
      s.drop(place('f3'), { data: { [rowType]: 'b' } })
      s.expect(Locator.inside(head('f3'), Locator.attr('data-thread', 'b'))).toExist()
      s.expectExact(FolderCommands.place.make({ threadId: 'b', folder: 'f3' }))
      s.resolve(FolderCommands.place, written)

      s.fire(Locator.attr('data-thread', 'a'), 'dragstart')
      s.expect(header('none')).toHaveText(/Move to top level/)
      s.drop(place('none'), { data: { [rowType]: 'a' } })
      s.expectExact(FolderCommands.place.make({ threadId: 'a', folder: null }))
      s.resolve(FolderCommands.place, written)
    }),
  )

  it.effect('a folder is carried into another with all it holds, never into itself or what is inside it', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.fire(header('f1'), 'dragstart')
      for (const id of ['f1', 'f2']) s.expect(place(id)).toHaveAttribute('data-drop', 'false')
      s.drop(place('f3'), { data: { [folderType]: 'f1' } })
      s.expectExact(FolderCommands.move.make({ folder: 'f1', parent: 'f3' }))
      s.resolve(FolderCommands.move, written)
      s.expect(head('f1')).toHaveAttribute('style', /--folder-depth: ?1/)
    }),
  )

  it.effect('New folder makes one with a free name and opens it for its name', () =>
    Effect.gen(function* () {
      const s = yield* scene({ folders: [folder('f9', 'New folder')] })
      s.click(Locator.attr('id', 'new-folder'))
      s.expectExact(FolderCommands.create.make({ name: 'New folder 2', parent: null, threadId: '' }))
      const made = folder('f10', 'New folder 2')
      s.resolve(FolderCommands.create, ThreadListMessage.FolderMade({ folder: made, threadId: '' }))
      s.mounted(SelectRenameTitle)
      s.expect(nameField('f10')).toHaveValue('New folder 2')
      // An empty name is refused where it is typed, and the field stays.
      s.type(nameField('f10'), ' ')
      s.keydown(nameField('f10'), 'Enter')
      s.expect(Locator.attr('id', 'rename-folder-empty-f10')).toHaveText('A folder needs a name.')
      s.type(nameField('f10'), 'Launch')
      s.keydown(nameField('f10'), 'Enter')
      s.expect(nameField('f10')).toBeAbsent()
      s.expect(header('f10')).toHaveText(/Launch/)
      s.expectHas(FolderCommands.rename.make({ folder: 'f10', name: 'Launch' }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.resolve(FolderCommands.rename, written)
    }),
  )

  it.effect('New folder… on a row groups the list by folder and puts the row in it', () =>
    Effect.gen(function* () {
      const s = yield* scene({ search: '/', read: false })
      s.click(Locator.attr('data-row-actions', 'b'))
      s.subscription(Subscription.keyOf('folders', 0), ThreadListMessage.ReceivedFolders({ folders: [work], placements: [] }))
      s.expect(Locator.attr('data-row-menu-item', 'folder:f1')).toHaveText(/Work/)
      s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'new-folder' }))
      s.expectExact(FolderCommands.create.make({ name: 'New folder', parent: null, threadId: 'b' }))
      s.resolve(FolderCommands.create, ThreadListMessage.FolderMade({ folder: folder('f4', 'New folder'), threadId: 'b' }))
      s.mounted(SelectRenameTitle)
      s.expect(Locator.inside(head('f4'), Locator.attr('data-thread', 'b'))).toExist()
      assert.include(globalThis.location.search, 'group=folder')
    }),
  )

  it.effect('a folder’s + starts a thread that goes into it', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.click(Locator.attr('data-folder-new', 'f2')).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: { folder: 'f2' } }))
    }),
  )

  it.effect('a refused write says why and reads the folders again', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.click(Locator.attr('data-row-actions', 'b'))
      s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'folder:f3' }))
      s.expectExact(FolderCommands.place.make({ threadId: 'b', folder: 'f3' }))
      s.resolve(FolderCommands.place, ThreadListMessage.FoldersWritten({ error: 'No folder f3.' }))
      s.subscription(Subscription.keyOf('folders', 1), ThreadListMessage.ReceivedFolders({ folders: [work, client], placements }))
      s.expect(Locator.inside(head('none'), Locator.attr('data-thread', 'b'))).toExist()
      s.expect(HtmlLocator.role('alert')).toHaveText(/No folder f3/)
    }),
  )

  it.effect('the folder menu renames, moves and deletes, and offers no place the folder cannot go', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      const item = (value: string) => Locator.attr('data-folder-menu-item', value)
      const pick = (id: string, value: string) => {
        s.click(Locator.attr('data-folder-actions', id))
        s.childEmit(Menu, 'folder-menu', MenuEvents.Picked({ value }))
      }
      s.click(Locator.attr('data-folder-actions', 'f2'))
      for (const value of ['inside', 'rename', 'move', 'delete', 'folder:f3', 'folder:']) s.expect(item(value)).toExist()
      for (const value of ['folder:f1', 'folder:f2']) s.expect(item(value)).toBeAbsent()
      s.childEmit(Menu, 'folder-menu', MenuEvents.Picked({ value: 'folder:' }))
      s.expectExact(FolderCommands.move.make({ folder: 'f2', parent: null }))
      s.resolve(FolderCommands.move, written)

      pick('f3', 'rename')
      s.mounted(SelectRenameTitle)
      s.expect(nameField('f3')).toHaveValue('Home')
      s.keydown(nameField('f3'), 'Escape').resolve(HtmlCommand.Focus, { found: true })
      s.expect(header('f3')).toHaveText(/Home/)

      pick('f3', 'delete')
      s.expectExact(FolderCommands.remove.make({ folder: 'f3', into: '' }))
      s.resolve(FolderCommands.remove, written)
    }),
  )

  it.effect('a server without folders offers none', () =>
    Effect.gen(function* () {
      pageOperations.provide(new Set())
      const s = yield* scene({ read: false, search: '/' })
      s.expect(Locator.attr('data-list-option', 'group:folder')).toBeAbsent()
      s.expect(Locator.attr('id', 'new-folder')).toBeAbsent()
    }),
  )
})
