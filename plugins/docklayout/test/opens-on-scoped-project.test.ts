import { describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, type LayoutModel } from '../src/ui/model.ts'
import { makeLayoutPart } from '../src/ui/update.ts'
import { emptyDocument } from './ui-host.ts'

/**
 * Views-and-projects VP21: a kind that declares `project: 'opens'` opens on the project the page's bubbles chose
 * (`params.project`), as a thread view opens on the focused thread. All and scope off fill nothing; a kind that does not
 * declare it, a move of an open panel and an opener naming its own project are left alone; two panels keep their own.
 */

const setup = () => {
  const registry = createRegistry<IslandParams>()
  // As Workstreams declares itself: several panels, each its own project filter.
  registry.registerKind({
    id: 'work',
    title: 'Work',
    params: ['thread', 'item', 'project'],
    instanceKey: 'thread',
    narrowedBy: ['thread', 'item'],
    project: 'opens',
  })
  // As Secrets does: one panel, reopened on the chosen project.
  registry.registerKind({ id: 'secrets', title: 'Secrets', multiple: false, params: ['project'], project: 'opens' })
  // A view that follows the project live (Threads) and one that ignores it: neither takes a param.
  registry.registerKind({ id: 'threads', title: 'Threads', multiple: false, project: 'follows' })
  registry.registerKind({ id: 'usage', title: 'Usage', multiple: false })
  // As the shell's thread kind does (VP24): a tab with no thread is the new-thread page and opens on the project; a thread's
  // own tab, its `threadId` filled, keeps the thread's project.
  registry.registerKind({ id: 'thread', title: 'Thread', instanceKey: 'threadId', project: 'opens' })
  // The page's scoped project as the shell reads it from `data-scoped-project`: `undefined` is scope off, `''` All.
  let scoped: string | undefined
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument, scopedProject: () => scoped })
  let model: LayoutModel = { ...part.layoutInit().model, restored: true }
  const send = (message: LayoutMessage) => {
    model = part.layoutUpdate(model, message).model
    return model
  }
  const choose = (project: string | undefined) => {
    scoped = project
  }
  return { send, choose, current: () => model }
}

const paramsOf = (model: LayoutModel, kind: string) =>
  Object.values(model.layout.panels)
    .filter(panel => panel.kind === kind)
    .map(panel => panel.params)

describe('a view that opens on the chosen project (VP21)', () => {
  it('opens filtered on the project the bubbles chose, each new panel with its own params', () => {
    const { send, choose, current } = setup()
    choose('/home/me/app')
    send(LayoutMessage.OpenedPanel({ kind: 'work', params: {} }))
    expect(paramsOf(current(), 'work')).toEqual([{ project: '/home/me/app' }])
    // Another project chosen, another panel: the first keeps its own.
    choose('/home/me/lib')
    send(LayoutMessage.OpenedPanel({ kind: 'work', params: {} }))
    expect(paramsOf(current(), 'work')).toEqual([{ project: '/home/me/app' }, { project: '/home/me/lib' }])
  })

  it('leaves the filter off for All and while scope is off (the plugin off, or a layout without scope)', () => {
    const { send, choose, current } = setup()
    send(LayoutMessage.OpenedPanel({ kind: 'work', params: {} }))
    choose('')
    send(LayoutMessage.OpenedPanel({ kind: 'work', params: {} }))
    expect(paramsOf(current(), 'work')).toEqual([{}, {}])
  })

  it('fills only a kind that declares it, and never over the opener’s own project', () => {
    const { send, choose, current } = setup()
    choose('/home/me/app')
    send(LayoutMessage.OpenedPanel({ kind: 'threads', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'usage', params: {} }))
    send(LayoutMessage.OpenedPanel({ kind: 'work', params: { project: '' } }))
    expect(paramsOf(current(), 'threads')).toEqual([{}])
    expect(paramsOf(current(), 'usage')).toEqual([{}])
    expect(paramsOf(current(), 'work'), 'an opener naming every project keeps it').toEqual([{ project: '' }])
  })

  it('reopens a single panel on the newly chosen project, and a move keeps what the panel shows', () => {
    const { send, choose, current } = setup()
    choose('/home/me/app')
    send(LayoutMessage.OpenedPanel({ kind: 'secrets', params: {} }))
    choose('/home/me/lib')
    send(LayoutMessage.OpenedPanel({ kind: 'secrets', params: {} }))
    expect(paramsOf(current(), 'secrets')).toEqual([{ project: '/home/me/lib' }])
    // A Workstreams panel opened before any project was chosen, dragged to a sidebar once one is: it moves as it is.
    choose(undefined)
    send(LayoutMessage.OpenedPanel({ kind: 'work', params: { thread: 't1' } }))
    choose('/home/me/app')
    send(LayoutMessage.OpenedPanel({ kind: 'work', params: { thread: 't1' }, to: { _tag: 'Dock', side: 'left', index: 0 }, move: true }))
    const work = Object.values(current().layout.panels).find(panel => panel.kind === 'work')
    expect(work?.params).toEqual({ thread: 't1' })
    expect(Layouts.dockOf(current().layout, Layouts.groupOf(current().layout, work?.id ?? '')?.id ?? '')).toBe('left')
  })

  it('the rail icon shows the whole view: a panel left narrowed to a thread drops it and keeps its project', () => {
    const { send, current } = setup()
    const left = { _tag: 'Dock', side: 'left', index: 0 } as const
    send(LayoutMessage.OpenedPanel({ kind: 'work', params: { thread: 't1', item: 'i1', project: '/home/me/app' }, to: left }))
    const id = Object.values(current().layout.panels).find(panel => panel.kind === 'work')?.id ?? ''
    // Shown, its icon folds the sidebar, as before; folded, it opens the whole view.
    send(LayoutMessage.ClickedRail({ panel: id }))
    expect(paramsOf(current(), 'work')).toEqual([{ thread: 't1', item: 'i1', project: '/home/me/app' }])
    const turn = current().mounts[id]?.turn ?? 0
    send(LayoutMessage.ClickedRail({ panel: id }))
    expect(paramsOf(current(), 'work')).toEqual([{ project: '/home/me/app' }])
    expect(current().mounts[id]).toMatchObject({ asked: true, params: { project: '/home/me/app' }, turn: turn + 1 })
    expect(Layouts.docksOf(current().layout).left.collapsed).toBe(false)
  })

  it('the rail icon leaves the body of a view nothing narrows as it is', () => {
    const { send, current } = setup()
    const left = { _tag: 'Dock', side: 'left', index: 0 } as const
    send(LayoutMessage.OpenedPanel({ kind: 'work', params: { thread: '', project: '/home/me/app' }, to: left }))
    const id = Object.values(current().layout.panels).find(panel => panel.kind === 'work')?.id ?? ''
    const mount = current().mounts[id]
    send(LayoutMessage.ClickedRail({ panel: id }))
    send(LayoutMessage.ClickedRail({ panel: id }))
    expect(Layouts.docksOf(current().layout).left.collapsed).toBe(false)
    expect(current().mounts[id]).toEqual(mount)
  })

  it('opens the new-thread page on the project and leaves a thread’s own tab alone (VP24)', () => {
    const { send, choose, current } = setup()
    choose('/home/me/app')
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: '' } }))
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't1' } }))
    expect(paramsOf(current(), 'thread')).toEqual([{ threadId: '', project: '/home/me/app' }, { threadId: 't1' }])
  })
})
