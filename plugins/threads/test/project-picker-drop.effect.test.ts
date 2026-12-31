// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { afterEach, assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { scopedProjectAttribute } from '@notrecode/web-plugin/page-focus'
import { projectDragData, projectDragType, projectTargetAttribute } from '@notrecode/web-plugin/project-drag'
import { LoadProjects, LoadThread, PickerMessage, ProjectPickerEvents, ProjectPickerNoDeps } from '../src/ui/project-picker.ts'
import { LoadThreadsPage, ReadClock, RowPrefetch, ThreadListMessage, ThreadListNoDeps } from '../src/ui/thread-list.ts'
import type { Thread } from '../src/contracts.ts'

/**
 * C2, first foreign source and target: the thread list's project header drags its project under the shared contract,
 * and ProjectPicker in choose mode takes a dropped known project like a pick. Add mode and threads that exist take no
 * drop: a drop there has no meaning the picker could carry out.
 */

const home = '/h'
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

const root = () => document.documentElement

interface DragOptions {
  readonly data?: Readonly<Record<string, string>>
  readonly effectAllowed?: string
  readonly accepts?: ReadonlyArray<string>
  readonly dropEffect?: string
}

/** What a view node carries for its drag and drop handlers (the scene's node type leaves these options untyped). */
const eventOptionsOf = (node: Locator.Node | undefined) => {
  // SAFETY: a scene's matched node is the rendered view element, which stores handler options under `eventOptions`.
  return (node as { readonly eventOptions?: Readonly<Record<string, DragOptions>> } | undefined)?.eventOptions
}

afterEach(() => {
  root().removeAttribute(scopedProjectAttribute)
  globalThis.history.replaceState(null, '', '/')
})

describe('ProjectPicker as a project drop target', () => {
  it.effect('choose mode: the chip accepts the shared drop and a dropped known project is chosen', () =>
    Effect.gen(function* () {
      const project = known('acme-app')
      const s = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: '' })
      s.resolve(LoadProjects, PickerMessage.Loaded({ projects: [project], server: '', home, icons: {} }))
      const trigger = Locator.attr('data-project-chip', '')
      s.expect(trigger).toHaveAttribute(projectTargetAttribute, 'choose')
      const drop = eventOptionsOf(s.current.get(trigger))?.drop
      assert.deepStrictEqual(drop?.accepts, [projectDragType])
      assert.strictEqual(drop?.dropEffect, 'copy')
      s.drop(trigger, { data: projectDragData({ paths: [project.path] }) }).emitted(ProjectPickerEvents.Chose({ project: project.path }))
    }),
  )

  it.effect('choose mode: a dropped path no project names is skipped silently', () =>
    Effect.gen(function* () {
      const project = known('acme-app')
      const s = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: '' })
      s.resolve(LoadProjects, PickerMessage.Loaded({ projects: [project], server: '', home, icons: {} }))
      const trigger = Locator.attr('data-project-chip', '')
      s.drop(trigger, { data: projectDragData({ paths: ['/nowhere'] }) }).expectIgnored()
    }),
  )

  it.effect('add mode and a thread that exists take no drop', () =>
    Effect.gen(function* () {
      const add = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'add-project', mode: 'add', project: '', threadId: '' })
      add.expect(Locator.attr('aria-label', 'Add project')).toExist()
      add.expect(Locator.attr(projectTargetAttribute)).toBeAbsent()
      assert.isUndefined(eventOptionsOf(add.current.get(Locator.attr('aria-label', 'Add project')))?.drop)

      const thread = yield* HtmlScene.make(ProjectPickerNoDeps, { id: 'thread-folder', mode: 'choose', project: '', threadId: 't1' })
      thread.resolve(LoadThread, PickerMessage.LoadedThread({ project: null }))
      thread.expect(Locator.attr('aria-label', 'Pick a folder for this thread')).toExist()
      thread.expect(Locator.attr(projectTargetAttribute)).toBeAbsent()
      assert.isUndefined(eventOptionsOf(thread.current.get(Locator.attr('aria-label', 'Pick a folder for this thread')))?.drop)
    }),
  )
})

describe('the thread list project header as a project drag source', () => {
  const thread = (id: string, project: string | null): Thread => ({
    id,
    title: id,
    project,
    createdBy: { id: 'web-dev', kind: 'human', installation: null },
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    forkedFrom: null,
    importedFrom: null,
  })

  it.effect('a project header drags its project under the shared contract; the no-project header does not drag', () =>
    Effect.gen(function* () {
      root().setAttribute(scopedProjectAttribute, '')
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' })).expectMount(RowPrefetch())
      s.expectHas(LoadThreadsPage.make({ append: false, rootsPerProject: true }))
      s.resolve(
        LoadThreadsPage,
        ThreadListMessage.ReceivedPage({ threads: [thread('a', '/home/me/app'), thread('b', null)], next: null, append: false, empty: [] }),
      )
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      const dragstart = eventOptionsOf(s.current.get(Locator.attr('id', 'project-/home/me/app')))?.dragstart
      assert.deepStrictEqual(dragstart?.data, projectDragData({ paths: ['/home/me/app'] }))
      assert.strictEqual(dragstart?.effectAllowed, 'copyMove')
      assert.isUndefined(eventOptionsOf(s.current.get(Locator.attr('id', 'project-none')))?.dragstart, 'no-project header does not drag')
    }),
  )
})
