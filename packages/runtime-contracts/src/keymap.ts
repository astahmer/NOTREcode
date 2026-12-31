/* oxlint-disable antislop/no-export-bag -- the keymap contract and its pure helpers are one seam: the keymaps plugin, every pack and the page read the same schema, resolver and chord grammar. */
import { contributionPoint } from './contributions.ts'
import { Option, Record, Schema } from 'effect'

/**
 * A named keymap, as any plugin offers it (`keymapPresets`) and any pack or person sets in `web.keymapPresets`: a shape
 * every surface can read. A binding names a key in that surface's own grammar (`mod+b` / `Mod+B` on the web, `ctrl+s` in
 * the TUI), a typed command id (`page.sidebar.collapse` or an operation id), an optional `when` context expression
 * (`composerFocus && !terminalFocus`), the surface it applies to, and optional input for a command that takes some
 * (`{threadId}` is filled with the focused thread's id on the web).
 */
export const KeymapSurface = Schema.Literals(['web', 'tui', 'any'])
export type KeymapSurface = typeof KeymapSurface.Type

export const KeymapTargetSurface = Schema.Literals(['web', 'tui'])
export type KeymapTargetSurface = typeof KeymapTargetSurface.Type

export const KeymapBinding = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64), Schema.isPattern(/^\S+$/u)).annotate({
    title: 'Key',
    description: 'The chord: Mod+B or mod+b on the web (Mod is Cmd on Apple, Ctrl elsewhere), ctrl+s in the TUI. Case-insensitive on the web.',
  }),
  command: Schema.NonEmptyString.annotate({
    title: 'Command',
    description: 'A typed command id: a page command (`page.sidebar.collapse`, `page.panel.open`) or an operation id.',
  }),
  when: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))).annotate({
    title: 'When',
    description:
      'Optional context expression: context names joined with `!`, `&&`, `||` and parentheses, such as `composerFocus && !terminalFocus`. Absent: always.',
  }),
  surface: KeymapSurface.annotate({
    title: 'Surface',
    description: '`web`, `tui`, or `any` for both.',
  }),
  input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)).annotate({
    title: 'Input',
    description: "The command's input, when it takes one. On the web the string `{threadId}` is filled with the focused thread's id.",
  }),
}).check(
  Schema.makeFilter(binding => {
    if (binding.surface === 'tui') return undefined
    return webKeyChordProblem(binding.key, binding.when)
  }),
)
export type KeymapBinding = typeof KeymapBinding.Type

export const KeymapPreset = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u)).annotate({
    title: 'Id',
    description: 'The stable id a pack selects with `web.keymapActive`.',
  }),
  name: Schema.NonEmptyString.annotate({ title: 'Name', description: 'What a person reads.' }),
  bindings: Schema.Array(KeymapBinding),
})
export type KeymapPreset = typeof KeymapPreset.Type

/** The active preset per surface, as `web.keymapActive`: a preset id each, or absent for the surface's own defaults. */
export const KeymapActive = Schema.Struct({
  web: Schema.optionalKey(Schema.NonEmptyString),
  tui: Schema.optionalKey(Schema.NonEmptyString),
})
export type KeymapActive = typeof KeymapActive.Type

/** What the web shell (and a later surface) reads: the chosen preset and the bindings that apply to one surface, overrides first. */
export const KeymapResolved = Schema.Struct({
  surface: KeymapTargetSurface,
  /** The id of the active preset found, or `null` when none is active (or its id names no preset). */
  preset: Schema.NullOr(Schema.NonEmptyString),
  bindings: Schema.Array(KeymapBinding),
})
export type KeymapResolved = typeof KeymapResolved.Type

/** The point through which any plugin's built-in entry offers a named preset (`BuiltinPlugin.offers`). */
export const keymapPresets = contributionPoint<KeymapPreset>('keymaps.presets')

const modifiers = new Map([
  ['mod', 'Mod'],
  ['cmd', 'Mod'],
  ['command', 'Mod'],
  ['ctrl', 'Mod'],
  ['control', 'Mod'],
  ['meta', 'Mod'],
  ['alt', 'Alt'],
  ['option', 'Alt'],
  ['shift', 'Shift'],
])

