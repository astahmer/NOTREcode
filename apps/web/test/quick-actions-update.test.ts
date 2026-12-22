// @vitest-environment happy-dom
import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { pageActions } from '../src/web/shell-actions.ts'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { defaultQuickActions, quickActionsUsedKey } from '../src/web/shell/quick-actions.ts'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'

/**
 * The shell's update for the phone corner button's quick actions: a pick runs the action and remembers it, the
 * setting's reads keep a bound action remembered and close the fan below two bound, and a single bound action has no
 * fan at all.
 */

const registry = createRegistry<ShellBodyRequirements>()
const shellActions = makeShellActions(Effect.succeed(pageActions))
const shell = makeShellUpdate({
  registry,
  shellActions,
  dialogs: makeDialogHost(),
})

/** The backlog plugin's New backlog item, as its UI metadata contributes it, with a page event in place of the board. */
const compose = {
  _tag: 'PageCommand' as const,
  plugin: 'backlog',
  id: 'page.backlog.compose' as const,
  title: 'New backlog item',
  description: 'Open the board with its composer.',
  input: PageCommands.input(Schema.Struct({})),
  authority: 'human' as const,
  run: { _tag: 'PageEvent' as const, event: 'notre:backlog.compose', input: {} },
}
const base = shell.init('').model
const withQuick = (quick: Partial<ShellModel['quickActions']>): ShellModel => ({
  ...base,
  quickActions: { ...base.quickActions, ...quick },
})

