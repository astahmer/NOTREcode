// @vitest-environment happy-dom
import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { interruptCommand } from '@notrecode/agent-loop/ui-metadata'
import type { PageCommand } from '@notrecode/runtime-contracts/ui'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { WebKeys } from '../src/web/ui-control/key-bindings.ts'
import { WebCommands } from '../src/web/ui-control/commands.ts'
import { loadShellActions } from '../src/web/views/palette.ts'
import { Shortcuts } from '../src/web/views/shortcuts-component.ts'
import {
  bindingOf,
  pageShortcutGroups,
  type Shortcut,
  type ShortcutGroup,
  shortcutClashes,
  shortcutFor,
  shortcutGroups,
} from '../src/web/views/shortcuts-list.ts'

/**
 * The shortcut sheet's rows are bindings to commands (golden rule 12): every key the sheet lists names a command id the
 * page's controller registers, so the sheet can print an id a script runs, and no scope binds one key twice. The check
 * reads the same data the sheet draws, so a row that loses its command, names one the controller never declared, or
 * clashes with its neighbour fails here instead of shipping a key that does nothing.
 */

// Interrupt-then-send names agent-loop's interrupt, registered on every page that runs it.
pageRegistry.registerPageCommand(interruptCommand)
const actions = (await Effect.runPromise(loadShellActions))()
const registered = new Set(WebCommands.of(actions).map(command => command.id))

/** The keys the shell binds: the ones each action declares, then the ones that always run. */
const shellKeys = WebCommands.keys(actions)

/** The sheet's own list with one more row in a group: the clash a copy of the list can carry, which the real one cannot. */
const plusRow = (title: string, shortcut: Shortcut): ReadonlyArray<ShortcutGroup> =>
  shortcutGroups.map(group => (group.title === title ? { ...group, shortcuts: [...group.shortcuts, shortcut] } : group))

/** The commands the sheet names on every row that carries these keys, in the shell's `Mod+K` grammar. */
const sheetCommands = (keys: string): ReadonlySet<string> =>
  new Set(
    shortcutGroups
      .flatMap(group => group.shortcuts)
      .filter(shortcut => bindingOf(shortcut) === keys)
      .flatMap(shortcut => shortcut.commands),
  )

/** The commands the shell binds to one key, in the same grammar: a key it answers in two states has two commands. */
const shellCommands = (keys: string): ReadonlySet<string> => new Set(shellKeys.filter(binding => binding.keys === keys).map(binding => binding.command))

/**
 * The rows whose key no entry of `WebCommands.keys(actions)` binds: none, since the sheet's own `?` joined the key table
 * (`ui-control/commands.ts`). Written out on purpose: a row that newly bypasses the key table fails here.
 */
const outsideTheKeyTable: ReadonlyArray<string> = []

/** The sheet's own list with one row's commands replaced: a misspelt id, or a key that lost the command it ran. */
const withCommands = (keys: string, commands: ReadonlyArray<string>): ReadonlyArray<ShortcutGroup> =>
  shortcutGroups.map(group => ({
    ...group,
    shortcuts: group.shortcuts.map(shortcut => (bindingOf(shortcut) === keys ? { ...shortcut, commands } : shortcut)),
  }))

