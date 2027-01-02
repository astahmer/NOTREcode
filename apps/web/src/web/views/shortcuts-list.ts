/* oxlint-disable antislop/no-export-bag -- the sheet's one seam: the rows, the binding one row prints and the two checks over them are read together by `shortcuts-component.ts` and by the two sheet tests, and folding a data list into a class would nest every reader one level deeper for no gain. */
import { tabKeys } from '@notrecode/runtime-contracts/layout'
import { pageRegistry } from '../shell/page-registry.ts'
import { WebKeys } from '../ui-control/key-bindings.ts'
/**
 * The keyboard shortcuts the shell answers (`plans/onboarding.md`, chunk G), as data: the sheet lists these, and
 * `test/shortcuts.effect.test.ts` reads `main.ts`, the composer and the palette and fails when a real binding is missing
 * here or a row names a key those handlers do not bind. Each row also names the page commands its key runs
 * (`apps/web/src/web/ui-control/commands.ts`, golden rule 12), so the sheet prints the id a script or a driver calls and
 * `test/shortcuts-commands.test.ts` fails when a row names one the controller does not register. The list cannot drift
 * from the handlers or from the command catalog without a red test.
 *
 * Own module because only the sheet's and the palette's chunks read it: the host (`shortcuts.ts`) is in the entry, this
 * list is not. The palette prints a row's key beside it from here, as Linear's command menu does.
 */
export interface Shortcut {
  /** The keys pressed together, in the shell's own grammar: `Mod` is ⌘ on Apple and Ctrl elsewhere. */
  readonly keys: ReadonlyArray<string>
  /** The keys are pressed one after the other, not together. */
  readonly sequence?: true
  readonly action: string
  /**
   * The page commands the key runs, in order, by the id the controller registers. Empty when the page registers no
   * command for the key because it acts inside the focused field or row instead: the composer's newline, a list's cursor,
   * the row a list already selected.
   */
  readonly commands: ReadonlyArray<string>
}

export interface ShortcutGroup {
  readonly title: string
  /** Its keys work from anywhere on the page, so the palette prints each beside the row that runs the same command. */
  readonly pageWide?: true
  readonly shortcuts: ReadonlyArray<Shortcut>
}