const keyAliases = new Map([
  ['enter', 'Enter'],
  ['return', 'Enter'],
  ['esc', 'Escape'],
  ['escape', 'Escape'],
  ['space', 'Space'],
  ['arrowup', 'ArrowUp'],
  ['arrowdown', 'ArrowDown'],
  ['arrowleft', 'ArrowLeft'],
  ['arrowright', 'ArrowRight'],
  ['pageup', 'PageUp'],
  ['pagedown', 'PageDown'],
  ['home', 'Home'],
  ['end', 'End'],
  ['tab', 'Tab'],
  ['backspace', 'Backspace'],
  ['delete', 'Delete'],
])

const modifierOrder: ReadonlyArray<string> = ['Mod', 'Alt', 'Shift']

const parseChord = (keys: string) => {
  const found = new Set<string>()
  let key = ''
  for (const raw of keys.split('+')) {
    const token = raw.trim()
    if (token === '') continue
    const modifier = modifiers.get(token.toLowerCase())
    if (modifier !== undefined) found.add(modifier)
    else {
      const lower = token.toLowerCase()
      key = keyAliases.get(lower) ?? (token.length === 1 ? token.toUpperCase() : token)
    }
  }
  return { modifiers: modifierOrder.filter(name => found.has(name)), key }
}

/**
 * A chord as the web page compares it: `Mod` first, then `Alt`, `Shift`, the key capped (`Mod+Shift+A`), from any
 * spelling (`mod+shift+a`, `Ctrl+Shift+A`). An empty string when the chord names no key.
 */
export const normalizeWebKey = (keys: string): string => {
  const { modifiers: mods, key } = parseChord(keys)
  if (key === '') return mods.join('+')
  return [...mods, key].join('+')
}

/** Whether a `when` holds `!editableFocus` as one of its `&&` terms, so its key never fires while a person types. */
const outsideFields = (when: string | undefined): boolean =>
  when !== undefined && !when.includes('||') && when.split('&&').some(term => term.trim() === '!editableFocus')

/**
 * A web chord that names a key with Mod or Alt held (the page's own grammar), or a bare letter or digit whose `when`
 * keeps it out of text fields (`!editableFocus`), or why one is refused.
 */
export const webKeyChordProblem = (keys: string, when?: string): string | undefined => {
  const { modifiers: mods, key } = parseChord(keys)
  if (key === '') return `"${keys}" names no key: write a chord like Mod+B or Mod+Shift+A`
  if (mods.length === 0 && /^[A-Z0-9]$/u.test(key) && outsideFields(when)) return undefined
  if (!mods.includes('Mod') && !mods.includes('Alt'))
    return `"${keys}" holds neither Mod nor Alt: a web keymap chord needs one of them, or a bare letter needs \`!editableFocus\` in its when`
  return undefined
}

type WhenToken = { readonly _tag: 'ident'; readonly name: string } | { readonly _tag: 'not' | 'and' | 'or' | 'lparen' | 'rparen' }

const whenTokens = (source: string): ReadonlyArray<WhenToken> => {
  const tokens: Array<WhenToken> = []
  let at = 0
  while (at < source.length) {
    const char = source[at] ?? ''
    if (/\s/u.test(char)) {
      at += 1
      continue
    }
    if (source.startsWith('&&', at)) {
      tokens.push({ _tag: 'and' })
      at += 2
    } else if (source.startsWith('||', at)) {
      tokens.push({ _tag: 'or' })
      at += 2
    } else if (char === '!') {
      tokens.push({ _tag: 'not' })
      at += 1
    } else if (char === '(') {
      tokens.push({ _tag: 'lparen' })
      at += 1
    } else if (char === ')') {
      tokens.push({ _tag: 'rparen' })
      at += 1
    } else if (/[A-Za-z_]/u.test(char)) {
      let end = at + 1
      while (end < source.length && /[A-Za-z0-9_]/u.test(source[end] ?? '')) end += 1
      tokens.push({ _tag: 'ident', name: source.slice(at, end) })
      at = end
    } else {
      throw new Error(`unexpected ${char}`)
    }
  }
  return tokens
}