describe('phone quick actions in the shell update', () => {
  it('runs a picked search action, remembers it and closes the fan', () => {
    const model = withQuick({ bound: defaultQuickActions, last: 'new-thread', open: true, hovered: 1 })
    const ran = shell.update(model, ShellMessage.RanQuickAction({ action: 'search' }))
    assert.isTrue(ran.model.palette.open)
    assert.strictEqual(ran.model.paletteFocus, 'phone-nav-new')
    assert.strictEqual(ran.model.quickActions.last, 'search')
    assert.isFalse(ran.model.quickActions.open)
    assert.strictEqual(ran.model.quickActions.hovered, -1)
    assert.strictEqual(ran.commands[0]?.name, 'RememberQuickAction')
  })

  it('runs new-thread as PaletteRan NewThread does', () => {
    const model = withQuick({ bound: defaultQuickActions, last: 'new-thread', open: false, hovered: -1 })
    const ran = shell.update(model, ShellMessage.RanQuickAction({ action: 'new-thread' }))
    const direct = shell.update(model, ShellMessage.PaletteRan({ action: { _tag: 'NewThread' } }))
    assert.deepStrictEqual(ran.model, direct.model)
  })

  it('follows the setting: a bound action stays remembered, and one bound closes the fan', () => {
    const kept = shell.update(withQuick({ bound: defaultQuickActions, last: 'search' }), ShellMessage.ReceivedQuickActions({ bound: ['inbox', 'search'] }))
    assert.strictEqual(kept.model.quickActions.last, 'search')
    assert.deepStrictEqual(kept.model.quickActions.bound, ['inbox', 'search'])

    const model = withQuick({ bound: defaultQuickActions, last: 'search', open: true, hovered: 2 })
    const received = shell.update(model, ShellMessage.ReceivedQuickActions({ bound: ['inbox'] }))
    assert.strictEqual(received.model.quickActions.last, 'inbox')
    assert.isFalse(received.model.quickActions.open)
    assert.strictEqual(received.model.quickActions.hovered, -1)
  })

  it('opens the fan only with two or more bound, moving the focus to the first bubble from the keyboard', () => {
    const one = withQuick({ bound: ['search'], last: 'search', open: false, hovered: -1 })
    assert.deepStrictEqual(shell.update(one, ShellMessage.OpenedQuickActions({ from: 'press' })).model, one)

    const two = withQuick({ bound: ['new-thread', 'search'], last: 'new-thread', open: false, hovered: -1 })
    const pressed = shell.update(two, ShellMessage.OpenedQuickActions({ from: 'press' }))
    assert.isTrue(pressed.model.quickActions.open)
    assert.strictEqual(pressed.model.quickActions.hovered, -1)
    assert.deepStrictEqual(pressed.commands, [])

    const key = shell.update(two, ShellMessage.OpenedQuickActions({ from: 'key' }))
    assert.isTrue(key.model.quickActions.open)
    assert.deepStrictEqual(
      key.commands.map(command => command.name),
      ['MoveFocus'],
    )
  })

  it('runs a bound palette command through the update, dispatching its action and remembering it', async () => {
    const remove = pageRegistry.registerPageCommand(compose)
    try {
      await Effect.runPromise(shellActions.load)
      const model = withQuick({ bound: ['page.backlog.compose', 'search'], last: 'search', open: true, hovered: 0 })
      const ran = shell.update(model, ShellMessage.RanQuickAction({ action: 'page.backlog.compose' }))
      assert.strictEqual(ran.model.quickActions.last, 'page.backlog.compose')
      assert.isFalse(ran.model.quickActions.open)
      assert.strictEqual(ran.model.quickActions.hovered, -1)
      assert.isFalse(ran.model.palette.open)
      assert.strictEqual(ran.commands[0]?.name, 'RememberQuickAction')
      assert.include(
        ran.commands.map(command => command.name),
        'DispatchPageEvent',
      )
    } finally {
      remove()
    }
  })

  it('skips a disabled or unbound remembered action and repeats the first enabled bound one', () => {
    const gone = withQuick({ bound: ['page.gone.command', 'search'], last: 'page.gone.command', open: true, hovered: 0 })
    const skipped = shell.update(gone, ShellMessage.RanQuickAction({ action: 'page.gone.command' }))
    assert.strictEqual(skipped.model.quickActions.last, 'search')
    assert.isTrue(skipped.model.palette.open)
    assert.strictEqual(skipped.model.paletteFocus, 'phone-nav-new')

    const unbound = withQuick({ bound: ['inbox', 'search'], last: 'threads', open: false, hovered: -1 })
    const repeated = shell.update(unbound, ShellMessage.RanQuickAction({ action: 'threads' }))
    assert.strictEqual(repeated.model.quickActions.last, 'inbox')
  })

  it('runs nothing for a disabled bubble picked from the fan', () => {
    const model = withQuick({ bound: ['page.gone.command', 'search'], last: 'search', open: true, hovered: 0 })
    const ran = shell.update(model, ShellMessage.RanQuickAction({ action: 'page.gone.command' }))
    assert.isFalse(ran.model.quickActions.open)
    assert.strictEqual(ran.model.quickActions.last, 'search')
    assert.deepStrictEqual(ran.commands, [])
  })

  it('wraps the menu focus over the bubbles and the Edit item', () => {
    const two = withQuick({ bound: ['new-thread', 'search'], last: 'new-thread', open: true, hovered: -1 })
    assert.deepStrictEqual(
      shell.update(two, ShellMessage.MovedQuickFocus({ index: 3 })).commands.map(command => command.name),
      ['MoveFocus'],
    )
    assert.deepStrictEqual(
      shell.update(two, ShellMessage.MovedQuickFocus({ index: -1 })).commands.map(command => command.name),
      ['MoveFocus'],
    )
  })

  it('adds a quick action under four, writes web.quickActions, and says so when it is already bound', () => {
    const two = withQuick({ bound: ['new-thread', 'search'], last: 'new-thread', open: true, hovered: 0 })
    const added = shell.update(two, ShellMessage.AddedQuickAction({ bound: ['new-thread', 'search', 'inbox'] }))
    assert.deepStrictEqual(added.model.quickActions.bound, ['new-thread', 'search', 'inbox'])
    assert.isFalse(added.model.quickActions.open)
    assert.strictEqual(added.commands[0]?.name, 'shell/SaveQuickActions')

    const under = shell.update(two, ShellMessage.AskedQuickActionReplace({ command: 'inbox' }))
    assert.deepStrictEqual(under.model.quickActions.bound, ['new-thread', 'search', 'inbox'])
    assert.isNull(under.model.quickActionReplace)
    assert.strictEqual(under.commands[0]?.name, 'shell/SaveQuickActions')

    const already = shell.update(withQuick({ bound: defaultQuickActions }), ShellMessage.AskedQuickActionReplace({ command: 'search' }))
    assert.isNull(already.model.quickActionReplace)
    assert.strictEqual(already.commands[0]?.name, 'QuickActionNotice')

    const told = shell.update(withQuick({}), ShellMessage.NoticedQuickAction({ message: 'Already a quick action' }))
    assert.strictEqual(told.commands[0]?.name, 'QuickActionNotice')
  })

  it('opens the replace sheet at four bound with the least recently used slot selected, replaces it on a pick and leaves it on cancel', () => {
    const full = withQuick({ bound: defaultQuickActions, last: 'search', open: true, hovered: 1 })
    const asked = shell.update(full, ShellMessage.AskedQuickActionReplace({ command: 'page.backlog.compose' }))
    assert.deepStrictEqual(asked.model.quickActionReplace, { command: 'page.backlog.compose', selected: 3 })
    assert.isFalse(asked.model.quickActions.open)

    globalThis.localStorage.setItem(quickActionsUsedKey, JSON.stringify({ 'new-thread': 30, search: 10, inbox: 20, settings: 40 }))
    try {
      const lru = shell.update(full, ShellMessage.AskedQuickActionReplace({ command: 'page.backlog.compose' }))
      assert.strictEqual(lru.model.quickActionReplace?.selected, 1)
    } finally {
      globalThis.localStorage.removeItem(quickActionsUsedKey)
    }

    const chosen = shell.update(asked.model, ShellMessage.ChoseQuickActionReplace({ index: 3 }))
    assert.isNull(chosen.model.quickActionReplace)
    assert.deepStrictEqual(chosen.model.quickActions.bound, ['new-thread', 'search', 'inbox', 'page.backlog.compose'])
    assert.strictEqual(chosen.commands[0]?.name, 'shell/SaveQuickActions')

    const closed = shell.update(asked.model, ShellMessage.ClosedQuickActionReplace())
    assert.isNull(closed.model.quickActionReplace)
    assert.deepStrictEqual(closed.commands, [])
  })
})