export const shortcutGroups: ReadonlyArray<ShortcutGroup> = [
  {
    title: 'Anywhere',
    pageWide: true,
    shortcuts: [
      { keys: ['Mod', 'K'], action: 'Open the command palette', commands: ['page.palette.open'] },
      { keys: ['Mod', 'F'], action: 'Find in the open thread', commands: ['page.thread.find'] },
      { keys: ['Mod', 'Alt', 'I'], action: 'Show or hide Status in the open thread', commands: ['page.thread.status'] },
      { keys: ['Mod', 'Alt', 'S'], action: 'Go to the side chat, or back to its thread', commands: ['page.thread.side.focus'] },
      { keys: ['Mod', 'Alt', 'Shift', 'S'], action: 'Close the side chat', commands: ['page.thread.side.close'] },
      { keys: ['Escape'], action: 'Close the palette, the picker or the app menu', commands: ['page.overlays.dismiss'] },
      { keys: ['?'], action: 'Show this sheet', commands: ['page.shortcuts.open'] },
      { keys: ['/'], action: 'Search threads', commands: ['page.threads.search.focus'] },
      { keys: ['Alt', 'ArrowUp'], action: 'Previous thread', commands: ['page.thread.previous'] },
      { keys: ['Alt', 'ArrowDown'], action: 'Next thread', commands: ['page.thread.next'] },
    ],
  },
  {
    title: 'Go to',
    pageWide: true,
    shortcuts: [
      // Two keys in turn (`shell/key-sequence.ts`), both of them page commands like every other key.
      { keys: ['G', 'N'], sequence: true, action: 'Start a new thread', commands: ['page.thread.new'] },
      { keys: ['G', 'S'], sequence: true, action: 'Open Settings', commands: ['page.settings.open'] },
      { keys: ['G', 'M'], sequence: true, action: 'Open the list of your messages', commands: ['page.thread.messages'] },
    ],
  },
  {
    title: 'Composer',
    shortcuts: [
      {
        keys: ['Enter'],
        action: 'Send the message, or queue it for after the running turn; in a list item, start the next one (an empty item ends the list)',
        commands: ['page.composer.send', 'page.composer.queue'],
      },
      { keys: ['Shift', 'Enter'], action: 'Start a new line', commands: [] },
      { keys: ['Alt', 'Enter'], action: 'Steer the running turn now', commands: ['page.composer.send'] },
      // With Enter queueing, Cmd/Ctrl+Enter steers; with Enter steering, it interrupts and sends now.
      {
        keys: ['Mod', 'Enter'],
        action: 'Steer the running turn now, or interrupt it and send now when Enter steers',
        commands: ['page.agentloop.interrupt', 'page.composer.send'],
      },
      // Only while a suggestion shows in grey; otherwise these keys keep their normal meaning.
      { keys: ['Tab'], action: 'Take the whole suggestion', commands: [] },
      { keys: ['Mod', 'ArrowRight'], action: 'Take the next word of the suggestion', commands: [] },
      { keys: ['Escape'], action: 'Hide the suggestion', commands: [] },
    ],
  },
  {
    // A thread's Replay mode (NLE and YouTube frame-step keys), while its scrubber shows.
    title: 'Replay',
    shortcuts: [
      { keys: [','], action: 'Previous event', commands: ['page.replay.previous'] },
      { keys: ['.'], action: 'Next event', commands: ['page.replay.next'] },
      { keys: ['Escape'], action: 'Back to the live thread', commands: ['page.replay.close'] },
    ],
  },
  {
    title: 'Palette and pickers',
    shortcuts: [
      { keys: ['ArrowUp'], action: 'Move up through the rows', commands: [] },
      { keys: ['ArrowDown'], action: 'Move down through the rows', commands: [] },
      // Which command a row runs is the row's own: the key runs the selected row's, whatever that is.
      { keys: ['Enter'], action: 'Run the selected row', commands: [] },
      { keys: ['Escape'], action: 'Clear the search or close the panel', commands: ['page.overlays.dismiss'] },
    ],
  },
  {
    // Linear's list keys: the list is one Tab stop and these move inside it; the row keys are DSH's.
    title: 'Thread list',
    shortcuts: [
      { keys: ['J'], action: 'Next thread in the list (or ArrowDown)', commands: [] },
      { keys: ['K'], action: 'Previous thread in the list (or ArrowUp)', commands: [] },
      { keys: ['Home'], action: 'First thread in the list', commands: [] },
      { keys: ['End'], action: 'Last thread in the list', commands: [] },
      { keys: ['Enter'], action: 'Open the thread and type in it', commands: ['page.thread.open'] },
      { keys: ['Mod', 'Enter'], action: 'Open the thread in a new tab', commands: ['page.thread.open'] },
      { keys: ['P'], action: 'Pin or unpin the thread', commands: [] },
      { keys: ['E'], action: 'Mark the thread done or not done', commands: [] },
      { keys: ['H'], action: 'Snooze the thread for an hour', commands: [] },
      { keys: ['U'], action: 'Mark the thread unread', commands: [] },
      { keys: ['Escape'], action: 'Clear the search or close the row menu', commands: [] },
      // Raycast's action panel: the focused row's own operations, from the row kinds plugins declare (`RowKind`).
      { keys: ['Mod', '.'], action: 'Show the actions of the focused row', commands: ['page.palette.forobject'] },
    ],
  },
]

/**
 * The sheet's groups with one more per plugin whose page commands carry keys (`PageCommand.keys`), under the plugin's id:
 * what the page answers right now, read from the registry each time the sheet or the palette draws.
 */