/**
 * Whether a binding's `when` holds in `context`: `!`, `&&`, `||` and parentheses over context names. An absent or blank
 * `when` holds; `true` holds and `false` does not; an unknown context name is false (not claimed) and malformed syntax
 * does not hold. The web shell names the contexts it provides in `webKeyContext`.
 */
export const whenHolds = (when: string | undefined, context: Readonly<Record<string, boolean>>): boolean => {
  if (when === undefined || when.trim() === '') return true
  try {
    const tokens = whenTokens(when)
    let at = 0
    const peek = () => tokens[at]
    const next = () => tokens[at++]
    const atom = (): boolean => {
      const token = next()
      if (token === undefined) throw new Error('unexpected end')
      if (token._tag === 'lparen') {
        const value = or()
        if (next()?._tag !== 'rparen') throw new Error('missing )')
        return value
      }
      if (token._tag === 'ident') {
        if (token.name === 'true' || token.name === 'always') return true
        if (token.name === 'false') return false
        return context[token.name] === true
      }
      throw new Error('unexpected token')
    }
    const not = (): boolean => {
      if (peek()?._tag === 'not') {
        next()
        return !not()
      }
      return atom()
    }
    const and = (): boolean => {
      let value = not()
      while (peek()?._tag === 'and') {
        next()
        const right = not()
        value = value && right
      }
      return value
    }
    const or = (): boolean => {
      let value = and()
      while (peek()?._tag === 'or') {
        next()
        const right = and()
        value = value || right
      }
      return value
    }
    const value = or()
    if (at !== tokens.length) return false
    return value
  } catch {
    return false
  }
}

/** The binding of a resolved keymap that a press of `keys` runs in `context`, if one does. */
export const keymapEntryFor = (
  keymap: ReadonlyArray<KeymapBinding>,
  keys: string,
  context: Readonly<Record<string, boolean>> = {},
): KeymapBinding | undefined => {
  const wanted = normalizeWebKey(keys)
  return keymap.find(entry => normalizeWebKey(entry.key) === wanted && whenHolds(entry.when, context))
}

/** A binding's input, with `{threadId}` filled in with the focused thread's id. */
export const keymapInput = (input: Readonly<Record<string, Schema.Json>> | undefined, threadId: string): Readonly<Record<string, Schema.Json>> =>
  Record.map(input ?? {}, value => (value === '{threadId}' ? threadId : value))

/**
 * What one surface gets from the declared presets, the selected preset and the user's overrides:
 * - a preset offered twice (a plugin and a pack, say) keeps the later one in `presets` order;
 * - only bindings for that surface or `any` apply;
 * - an override replaces every preset binding of the same command and comes first, so it also wins a key a preset gave
 *   another command; the last override of a command comes first;
 * - with no active preset (or an id no preset names) only the overrides apply, over the surface's own defaults.
 */
export const resolveKeymap = (input: {
  readonly presets: ReadonlyArray<KeymapPreset>
  readonly active?: KeymapActive | undefined
  readonly overrides?: ReadonlyArray<KeymapBinding> | undefined
  readonly surface: KeymapTargetSurface
}): KeymapResolved => {
  const byId = new Map<string, KeymapPreset>()
  for (const preset of input.presets) byId.set(preset.id, preset)
  const activeId = input.surface === 'web' ? input.active?.web : input.active?.tui
  const chosen = activeId === undefined ? undefined : byId.get(activeId)
  const applies = (binding: KeymapBinding) => binding.surface === input.surface || binding.surface === 'any'
  const overrides = (input.overrides ?? []).filter(applies).toReversed()
  const overridden = new Set(overrides.map(binding => binding.command))
  const base = (chosen?.bindings ?? []).filter(binding => applies(binding) && !overridden.has(binding.command))
  return { surface: input.surface, preset: chosen?.id ?? null, bindings: [...overrides, ...base] }
}