describe('the shortcut sheet’s bindings', () => {
  it('names only commands the page registers, once per key and scope', () => {
    assert.deepEqual(shortcutClashes(shortcutGroups, registered), [])
    const named = new Set(shortcutGroups.flatMap(group => group.shortcuts).flatMap(shortcut => shortcut.commands))
    // Written out on purpose: which keys are commands is a decision a person reviews, so a row that loses its command
    // fails here instead of quietly printing nothing.
    for (const id of [
      'page.palette.open',
      'page.shortcuts.open',
      'page.overlays.dismiss',
      'page.composer.send',
      'page.thread.open',
      'page.agentloop.interrupt',
    ])
      assert.isTrue(named.has(id), `the sheet names ${id}`)
    // A key the page answers inside the focused field or row has no command to name, and says so by naming none.
    for (const keys of ['Shift+Enter', 'ArrowUp', 'ArrowDown'])
      assert.deepEqual(
        shortcutGroups
          .flatMap(group => group.shortcuts)
          .filter(shortcut => bindingOf(shortcut) === keys)
          .map(shortcut => shortcut.commands),
        [[]],
        keys,
      )
  })

  it('names, for every key the shell binds, the command that key runs', () => {
    // The shell's key table and the sheet are two statements of one fact: what a key runs. A key that moves to another
    // command in the table while the sheet still prints the old one is a sheet that teaches a key doing nothing.
    for (const keys of new Set(shellKeys.map(binding => binding.keys))) {
      const onTheSheet = sheetCommands(keys)
      const inTheShell = shellCommands(keys)
      assert.isTrue(
        onTheSheet.size > 0,
        `the sheet lists ${keys}, which the shell binds to ${[...inTheShell].join(', ')}: add the row a person reads the key on.`,
      )
      for (const command of onTheSheet)
        assert.isTrue(inTheShell.has(command), `the sheet says ${keys} runs ${command}; the shell binds ${keys} to ${[...inTheShell].join(', ')}.`)
      // An unconditional binding runs whatever the frame shows, so the sheet has to name it. A conditional one (Escape
      // closes the overlay or, from the drawer's own button, the drawer) shares that row: the sheet may fold two states
      // into one line, but it may not teach a command the key does not run, which the loop above refuses.
      for (const binding of shellKeys.filter(entry => entry.keys === keys && entry.when === undefined))
        assert.isTrue(onTheSheet.has(binding.command), `the sheet names ${binding.command}, which is what ${keys} runs.`)
    }
    // The other direction, in the group that promises a key works anywhere: every row names a command the shell binds to
    // those keys, and the only rows answered elsewhere are the ones named above.
    const anywhere = shortcutGroups.filter(group => group.title === 'Anywhere').flatMap(group => group.shortcuts)
    const unbound = anywhere.filter(shortcut => shellCommands(bindingOf(shortcut)).size === 0).map(bindingOf)
    assert.deepEqual(unbound, outsideTheKeyTable, 'the Anywhere group teaches only keys the shell binds, or the sheet’s own')
    for (const shortcut of anywhere.filter(entry => !unbound.includes(bindingOf(entry))))
      for (const command of shortcut.commands)
        assert.isTrue(
          shellCommands(bindingOf(shortcut)).has(command),
          `Anywhere ${bindingOf(shortcut)} (${shortcut.action}) names ${command}, and the shell binds that key to ${[...shellCommands(bindingOf(shortcut))].join(', ')}.`,
        )
  })

  it('fails when one scope binds the same key twice, naming both rows', () => {
    const clashing = plusRow('Anywhere', { keys: ['Mod', 'K'], action: 'Reopen the palette', commands: ['page.palette.open'] })
    const findings = shortcutClashes(clashing, registered)
    assert.equal(findings.length, 1)
    assert.equal(findings[0]?.keys, 'Mod+K')
    assert.equal(findings[0]?.group, 'Anywhere')
    assert.include(findings[0]?.message ?? '', 'Open the command palette')
    assert.include(findings[0]?.message ?? '', 'Reopen the palette')
    assert.include(findings[0]?.message ?? '', 'Mod+K')
  })

  it('fails when a binding names a command the page does not register, naming the row and the id', () => {
    const findings = shortcutClashes(withCommands('Mod+K', ['page.palette.opne']), registered)
    assert.equal(findings.length, 1)
    assert.equal(findings[0]?.keys, 'Mod+K')
    assert.include(findings[0]?.message ?? '', 'page.palette.opne')
    assert.include(findings[0]?.message ?? '', 'Open the command palette')
    // A row that escaped the sheet's list is the same defect as a misspelt one: neither is a command the page runs.
    assert.equal(shortcutClashes(withCommands('Mod+K', []), registered).length, 0)
  })

  it.effect('scene: the sheet prints each binding’s command id beside its keys, and the filter finds a row by it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Shortcuts, {})
      // The sheet opens with the caret in its filter.
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('data-command-row', 'Anywhere/Mod+K'))
        .toHaveText('page.palette.open')
        // Interrupt then send: the one key that runs two commands draws both, under its own row; Enter and Alt+Enter send too.
        .expect(Locator.attr('data-command', 'page.agentloop.interrupt'))
        .toHaveText('page.agentloop.interrupt')
        .expect(Locator.attr('data-command', 'page.composer.send'))
        .toHaveCount(3)
        // The row a person reads keeps its key and its action: the id sits beneath it, small, so the sheet stays a sheet.
        .expect(Locator.attr('data-shortcut', 'Mod+K'))
        .toHaveText(/Open the command palette$/u)
        .fire(Locator.attr('id', 'shortcuts-search'), 'input', { value: 'page.composer.send' })
        .expect(Locator.attr('data-shortcut-group', 'Composer'))
        .toExist()
        .expect(Locator.attr('data-shortcut-group', 'Thread list'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a row naming two commands writes both ids apart, so reading or copying the row keeps two', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Shortcuts, {})
      // The sheet opens with the caret in its filter.
      s.resolve(HtmlCommand.Focus, { found: true })
      // Drawn side by side with nothing between them, the two ids read — and copy — as one id no command has.
      s.expect(Locator.attr('data-command-row', 'Composer/Mod+Enter')).toHaveText('page.agentloop.interrupt, page.composer.send')
      // A row that runs one command names exactly that one, with no separator to copy along.
      s.expect(Locator.attr('data-command-row', 'Anywhere/Mod+K')).toHaveText('page.palette.open')
    }),
  )
})

