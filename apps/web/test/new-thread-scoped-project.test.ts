// @vitest-environment happy-dom
import { assert, afterEach, describe, it } from '@effect/vitest'
import { scopedProjectAttribute } from '@notrecode/web-plugin/page-focus'
import { ThreadViewMessage } from '@notrecode/threads/web/thread-view-part'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { ShellRead } from '../src/web/shell/shell-read.ts'
import { bootModel, commandMessages, shellUpdate } from './fixtures/shell-root.ts'

/**
 * Views-and-projects VP24: a new thread opened while the bubbles scope one project opens on that project's folder (the
 * folder chip, and with it the project's own start default), by every path that opens a new-thread tab. All, scope off, a
 * thread that exists and a folder the person chose themselves are left as they were.
 */
const update = shellUpdate()
const app = '/home/me/app'
const lib = '/home/me/lib'

const scope = (project: string | undefined) => {
  if (project === undefined) document.documentElement.removeAttribute(scopedProjectAttribute)
  else document.documentElement.setAttribute(scopedProjectAttribute, project)
}
afterEach(() => scope(undefined))

/** Runs a message and the thread switch it asks for, as the page does in one update. */
const send = (model: ShellModel, message: ShellMessage): ShellModel => update.update(model, message).model
const open = (model: ShellModel, threadId: string): ShellModel =>
  send(model, ShellMessage.PaletteRan({ action: { _tag: 'SwitchThread', threadId, title: threadId } }))
/** The layout's opening, then the sync the page's subscription runs once the panels changed. */
const settle = (model: ShellModel): ShellModel => send(model, ShellMessage.SyncedThreadPanels())
const press = (model: ShellModel): ShellModel => send(model, ShellMessage.PaletteRan({ action: { _tag: 'NewThread' } }))
const focused = (model: ShellModel) => ShellRead.focusedPanel(model.panels.layout)
const folderOf = (model: ShellModel): string => model.threads[focused(model)?.id ?? '']?.threadView.project ?? 'none'
const newTab = (model: ShellModel): ShellModel => {
  // A tab on a real thread first, so New thread opens a tab of its own beside it.
  const onThread = open(model, 't1')
  return press(onThread)
}

describe('a new thread starts on the project the bubbles chose (VP24)', () => {
  it('opens its tab on the chosen project, its folder chip and its panel params', () => {
    scope(app)
    const model = newTab(bootModel())
    assert.strictEqual(focused(model)?.params['project'], app)
    assert.strictEqual(folderOf(model), app)
  })

  it('page.tab.new and page.thread.new with a group open there too', () => {
    scope(app)
    const model = bootModel()
    const group = Object.keys(model.panels.layout.groups)[0] ?? ''
    let next = model
    for (const message of commandMessages('thread.new', next, { group })) next = send(next, message)
    next = settle(next)
    assert.strictEqual(focused(next)?.params['project'], app)
  })

  it('reuses the open new-thread page and starts it on the chosen project when New thread is pressed', () => {
    const model = settle(bootModel())
    assert.strictEqual(folderOf(model), '')
    scope(app)
    assert.strictEqual(folderOf(press(model)), app)
  })

  it('leaves All and a page without scope on today’s start', () => {
    scope('')
    assert.strictEqual(folderOf(newTab(bootModel())), '')
    scope(undefined)
    const off = newTab(bootModel())
    assert.strictEqual(folderOf(off), '')
    assert.isUndefined(focused(off)?.params['project'])
  })

  it('keeps a project the opener names, and a thread that exists keeps its own', () => {
    scope(app)
    const named = bootModel()
    let next = named
    for (const message of commandMessages('thread.new', next, { project: lib })) next = send(next, message)
    next = settle(next)
    assert.strictEqual(folderOf(next), lib)
    const existing = open(bootModel(), 't1')
    assert.isUndefined(focused(existing)?.params['project'])
    assert.strictEqual(focused(existing)?.params['threadId'], 't1')
  })

  it('gives two new-thread tabs their own folder, and the person’s own choice sticks', () => {
    scope(app)
    const first = newTab(bootModel())
    const firstPanel = focused(first)?.id ?? ''
    // A second new-thread tab in the same group, once another project is chosen: the first keeps its own.
    scope(lib)
    const group = Object.keys(first.panels.layout.groups)[0] ?? ''
    let second = first
    for (const message of commandMessages('thread.new', second, { group })) second = send(second, message)
    second = settle(second)
    const secondPanel = focused(second)?.id ?? ''
    assert.notStrictEqual(firstPanel, secondPanel)
    assert.strictEqual(second.threads[firstPanel]?.threadView.project, app)
    assert.strictEqual(second.threads[secondPanel]?.threadView.project, lib)
    // The person picks another folder in the second tab: a later sync of the panels leaves it.
    const chosen = send(
      second,
      ShellMessage.GotThreadsMessage({
        key: secondPanel,
        message: { _tag: 'GotThreadViewMessage', message: ThreadViewMessage.ChoseFolder({ project: '/elsewhere' }) },
      }),
    )
    const synced = settle(chosen)
    assert.strictEqual(synced.threads[secondPanel]?.threadView.project, '/elsewhere')
    assert.strictEqual(synced.threads[firstPanel]?.threadView.project, app)
  })
})