/** The option of a keymap preset id a setting names, or `undefined` when none matches. */
export const presetById = (presets: ReadonlyArray<KeymapPreset>, id: string | undefined): KeymapPreset | undefined =>
  id === undefined ? undefined : presets.find(preset => preset.id === id)

/** A keymap preset decoded from a setting value, when it decodes. */
export const decodeKeymapPreset = (value: unknown): KeymapPreset | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(KeymapPreset)(value))

const decodePresetList = Schema.decodeUnknownOption(Schema.Array(KeymapPreset))
const decodeBindingList = Schema.decodeUnknownOption(Schema.Array(KeymapBinding))

/** The keymap presets a setting declares, dropping a value that does not decode. */
export const decodeKeymapPresets = (value: unknown): ReadonlyArray<KeymapPreset> => Option.getOrElse(decodePresetList(value ?? []), () => [])

/** The active-preset setting decoded, empty when it does not decode. */
export const decodeKeymapActive = (value: unknown): KeymapActive => Option.getOrElse(Schema.decodeUnknownOption(KeymapActive)(value ?? {}), () => ({}))

/** The user's own bindings decoded, none when the value does not decode. */
export const decodeKeymapBindings = (value: unknown): ReadonlyArray<KeymapBinding> => Option.getOrElse(decodeBindingList(value ?? []), () => [])

/**
 * The first built-in keymap preset, available without declaring it in `web.keymapPresets`: the default shell keys a person
 * coming from the reference harness expects, mapped onto the page's own typed commands. Names avoid product marks.
 */