/**
 * A plugin's page command may carry a default key (additions A3, opencode's `Command.bind`, VS Code's `keybindings`): the
 * shell answers it after its own, lists it on the sheet under the plugin and beside the palette row, and drops a key the
 * page keeps or two plugins claim, saying so, instead of letting load order pick (architecture rule 3).
 */
describe("a plugin page command's default key", () => {
  const command = (over: Partial<PageCommand>): PageCommand => ({
    _tag: 'PageCommand',
    plugin: 'scratchpad',
    id: 'page.scratchpad.note',
    title: 'New note',
    description: 'Open a new note.',
    input: { type: 'object', properties: {} },
    authority: 'any',
    run: { _tag: 'OpenPanel', kind: 'scratchpad.note' },
    keys: ['Mod+Shift+D'],
    ...over,
  })

  it('decodes in the shell grammar: a chord with Mod or Alt, or a G sequence', () => {
    const decode = Schema.decodeUnknownResult(UiContribution)
    assert.isTrue(decode(command({}))._tag === 'Success')
    assert.isTrue(decode(command({ keys: ['G B'] }))._tag === 'Success')
    assert.isTrue(decode(command({ keys: ['D'] }))._tag === 'Failure', 'a bare letter is text in a field and a list key')
    assert.isTrue(decode(command({ keys: ['Shift+D'] }))._tag === 'Failure')
  })

  it('runs its command, and is listed under its plugin and beside its palette row', () =>
    Effect.sync(() => {
      const dispose = pageRegistry.registerPageCommand(command({}))
      try {
        assert.deepEqual(WebKeys.contributed(pageRegistry.pageCommands()).bindings, [
          { keys: 'Mod+Shift+D', command: 'page.scratchpad.note', plugin: 'scratchpad', title: 'New note' },
        ])
        const group = pageShortcutGroups().find(each => each.title === 'scratchpad')
        assert.deepEqual(group?.shortcuts, [{ keys: ['Mod', 'Shift', 'D'], action: 'New note', commands: ['page.scratchpad.note'] }])
        assert.deepEqual(shortcutFor('page.scratchpad.note')?.keys, ['Mod', 'Shift', 'D'])
      } finally {
        dispose()
      }
    }).pipe(Effect.runSync))

  it('lets a plugin take Cmd+P (Files\u2019 Go to file): the page never prints, so the key is not the browser\u2019s to keep', () => {
    assert.deepEqual(WebKeys.contributed([command({ keys: ['Mod+P'] })]).bindings, [
      { keys: 'Mod+P', command: 'page.scratchpad.note', plugin: 'scratchpad', title: 'New note' },
    ])
  })

  it('drops a key the page keeps and one two plugins claim, naming the rows, so load order never picks', () => {
    const taken = WebKeys.contributed([command({ keys: ['Mod+K'] })])
    assert.deepEqual(taken.bindings, [])
    assert.include(taken.clashes[0]?.message ?? '', 'Mod+K')
    assert.include(taken.clashes[0]?.message ?? '', 'New note')
    const twice = WebKeys.contributed([command({}), command({ plugin: 'other', id: 'page.other.go', title: 'Go' })])
    assert.deepEqual(twice.bindings, [])
    assert.include(twice.clashes[0]?.message ?? '', 'New note')
    assert.include(twice.clashes[0]?.message ?? '', 'Go')
  })
})
