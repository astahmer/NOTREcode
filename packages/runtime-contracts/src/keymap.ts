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
  key: Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^\S*$/u)).annotate({
    title: 'Key',
    description:
      'The chord: Mod+B or mod+b on the web (Mod is Cmd on Apple, Ctrl elsewhere), ctrl+s in the TUI. Case-insensitive on the web. Empty in `web.keymapBindings`: the command keeps no key (Unassign).',
  }),
  title: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(80))).annotate({
    title: 'Title',
    description: 'What the Keybindings settings list calls the action, such as Toggle sidebar. Absent: a name read from the command id.',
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
    if (binding.surface === 'tui' || binding.key === '') return undefined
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
 * - an override replaces every preset binding of the same action (command and input, `keymapActionId`) and comes first,
 *   so it also wins a key a preset gave another command; the last override of an action comes first; one with an empty
 *   key leaves the action without a key;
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
  const overridden = new Set(overrides.map(keymapActionId))
  const base = (chosen?.bindings ?? []).filter(binding => applies(binding) && !overridden.has(keymapActionId(binding)))
  return { surface: input.surface, preset: chosen?.id ?? null, bindings: [...overrides.filter(binding => binding.key !== ''), ...base] }
}

const canonicalJson = (value: Schema.Json): string =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? `{${Object.entries(value)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry ?? null)}`)
        .join(',')}}`
    : Array.isArray(value)
      ? `[${value.map(canonicalJson).join(',')}]`
      : JSON.stringify(value)

/**
 * The action a binding runs, whatever key it has: its command and its input (`page.usage.show {"choice":"limits"}`). A
 * person's binding replaces the preset bindings of the same action, so one action keeps one row in the Keybindings list.
 */
export const keymapActionId = (binding: Pick<KeymapBinding, 'command' | 'input'>): string =>
  binding.input === undefined || Object.keys(binding.input).length === 0 ? binding.command : `${binding.command} ${canonicalJson(binding.input)}`

/** A name read from a command id and its input, for a binding with no `title`: `page.usage.show` + limits → Usage show: limits. */
const titleFromCommand = (binding: Pick<KeymapBinding, 'command' | 'input'>): string => {
  const words = binding.command
    .replace(/^page\./u, '')
    .split(/[.\-_]/u)
    .filter(word => word !== '')
  const name = words.join(' ')
  const head = name === '' ? binding.command : `${name.charAt(0).toUpperCase()}${name.slice(1)}`
  const values = Object.values(binding.input ?? {}).filter(
    (value): value is string | number | boolean => ['string', 'number', 'boolean'].includes(typeof value) && value !== '{threadId}',
  )
  return values.length === 0 ? head : `${head}: ${values.join(', ')}`
}

/** Where a row's key comes from: the active preset (`Default`) or the person's own binding (`Custom`). */
export type KeymapRowSource = 'Default' | 'Custom'

/** One action of the Keybindings settings list: what it is called, its keys now and by default, and keys it shares. */
export interface KeymapRow {
  readonly id: string
  readonly title: string
  readonly command: string
  readonly input: Readonly<Record<string, Schema.Json>> | undefined
  /** The `when` a new key is written with: the preset's, without its platform terms, so it works on every keyboard. */
  readonly when: string | undefined
  readonly keys: ReadonlyArray<string>
  readonly defaultKeys: ReadonlyArray<string>
  readonly source: KeymapRowSource
  /** Unassigned by the person: the action keeps no key. */
  readonly unassigned: boolean
  /** The titles of the other rows that answer one of the same keys in the same context. */
  readonly conflicts: ReadonlyArray<string>
}

const platformTerms = /^!?isMac$/u

const portableWhen = (when: string | undefined): string | undefined => {
  if (when === undefined || when.includes('||')) return when
  const terms = when
    .split('&&')
    .map(term => term.trim())
    .filter(term => term !== '' && !platformTerms.test(term))
  return terms.length === 0 ? undefined : terms.join(' && ')
}

/**
 * The Keybindings settings list: one row per action of the active preset's web bindings and of the person's own
 * (`web.keymapBindings`), in the preset's order, the person's other actions after them.
 */
export const keymapRows = (input: {
  readonly preset: ReadonlyArray<KeymapBinding>
  readonly overrides: ReadonlyArray<KeymapBinding>
}): ReadonlyArray<KeymapRow> => {
  const web = (binding: KeymapBinding) => binding.surface === 'web' || binding.surface === 'any'
  const order: Array<string> = []
  const defaults = new Map<string, ReadonlyArray<KeymapBinding>>()
  for (const binding of input.preset.filter(web)) {
    const id = keymapActionId(binding)
    if (!defaults.has(id)) order.push(id)
    defaults.set(id, [...(defaults.get(id) ?? []), binding])
  }
  const own = new Map<string, KeymapBinding>()
  for (const binding of input.overrides.filter(web)) {
    const id = keymapActionId(binding)
    if (!defaults.has(id) && !own.has(id)) order.push(id)
    own.set(id, binding)
  }
  const drafts = order.map(id => {
    const preset = defaults.get(id) ?? []
    const mine = own.get(id)
    const first = mine ?? preset[0]
    const named = preset.find(binding => binding.title !== undefined)?.title ?? mine?.title
    return {
      id,
      title: named ?? (first === undefined ? id : titleFromCommand(first)),
      command: first?.command ?? id,
      input: first?.input,
      when: mine?.when ?? portableWhen(preset[0]?.when),
      keys: mine === undefined ? preset.map(binding => binding.key) : mine.key === '' ? [] : [mine.key],
      defaultKeys: preset.map(binding => binding.key),
      source: mine === undefined ? ('Default' as const) : ('Custom' as const),
      unassigned: mine?.key === '',
      whens: mine === undefined ? preset.map(binding => binding.when ?? '') : [mine.when ?? ''],
    }
  })
  return drafts.map(({ whens, ...row }) => ({
    ...row,
    conflicts: drafts
      .filter(
        other =>
          other.id !== row.id &&
          other.keys.some((key, at) =>
            row.keys.some((mine, me) => normalizeWebKey(key) === normalizeWebKey(mine) && (other.whens[at] ?? '') === (whens[me] ?? '')),
          ),
      )
      .map(other => other.title),
  }))
}

const withoutAction = (overrides: ReadonlyArray<KeymapBinding>, row: KeymapRow) => overrides.filter(binding => keymapActionId(binding) !== row.id)

const ownBinding = (row: KeymapRow, key: string): KeymapBinding => ({
  key,
  command: row.command,
  surface: 'web',
  ...(row.when === undefined ? {} : { when: row.when }),
  ...(row.input === undefined ? {} : { input: row.input }),
})

/** `web.keymapBindings` with the row's action on `key` instead of its keys now. */
export const keymapRebind = (overrides: ReadonlyArray<KeymapBinding>, row: KeymapRow, key: string): ReadonlyArray<KeymapBinding> => [
  ...withoutAction(overrides, row),
  ownBinding(row, key),
]

/** `web.keymapBindings` with the row's action left without a key. */
export const keymapUnassign = (overrides: ReadonlyArray<KeymapBinding>, row: KeymapRow): ReadonlyArray<KeymapBinding> => [
  ...withoutAction(overrides, row),
  ownBinding(row, ''),
]

/** `web.keymapBindings` without the person's binding of the row's action: the preset's keys come back. */
export const keymapReset = (overrides: ReadonlyArray<KeymapBinding>, row: KeymapRow): ReadonlyArray<KeymapBinding> => withoutAction(overrides, row)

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
    { title: 'Sidebar: Toggle', key: 'mod+b', command: 'page.sidebar.collapse', when: '!terminalFocus', surface: 'web', input: { side: 'left' } },
    { title: 'Right Panel: Toggle', key: 'mod+alt+b', command: 'page.sidebar.collapse', when: '!terminalFocus', surface: 'web', input: { side: 'right' } },
    { title: 'Terminal: Toggle', key: 'mod+j', command: 'page.layout.bottom.toggle', surface: 'web' },
    { title: 'Diff: Toggle', key: 'mod+d', command: 'page.panel.open', when: '!terminalFocus', surface: 'web', input: { kind: 'review', to: 'right' } },
    { title: 'Preview: Toggle', key: 'mod+shift+j', command: 'page.panel.open', surface: 'web', input: { kind: 'agent-browser', to: 'right' } },
    { title: 'File Picker: Toggle', key: 'mod+p', command: 'page.panel.open', surface: 'web', input: { kind: 'files', to: 'right' } },
    { title: 'Usage: Toggle', key: 'mod+u', command: 'page.panel.open', surface: 'web', input: { kind: 'usage', to: 'main' } },
    { title: 'Chat: Find', key: 'mod+f', command: 'page.thread.find', surface: 'web' },
    { title: 'Navigation: Back', key: 'mod+[', command: 'page.history.back', when: '!terminalFocus', surface: 'web' },
    { title: 'Navigation: Forward', key: 'mod+]', command: 'page.history.forward', when: '!terminalFocus', surface: 'web' },
    { title: 'Chat: New', key: 'mod+n', command: 'page.thread.new', when: '!terminalFocus', surface: 'web' },
    { title: 'Chat: New', key: 'mod+shift+o', command: 'page.thread.new', when: '!terminalFocus', surface: 'web' },
    { title: 'Model Picker: Toggle', key: 'mod+shift+m', command: 'page.picker.open', surface: 'web' },
    { title: 'Thread: Previous', key: 'mod+shift+[', command: 'page.thread.previous', when: '!terminalFocus', surface: 'web' },
    { title: 'Thread: Next', key: 'mod+shift+]', command: 'page.thread.next', when: '!terminalFocus', surface: 'web' },
    {
      title: 'Copy Link: Right Panel or Thread',
      key: 'mod+shift+c',
      command: 'page.thread.copy',
      surface: 'web',
      input: { threadId: '{threadId}', what: 'link' },
    },
    { title: 'Thread: Settle', key: 'mod+shift+s', command: 'page.thread.mark', surface: 'web', input: { threadId: '{threadId}', mark: 'done' } },
    { title: 'Thread: Pin', key: 'mod+shift+p', command: 'page.thread.mark', surface: 'web', input: { threadId: '{threadId}', mark: 'pin' } },
    { title: 'Right Panel: Close', key: 'mod+w', command: 'page.tab.close', when: '!terminalFocus', surface: 'web' },
    { title: 'Reopen Closed Tab', key: 'mod+shift+t', command: 'page.tab.reopen', surface: 'web' },
    { title: 'Composer: Stash', key: 'mod+s', command: 'page.notret3stash.stash', when: '!terminalFocus', surface: 'web' },
    // The composer's chords: a key opens the same menu its chip does; nothing is chosen for the person.
    { title: 'Composer: Host', key: 'mod+shift+h', command: 'page.threads.startmenu', when: '!terminalFocus', surface: 'web', input: { menu: 'host' } },
    {
      title: 'Composer: Workspace',
      key: 'mod+shift+x',
      command: 'page.threads.startmenu',
      when: '!terminalFocus',
      surface: 'web',
      input: { menu: 'workspace' },
    },
    { title: 'Composer: Branch', key: 'mod+shift+g', command: 'page.threads.startmenu', when: '!terminalFocus', surface: 'web', input: { menu: 'branch' } },
    { title: 'Composer: Effort', key: 'mod+shift+e', command: 'page.palette.open', when: '!terminalFocus', surface: 'web', input: { query: 'Effort: ' } },
    {
      title: 'Composer: Mode',
      key: 'mod+shift+a',
      command: 'page.panel.open',
      when: '!terminalFocus',
      surface: 'web',
      input: { kind: 'approval-mode', to: 'right' },
    },
    {
      title: 'Composer: Opposite Queue or Steer Action',
      key: 'mod+enter',
      command: 'page.composer.sendnow',
      when: 'composerFocus && turnRunning',
      surface: 'web',
    },
    { title: 'Queue: Send First Queued Message', key: 'mod+shift+enter', command: 'page.thread.queue.sendall', when: '!terminalFocus', surface: 'web' },
    // The terminal's chords, while a terminal has the focus: each terminal is a tab of the bottom panel.
    { title: 'Terminal: New', key: 'mod+n', command: 'page.panel.open', when: 'terminalFocus', surface: 'web', input: { kind: 'terminal', to: 'bottom' } },
    { title: 'Terminal: Split', key: 'mod+d', command: 'page.panel.open', when: 'terminalFocus', surface: 'web', input: { kind: 'terminal', beside: true } },
    { title: 'Terminal: Close', key: 'mod+w', command: 'page.tab.close', when: 'terminalFocus', surface: 'web' },
    { title: 'Terminal: Previous', key: 'ctrl+alt+[', command: 'page.tab.step', when: 'terminalFocus && !isMac', surface: 'web', input: { step: -1 } },
    { title: 'Terminal: Next', key: 'ctrl+alt+]', command: 'page.tab.step', when: 'terminalFocus && !isMac', surface: 'web', input: { step: 1 } },
    { title: 'Terminal: Previous', key: 'cmd+shift+[', command: 'page.tab.step', when: 'terminalFocus && isMac', surface: 'web', input: { step: -1 } },
    { title: 'Terminal: Next', key: 'cmd+shift+]', command: 'page.tab.step', when: 'terminalFocus && isMac', surface: 'web', input: { step: 1 } },
    // The usage page's chords.
    { title: 'Usage: Cost', key: 'c', command: 'page.usage.show', when: 'usagePageOpen && !editableFocus', surface: 'web', input: { choice: 'cost' } },
    { title: 'Usage: Tokens', key: 't', command: 'page.usage.show', when: 'usagePageOpen && !editableFocus', surface: 'web', input: { choice: 'tokens' } },
    { title: 'Usage: Limits', key: 'l', command: 'page.usage.show', when: 'usagePageOpen && !editableFocus', surface: 'web', input: { choice: 'limits' } },
    { title: 'Usage: Period: Past 24h', key: 'mod+shift+1', command: 'page.usage.show', when: 'usagePageOpen', surface: 'web', input: { choice: 'day' } },
    { title: 'Usage: Period: 7 days', key: 'mod+shift+2', command: 'page.usage.show', when: 'usagePageOpen', surface: 'web', input: { choice: 'week' } },
    {
      title: 'Usage: Period: 30 days',
      key: 'mod+shift+3',
      command: 'page.usage.show',
      when: 'usagePageOpen && !isMac',
      surface: 'web',
      input: { choice: 'month' },
    },
    {
      title: 'Usage: Period: 90 days',
      key: 'mod+shift+4',
      command: 'page.usage.show',
      when: 'usagePageOpen && !isMac',
      surface: 'web',
      input: { choice: 'quarter' },
    },
    {
      title: 'Usage: Period: 30 days',
      key: 'mod+alt+3',
      command: 'page.usage.show',
      when: 'usagePageOpen && isMac',
      surface: 'web',
      input: { choice: 'month' },
    },
    {
      title: 'Usage: Period: 90 days',
      key: 'mod+alt+4',
      command: 'page.usage.show',
      when: 'usagePageOpen && isMac',
      surface: 'web',
      input: { choice: 'quarter' },
    },
  ],
}

/** The keymap presets the shell knows without a setting: the first is `t3code`. */
export const builtinKeymapPresets: ReadonlyArray<KeymapPreset> = [t3codeKeymapPreset]