export const t3codeKeymapPreset: KeymapPreset = {
  id: 't3code',
  name: 'Default',
  bindings: [
    { key: 'mod+b', command: 'page.sidebar.collapse', when: '!terminalFocus', surface: 'web', input: { side: 'left' } },
    { key: 'mod+alt+b', command: 'page.sidebar.collapse', when: '!terminalFocus', surface: 'web', input: { side: 'right' } },
    { key: 'mod+j', command: 'page.layout.bottom.toggle', surface: 'web' },
    { key: 'mod+d', command: 'page.panel.open', when: '!terminalFocus', surface: 'web', input: { kind: 'review', to: 'right' } },
    { key: 'mod+shift+j', command: 'page.panel.open', surface: 'web', input: { kind: 'agent-browser', to: 'right' } },
    { key: 'mod+p', command: 'page.panel.open', surface: 'web', input: { kind: 'files', to: 'right' } },
    { key: 'mod+u', command: 'page.panel.open', surface: 'web', input: { kind: 'usage', to: 'main' } },
    { key: 'mod+f', command: 'page.thread.find', surface: 'web' },
    { key: 'mod+[', command: 'page.history.back', when: '!terminalFocus', surface: 'web' },
    { key: 'mod+]', command: 'page.history.forward', when: '!terminalFocus', surface: 'web' },
    { key: 'mod+n', command: 'page.thread.new', when: '!terminalFocus', surface: 'web' },
    { key: 'mod+shift+o', command: 'page.thread.new', when: '!terminalFocus', surface: 'web' },
    { key: 'mod+shift+m', command: 'page.picker.open', surface: 'web' },
    { key: 'mod+shift+[', command: 'page.thread.previous', when: '!terminalFocus', surface: 'web' },
    { key: 'mod+shift+]', command: 'page.thread.next', when: '!terminalFocus', surface: 'web' },
    { key: 'mod+shift+c', command: 'page.thread.copy', surface: 'web', input: { threadId: '{threadId}', what: 'link' } },
    { key: 'mod+shift+s', command: 'page.thread.mark', surface: 'web', input: { threadId: '{threadId}', mark: 'done' } },
    { key: 'mod+shift+p', command: 'page.thread.mark', surface: 'web', input: { threadId: '{threadId}', mark: 'pin' } },
    { key: 'mod+w', command: 'page.tab.close', when: '!terminalFocus', surface: 'web' },
    { key: 'mod+shift+t', command: 'page.tab.reopen', surface: 'web' },
    { key: 'mod+s', command: 'page.notret3stash.stash', when: '!terminalFocus', surface: 'web' },
    // The composer's chords: a key opens the same menu its chip does; nothing is chosen for the person.
    { key: 'mod+shift+h', command: 'page.threads.startmenu', when: '!terminalFocus', surface: 'web', input: { menu: 'host' } },
    { key: 'mod+shift+x', command: 'page.threads.startmenu', when: '!terminalFocus', surface: 'web', input: { menu: 'workspace' } },
    { key: 'mod+shift+g', command: 'page.threads.startmenu', when: '!terminalFocus', surface: 'web', input: { menu: 'branch' } },
    { key: 'mod+shift+e', command: 'page.palette.open', when: '!terminalFocus', surface: 'web', input: { query: 'Effort: ' } },
    { key: 'mod+shift+a', command: 'page.panel.open', when: '!terminalFocus', surface: 'web', input: { kind: 'approval-mode', to: 'right' } },
    { key: 'mod+enter', command: 'page.composer.sendnow', when: 'composerFocus && turnRunning', surface: 'web' },
    { key: 'mod+shift+enter', command: 'page.thread.queue.sendall', when: '!terminalFocus', surface: 'web' },
    // The terminal's chords, while a terminal has the focus: each terminal is a tab of the bottom panel.
    { key: 'mod+n', command: 'page.panel.open', when: 'terminalFocus', surface: 'web', input: { kind: 'terminal', to: 'bottom' } },
    { key: 'mod+d', command: 'page.panel.open', when: 'terminalFocus', surface: 'web', input: { kind: 'terminal', beside: true } },
    { key: 'mod+w', command: 'page.tab.close', when: 'terminalFocus', surface: 'web' },
    { key: 'ctrl+alt+[', command: 'page.tab.step', when: 'terminalFocus && !isMac', surface: 'web', input: { step: -1 } },
    { key: 'ctrl+alt+]', command: 'page.tab.step', when: 'terminalFocus && !isMac', surface: 'web', input: { step: 1 } },
    { key: 'cmd+shift+[', command: 'page.tab.step', when: 'terminalFocus && isMac', surface: 'web', input: { step: -1 } },
    { key: 'cmd+shift+]', command: 'page.tab.step', when: 'terminalFocus && isMac', surface: 'web', input: { step: 1 } },
    // The usage page's chords.
    { key: 'c', command: 'page.usage.show', when: 'usagePageOpen && !editableFocus', surface: 'web', input: { choice: 'cost' } },
    { key: 't', command: 'page.usage.show', when: 'usagePageOpen && !editableFocus', surface: 'web', input: { choice: 'tokens' } },
    { key: 'l', command: 'page.usage.show', when: 'usagePageOpen && !editableFocus', surface: 'web', input: { choice: 'limits' } },
    { key: 'mod+shift+1', command: 'page.usage.show', when: 'usagePageOpen', surface: 'web', input: { choice: 'day' } },
    { key: 'mod+shift+2', command: 'page.usage.show', when: 'usagePageOpen', surface: 'web', input: { choice: 'week' } },
    { key: 'mod+shift+3', command: 'page.usage.show', when: 'usagePageOpen && !isMac', surface: 'web', input: { choice: 'month' } },
    { key: 'mod+shift+4', command: 'page.usage.show', when: 'usagePageOpen && !isMac', surface: 'web', input: { choice: 'quarter' } },
    { key: 'mod+alt+3', command: 'page.usage.show', when: 'usagePageOpen && isMac', surface: 'web', input: { choice: 'month' } },
    { key: 'mod+alt+4', command: 'page.usage.show', when: 'usagePageOpen && isMac', surface: 'web', input: { choice: 'quarter' } },
  ],
}

/** The keymap presets the shell knows without a setting: the first is `t3code`. */
export const builtinKeymapPresets: ReadonlyArray<KeymapPreset> = [t3codeKeymapPreset]
