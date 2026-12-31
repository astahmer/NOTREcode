import { pageCommandId } from '@notrecode/web-plugin/palette-command'

/**
 * The keys the page answers outside a field whatever the frame shows, as data bound to command ids, and the one
 * formatter that prints them. Its own module so the page's first chunk (the chrome's tips) reads it without the command
 * catalog; `commands.ts` puts the keys that depend on the frame (Escape, the palette's closing ⌘K) in front of these.
 */

/** One key and the command it runs. */
interface PlainBinding {
  /** The key in the shell's grammar: `Mod+K`, `G N`. */
  readonly keys: string
  readonly command: string
}

/**
 * `?` opens the shortcut sheet. `G N`, `G S` and `G M` are sequences -- `shell/key-sequence.ts` reads the two keys one after
 * the other and sends the joined name the shell looks up here, so a sequence is a binding like any other.
 */
const bindings: ReadonlyArray<PlainBinding> = [
  { keys: 'Mod+K', command: pageCommandId('palette.open') },
  // Find in thread (dshfiles' ⌘F): the page answers it with the focused thread's own find bar.
  { keys: 'Mod+F', command: pageCommandId('thread.find') },
  // The thread's Status, from anywhere in it: Mod+I alone is a text field's italic.
  { keys: 'Mod+Alt+I', command: pageCommandId('thread.status') },
  // The side chat: one key goes there and back, the same key with Shift closes it.
  { keys: 'Mod+Alt+S', command: pageCommandId('thread.side.focus') },
  { keys: 'Mod+Alt+Shift+S', command: pageCommandId('thread.side.close') },
  // `?` is the sheet's own row (`views/shortcuts-list.ts`), answered by the shell (`shell/chrome-parts.ts`).
  { keys: '?', command: pageCommandId('shortcuts.open') },
  // Go to: two keys in turn, not a chord (`shell/key-sequence.ts` folds them and sends `G N`).
  { keys: 'G N', command: pageCommandId('thread.new') },
  { keys: 'G S', command: pageCommandId('settings.open') },
  { keys: 'G M', command: pageCommandId('thread.messages') },
  // Linear's `/` searches; Slack's and VS Code's Alt+↑/↓ step through conversations (a queued message keeps them).
  { keys: '/', command: pageCommandId('threads.search.focus') },
  { keys: 'Alt+ArrowUp', command: pageCommandId('thread.previous') },
  { keys: 'Alt+ArrowDown', command: pageCommandId('thread.next') },
]

/**
 * The keys a plugin's page command may not take (`PageCommand.keys`): the page's own, the composer's, and the browser's
 * everyday chords, which a page that took them would break (copy, find, reload, close the tab). ⌘P is not one: the page
 * has nothing to print, so it is Go to file's (`tools-core`), as in VS Code.
 */
const reserved: ReadonlySet<string> = new Set([
  ...bindings.map(binding => binding.keys),
  'Escape',
  'Mod+.',
  'Mod+Enter',
  'Alt+Enter',
  'Shift+Enter',
  ...['A', 'C', 'F', 'L', 'N', 'Q', 'R', 'T', 'V', 'W', 'X', 'Z'].map(key => `Mod+${key}`),
])

/** A plugin's key, as the shell answers it: the binding, the page command it runs, and whose it is. */
interface ContributedKey {
  readonly keys: string
  readonly command: string
  readonly plugin: string
  readonly title: string
}

/**
 * The keys plugins' page commands declare, and the ones dropped: a key the page keeps, or one two commands claim, binds
 * none of them (never the first loaded, architecture rule 3), with a line saying who claimed it and what to change.
 */
const contributed = (
  commands: ReadonlyArray<{ readonly id: string; readonly plugin: string; readonly title: string; readonly keys?: ReadonlyArray<string> | undefined }>,
) => {
  const claims = new Map<string, Array<ContributedKey>>()
  for (const command of commands)
    for (const keys of command.keys ?? [])
      claims.set(keys, [...(claims.get(keys) ?? []), { keys, command: command.id, plugin: command.plugin, title: command.title }])
  const bindings: Array<ContributedKey> = []
  const clashes: Array<{ readonly keys: string; readonly message: string }> = []
  for (const [keys, claimants] of claims) {
    const named = claimants.map(claimant => `${claimant.title} (${claimant.plugin})`).join(' and ')
    if (reserved.has(keys))
      clashes.push({ keys, message: `${named} asks for ${keys}, which the page keeps for itself: the key is dropped. Give the command another key.` })
    else if (claimants.length > 1) clashes.push({ keys, message: `${named} both ask for ${keys}: neither gets it. Give one of them another key.` })
    else bindings.push(...claimants)
  }
  return { bindings, clashes }
}

