// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { bootModel, commandMessages, shellUpdate } from './fixtures/shell-root.ts'

/**
 * `page.layout.reload` (views-and-projects V4): the seam a plugin that changes which layout this device reads (the views
 * plugin's switch) uses to have the page show it. The shell names no view: with an operation it saves the arrangement
 * shown first, runs it, then reloads; without one it only reloads, and never writes this arrangement anywhere.
 */

const argsOf = (command: { readonly name: string } | undefined) => (command !== undefined && 'args' in command ? command.args : undefined)

describe('page.layout.reload', () => {
  it('is a page command that names the operation to run around the reload', () => {
    assert.deepStrictEqual(commandMessages('layout.reload', bootModel(), { operation: 'views.switch', input: { id: 'review' } }), [
      ShellMessage.ReloadedLayout({ operation: 'views.switch', input: { id: 'review' } }),
    ])
    assert.deepStrictEqual(commandMessages('layout.reload'), [ShellMessage.ReloadedLayout({ operation: null, input: {} })])
  })

  it('saves an arrangement changed on the page before a switch, and nothing on a plain reload', () => {
    const shell = shellUpdate()
    const booted = shell.init('').model
    const restored = shell.update(booted, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: null, notice: '' }) })).model
    const changed = shell.update(restored, ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'usage', params: {} }) })).model
    assert.isAbove(changed.panels.revision, changed.panels.saved, 'the change waits for its save')

    const switched = shell.update(changed, ShellMessage.ReloadedLayout({ operation: 'views.switch', input: { id: 'review' } }))
    const reload = argsOf(switched.commands.find(command => command.name === 'ReloadLayout'))
    assert.deepInclude(reload, { operation: 'views.switch', input: { id: 'review' } })
    const leave = typeof reload === 'object' && reload !== null && 'leave' in reload ? reload.leave : null
    assert.isNotNull(leave, 'the view left keeps what was arranged in it')
    assert.include(JSON.stringify(leave), '"usage"')

    const plain = shell.update(changed, ShellMessage.ReloadedLayout({ operation: null, input: {} }))
    assert.deepInclude(argsOf(plain.commands.find(command => command.name === 'ReloadLayout')), { leave: null, operation: null })
  })
})
