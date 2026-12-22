// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { defaultQuickActions } from '../src/web/shell/quick-actions.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { pageActions, shellActions, type PaletteQuery } from '../src/web/shell-actions.ts'
import { bootModel } from './fixtures/shell-root.ts'
import { PaletteRows, rowActionsPage } from '../src/web/views/palette-rows.ts'
import { QuickActionBinding } from '../src/web/views/quick-action-binding.ts'

/**
 * Binding a palette command to a phone quick action from the palette: which command rows can be bound (their input asks
 * no required field), the "Add to quick actions" row action they offer, and what `page.quickactions.add` answers for
 * an action already bound, fewer than four bound, or four bound.
 */

const context: PaletteQuery = {
  query: '',
  threadId: '',
  followedThreadId: '',
  runId: '',
  busy: false,
  runFailed: false,
  pendingApproval: null,
  composerOpen: false,
  canSend: false,
  canAttach: false,
  enabledPlugins: [],
  pluginsLoaded: false,
  boundQuickActions: 3,
}

const withBound = (bound: ReadonlyArray<string>): ShellModel => {
  const model = bootModel()
  return { ...model, quickActions: { ...model.quickActions, bound, last: bound[0] ?? 'new-thread' } }
}

const add = (model: ShellModel, command: string) => {
  const action = shellActions.find(candidate => candidate.name === 'quickactions.add')
  return action?.run({ m: ShellMessage, model, correlationId: '', input: { command } })
}

describe('binding palette commands to the phone quick actions', () => {
  it('bounds only an input that asks no required field', () => {
    assert.isTrue(QuickActionBinding.bindableInputOf(Schema.Struct({})))
    assert.isTrue(QuickActionBinding.bindableInputOf(Schema.Struct({ group: Schema.optionalKey(Schema.String), draft: Schema.optionalKey(Schema.String) })))
    assert.isFalse(QuickActionBinding.bindableInputOf(Schema.Struct({ threadId: Schema.String })))
    assert.isFalse(
      QuickActionBinding.bindableInputOf(Schema.Struct({ kind: Schema.String, params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)) })),
    )
  })

  it('offers Add to quick actions on every bindable command row, never on one that asks for input', () => {
    const rows = PaletteRows.rows({ query: '', context, actions: pageActions() })
    const fresh = rows.find(row => row.key === 'action:thread.new')
    assert.deepEqual(fresh?.actions, [QuickActionBinding.addToQuickActions('thread.new', 3)])
    assert.deepEqual(fresh?.actions?.[0], {
      key: 'quickactions.add',
      label: 'Add to quick actions',
      icon: 'plus',
      hint: '3 of 4',
      command: { id: 'page.quickactions.add', input: { command: 'page.thread.new' } },
    })
    // `tab.layout` takes a required `action`: its row runs nothing with `{}`, so it cannot be bound.
    const asked = PaletteRows.rows({ query: 'another in a tab', context, actions: pageActions() }).find(row => row.key === 'action:tab.layout:openCopy')
    assert.isDefined(asked)
    assert.isUndefined(asked?.actions)
    // A page's way-in row opens the page rather than running its action, so it offers no row action either.
    const themePage = rows.find(row => row.key === 'action:theme.choose:page:pick')
    assert.isDefined(themePage)
    assert.isUndefined(themePage?.actions)
  })

  it('lists Add to quick actions as the row action page of a bindable command, running page.quickactions.add with its id', () => {
    const fresh = PaletteRows.rows({ query: '', context, actions: pageActions() }).find(row => row.key === 'action:thread.new')
    const page = PaletteRows.rows({
      query: '',
      context,
      actions: pageActions(),
      scope: rowActionsPage,
      rowActions: fresh?.actions ?? [],
    })
    assert.deepEqual(
      page.map(row => [row.key, row.label, row.action]),
      [['row-action:quickactions.add', 'Add to quick actions', { _tag: 'Page', name: 'quickactions.add', input: { command: 'page.thread.new' } }]],
    )
    assert.strictEqual(page[0]?.hint, '3 of 4', 'the row says how many quick action slots are taken before it is pressed')
    assert.isTrue(page[0]?.bareIcon === true, 'a row action glyph sits bare in the icon column')
  })

  it('answers already bound with a notice, appends under four, and asks which slot gives way at four', () => {
    const already = add(withBound(defaultQuickActions), 'new-thread')
    assert.deepEqual(already, [ShellMessage.NoticedQuickAction({ message: 'Already a quick action' })])

    const appended = add(withBound(['new-thread', 'search']), 'inbox')
    assert.deepEqual(appended, [
      ShellMessage.AddedQuickAction({ bound: ['new-thread', 'search', 'inbox'] }),
      ShellMessage.NoticedQuickAction({ message: 'Added to quick actions' }),
    ])

    const full = add(withBound(defaultQuickActions), 'threads')
    assert.deepEqual(full, [ShellMessage.AskedQuickActionReplace({ command: 'threads' })])

    // The palette's New thread is the built-in New thread: bound once, never as both.
    const alias = add(withBound(defaultQuickActions), 'page.thread.new')
    assert.deepEqual(alias, [ShellMessage.NoticedQuickAction({ message: 'Already a quick action' })])
    const aliasAdded = add(withBound(['search']), 'page.settings.open')
    assert.deepEqual(aliasAdded, [
      ShellMessage.AddedQuickAction({ bound: ['search', 'settings'] }),
      ShellMessage.NoticedQuickAction({ message: 'Added to quick actions' }),
    ])

    const builtin = add(withBound(['new-thread']), 'threads')
    assert.deepEqual(builtin, [
      ShellMessage.AddedQuickAction({ bound: ['new-thread', 'threads'] }),
      ShellMessage.NoticedQuickAction({ message: 'Added to quick actions' }),
    ])
  })

  it('refuses an id that is not a quick action, a command whose input asks for something, and one not on the page', () => {
    assert.isString(add(bootModel(), 'nope'))
    assert.isString(add(bootModel(), 'page.tab.layout'))
    assert.isString(add(bootModel(), 'page.no.such.command'))
    const paletteless = shellActions.find(action => action.name === 'quickactions.add')
    assert.isDefined(paletteless?.paletteless)
  })
})