const punctuationKeys = new Map([
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['Comma', ','],
  ['Period', '.'],
  ['Slash', '/'],
  ['Minus', '-'],
  ['Equal', '='],
  ['Enter', 'Enter'],
  ['NumpadEnter', 'Enter'],
])

/** The key a physical code names in the shell's grammar: a letter, a digit, Enter or a punctuation mark a page binds. */
const keyNameOf = (code: string): string | undefined => {
  const letter = /^Key([A-Z])$/u.exec(code)?.[1]
  if (letter !== undefined) return letter
  const digit = /^Digit([0-9])$/u.exec(code)?.[1]
  if (digit !== undefined) return digit
  return punctuationKeys.get(code)
}

/**
 * A press as a chord in the shell's grammar, when it holds `Mod` or `Alt` (`Mod+Shift+D`, `Mod+[`, `Alt+1`): what a
 * plugin's page command key (`PageCommand.keys`), the page's own keys and an active keymap binding are matched against.
 * Read from the physical key, so Alt on a Mac (which types `∂` for D) still names D. Undefined for a press with neither,
 * or a key the page's grammar does not name.
 */
const chordOf = (event: {
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly code: string
}): string | undefined => {
  const key = keyNameOf(event.code)
  const mod = event.metaKey || event.ctrlKey
  if (key === undefined || (!mod && !event.altKey)) return undefined
  return [mod ? 'Mod' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '', key].filter(part => part !== '').join('+')
}

/**
 * A press of a letter or a digit with no modifier held (`C`, `1`): what a keymap binding that names a bare key is matched
 * against, outside a text field only (`webKeyChordProblem` takes a bare key only with `!editableFocus` in its `when`).
 */
const bareKeyOf = (event: {
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly code: string
}): string | undefined => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return undefined
  return /^(?:Key[A-Z]|Digit[0-9])$/u.test(event.code) ? keyNameOf(event.code) : undefined
}

/** One key, as the user's keyboard prints it: `Mod` resolves to ⌘ or Ctrl, the arrows to their glyphs. */
const keyLabel = (key: string, apple: boolean): string => {
  if (key === 'Mod') return apple ? '⌘' : 'Ctrl'
  if (key === 'ArrowUp') return '↑'
  if (key === 'ArrowDown') return '↓'
  if (key === 'Shift') return '⇧'
  return key
}

/**
 * A binding's keys, one entry per key cap, and whether they are pressed in turn: `G N` is a sequence ("G then N"),
 * `Mod+K` a chord. The shell's grammar joins a sequence with a space and a chord with `+`.
 */
const keyCaps = (binding: string, apple: boolean) => {
  const sequence = binding.includes(' ')
  return { caps: binding.split(sequence ? ' ' : '+').map(key => keyLabel(key, apple)), sequence }
}

/** The page's key bindings and how to print them: the sheet, the palette's key column and the chrome's tips. */
export class WebKeys {
  static readonly bindings = bindings

  static readonly contributed = contributed

  static readonly chordOf = chordOf

  static readonly bareKeyOf = bareKeyOf

  /** The keys that always run a command, for the palette row and the tip that print them (Linear's tooltips). */
  static readonly keysOf = (command: string): ReadonlyArray<string> => bindings.filter(binding => binding.command === command).map(binding => binding.keys)

  /** Whether this keyboard prints ⌘ for `Mod`: Apple's do, every other one prints Ctrl. */
  static readonly appleKeyboard = (): boolean => /mac|iphone|ipad/iu.test(`${globalThis.navigator?.platform ?? ''} ${globalThis.navigator?.userAgent ?? ''}`)

  static readonly keyCaps = keyCaps

  /** A binding as one line of text, for a tip or the sheet: `⌘+K`, `G then N`, `Alt+↓`. */
  static readonly bindingLabel = (binding: string, apple: boolean): string => {
    const keys = keyCaps(binding, apple)
    return keys.caps.join(keys.sequence ? ' then ' : '+')
  }

  /**
   * A chord in `aria-keyshortcuts`' grammar (`Meta+K`, `Control+K`, `Alt+ArrowDown`); a sequence has none, since the
   * attribute separates alternatives with the space a sequence would need.
   */
  static readonly ariaKeys = (binding: string, apple: boolean): string | undefined =>
    binding.includes(' ') ? undefined : binding.replace(/^Mod\+/u, apple ? 'Meta+' : 'Control+')
}