export const pageShortcutGroups = (): ReadonlyArray<ShortcutGroup> => {
  const byPlugin = new Map<string, Array<Shortcut>>()
  const installed = typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches
  byPlugin.set(
    'Tabs',
    tabKeys.flatMap(binding => {
      const commands = [binding.command === 'closeTab' ? 'page.tab.close' : 'page.tab.reopen']
      return (installed ? [binding.installed, binding.keys] : [binding.keys]).map(keys => ({ keys: keys.split('+'), action: binding.title, commands }))
    }),
  )
  for (const binding of WebKeys.contributed(pageRegistry.pageCommands()).bindings) {
    const sequence = binding.keys.includes(' ')
    const keys = binding.keys.split(sequence ? ' ' : '+')
    const shortcut: Shortcut = sequence
      ? { keys, sequence: true, action: binding.title, commands: [binding.command] }
      : { keys, action: binding.title, commands: [binding.command] }
    byPlugin.set(binding.plugin, [...(byPlugin.get(binding.plugin) ?? []), shortcut])
  }
  return [...shortcutGroups, ...[...byPlugin].map(([title, shortcuts]) => ({ title, pageWide: true as const, shortcuts }))]
}

/**
 * One row's binding in the shell's grammar: `Mod+K` for keys held together, `G N` for a sequence, whose keys are pressed
 * one after the other. The shell sends exactly this string, so the sheet and the key table compare equal.
 */
export const bindingOf = (shortcut: Shortcut): string => shortcut.keys.join(shortcut.sequence === true ? ' ' : '+')

export const isApple = (): boolean => /mac|iphone|ipad/iu.test(`${navigator.platform} ${navigator.userAgent}`)

/** One key, as the user's keyboard prints it: `Mod` resolves to ⌘ or Ctrl, the arrows to their glyphs. */
export const keyLabel = (key: string, apple: boolean): string => {
  if (key === 'Mod') return apple ? '⌘' : 'Ctrl'
  if (key === 'ArrowUp') return '↑'
  if (key === 'ArrowDown') return '↓'
  if (key === 'Shift') return '⇧'
  return key
}

/**
 * The page-wide shortcut whose key runs exactly this page command, the one a palette row prints beside its label: a key
 * that acts inside a list or the composer (⌘Enter opens a thread row in a new tab) is not what the palette's row does.
 */
export const shortcutFor = (command: string): Shortcut | undefined =>
  pageShortcutGroups()
    .filter(group => group.pageWide === true)
    .flatMap(group => group.shortcuts)
    .find(shortcut => shortcut.commands.length === 1 && shortcut.commands[0] === command)

/** Whether the sheet already names a binding the shell hands it, in the shell's `Mod+K` grammar. */
export const listsBinding = (binding: string): boolean => shortcutGroups.some(group => group.shortcuts.some(shortcut => bindingOf(shortcut) === binding))

/** One row the sheet may not ship: a scope that binds a key twice, or a row naming a command the page does not register. */
export interface ShortcutClash {
  /** The group whose scope the row sits in: a scope is what a key is unique within. */
  readonly group: string
  /** The key, in the shell's grammar. */
  readonly keys: string
  /** The whole finding in one line: it names every row involved and the one thing to change. */
  readonly message: string
}

/**
 * What is wrong with a sheet's rows, given the command ids the page registers: two rows in one scope sharing a key, or a
 * row naming an id no command has. Empty is the only value the real list may have (`test/shortcuts-commands.test.ts`).
 */
export const shortcutClashes = (groups: ReadonlyArray<ShortcutGroup>, registered: ReadonlySet<string>): ReadonlyArray<ShortcutClash> => {
  const findings: Array<ShortcutClash> = []
  for (const group of groups) {
    const byKey = new Map<string, Array<Shortcut>>()
    for (const shortcut of group.shortcuts) byKey.set(bindingOf(shortcut), [...(byKey.get(bindingOf(shortcut)) ?? []), shortcut])
    for (const [binding, shortcuts] of byKey)
      if (shortcuts.length > 1)
        findings.push({
          group: group.title,
          keys: binding,
          message: `${group.title} binds ${binding} ${shortcuts.length} times (${shortcuts.map(shortcut => shortcut.action).join('; ')}). Give each row its own key.`,
        })
    for (const shortcut of group.shortcuts)
      for (const command of shortcut.commands)
        if (!registered.has(command))
          findings.push({
            group: group.title,
            keys: bindingOf(shortcut),
            message: `${group.title} ${bindingOf(shortcut)} (${shortcut.action}) names the command ${command}, which the page does not register. Name an id the controller declares, or none when the key acts inside the field.`,
          })
  }
  return findings
}
