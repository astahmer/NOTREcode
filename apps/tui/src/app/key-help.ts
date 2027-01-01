import { Match, type Schema } from 'effect'
import type { KeyPress } from '../input/keys.ts'
import type { Model } from './model.ts'
import { ApprovalAnswers } from './approval-answers.ts'
import { PromptHistory } from './prompt-history.ts'
import { ScreenRegistry } from './screens/index.ts'
import { ScreenSpecs } from './screens/spec.ts'
import { Text } from '../render/text.ts'
import { MentionsMenu } from './mentions.ts'
import { Slash } from './slash.ts'

/**
 * One hint: the keys and the verb they run as one group, so a footer never cuts `enter` from `send`. `keys` is drawn as
 * it is in the footer; the help page brackets it, as the cards and screens do for a key that is pressed.
 */
interface KeyHint {
  readonly keys: string
  readonly verb: string
}

/** What the keys act on now: the overlay or list on top, the card the thread waits on, else the focused panel. */
export type KeyContext = 'overlay' | 'slash' | 'mention' | 'card' | 'composer' | 'timeline' | 'sidebar'

/**
 * The page a screen's `?` opens (`screen:<id>:<row>:<section>`): that screen's own keys, and the place Esc puts the screen
 * back to. A screen's footer is one line and drops whole groups from its end, so most of what it takes lives only here.
 */
type ScreenHelpPage = `screen:${string}`

/**
 * The help overlay's pages: the keys of what is happening now, the keys of the whole context, then every key. `a` is
 * the reference page, as `man`'s `a` is; `c` is here, as K9s' `c` is the current view's help. A screen's page stands in
 * for `current` while a screen owns the keys, and remembers the row, so Esc can hand the screen back where it stood.
 */
export type HelpPage = 'current' | 'context' | 'all' | ScreenHelpPage

/** Where a screen's keys were asked for: which screen, and the row and section Esc hands back to it. */
interface ScreenPlace {
  readonly id: string
  readonly index: number
  readonly section: number
}

/** A screen's id never holds a colon, so the page reads back as three parts. */
const screenPrefix = 'screen:'

const screenPage = (screen: ScreenPlace): ScreenHelpPage => `${screenPrefix}${screen.id}:${screen.index}:${screen.section}`

/** The screen a page belongs to, or null for the three pages every context has. */
const screenPlaceOf = (page: HelpPage): ScreenPlace | null => {
  if (!page.startsWith(screenPrefix)) return null
  const [id, index, section] = page.slice(screenPrefix.length).split(':')
  if (id === undefined || id === '' || index === undefined || !/^\d+$/u.test(index)) return null
  return { id, index: Number(index), section: section !== undefined && /^\d+$/u.test(section) ? Number(section) : 0 }
}

/** The keys that need a chosen name, so a hint, a help row and a test all spell one key the same way. */
const keys = {
  tab: 'tab',
  shiftTab: 'shift+tab',
  enter: 'enter',
  escape: 'esc',
  pageUp: 'pgup',
  pageDown: 'pgdn',
  upDown: '↑↓',
  leftRight: '←→',
  word: 'ctrl/alt+←→',
  palette: 'ctrl+p',
  paletteAlt: 'ctrl+k',
  picker: 'ctrl+o',
  newThread: 'ctrl+n',
  search: 'ctrl+f',
  sidebar: 'ctrl+b',
  help: 'f1',
  suggestion: 'ctrl+1-3',
  newline: 'ctrl+j',
  editor: 'ctrl+g',
  quit: 'ctrl+q',
  interrupt: 'ctrl+c',
} as const

/** The keys column of the help page: wide enough for `home/end ctrl+a/e` and `meta+enter, ctrl+s`. */
const keysWidth = 20

const hint = (hintKeys: string, verb: string): KeyHint => ({ keys: hintKeys, verb })

/** What the footer joins its groups with. */
const separator = ' · '

const footerText = (hints: ReadonlyArray<KeyHint>) => hints.map(entry => `${entry.keys} ${entry.verb}`).join(separator)

/** The columns the footer hints take, as the view draws them. */
const footerCost = (hints: ReadonlyArray<KeyHint>) => Text.width(footerText(hints))

/** One drawn footer group: its text, the column it starts at, and the key it spells. */
interface FooterSpan {
  readonly text: string
  readonly at: number
  readonly keys: string
}

/** The footer's groups laid out from column 0, so the view draws them and a click lands on the group it names. */
const footerSpans = (hints: ReadonlyArray<KeyHint>): ReadonlyArray<FooterSpan> => {
  const spans: Array<FooterSpan> = []
  let at = 0
  for (const entry of hints) {
    const text = `${entry.keys} ${entry.verb}`
    spans.push({ text, at, keys: entry.keys })
    at += Text.width(text) + Text.width(separator)
  }
  return spans
}

/** The id dispatch takes for a hint spelling that stands for one press, or null for one that names a choice. */
const singleKey = (keys: string): string | null => {
  switch (keys) {
    case 'enter':
      return 'return'
    case 'esc':
      return 'escape'
    case 'tab':
      return 'tab'
    case 'meta+enter':
      return 'meta+return'
    case 'pgup':
      return 'pageup'
    case 'pgdn':
      return 'pagedown'
    case 'f1':
      return 'f1'
    default:
      return null
  }
}

/**
 * The key a click on a hint presses: what the group spells, when it spells one key. A choice (`↑↓`, `1-9`, `a r c x`)
 * presses nothing, so a click never guesses. The view makes only these groups hit targets; `update` runs them.
 */
const pressOf = (keys: string): KeyPress | null => {
  const named = singleKey(keys)
  if (named !== null) return { id: named, text: '' }
  if (/^(?:[a-z]|[?/])$/u.test(keys)) return { id: 'char', text: keys }
  return /^ctrl\+[a-z]$/u.test(keys) ? { id: keys, text: '' } : null
}

const isSteering = (model: Model) => model.run !== null && model.run.state !== 'waitingApproval'

const cardHints = (model: Model): ReadonlyArray<KeyHint> => {
  if (model.question !== null)
    return model.question.options.length === 0
      ? [hint(keys.enter, 'send'), hint(keys.tab, 'move'), hint(keys.escape, 'palette')]
      : [hint('1-9', 'pick'), hint(keys.enter, 'send'), hint(keys.tab, 'type'), hint(keys.escape, 'palette')]
  const answers = ApprovalAnswers.pending(model)
  if (model.pending !== null && answers !== undefined)
    return [...answers.map(each => hint(each.key, each.answer.label.toLowerCase())), hint(keys.escape, 'later')]
  if (model.pending !== null) return [hint('a', 'approve'), hint('r', 'reject'), hint(keys.escape, 'later')]
  return []
}

const composerHints = (model: Model): ReadonlyArray<KeyHint> => {
  const steering = isSteering(model)
  const commands = model.composer.text.startsWith('/') && !model.slash.dismissed
  return [
    // A walk through the sent prompts unwinds with Esc, so the footer says the draft is still there to come back to.
    ...(PromptHistory.walking(model) ? [hint(keys.escape, 'back to draft')] : []),
    hint(keys.enter, steering ? 'next step' : 'send'),
    ...(steering ? [hint('meta+enter', 'now')] : []),
    hint(keys.newline, 'newline'),
    ...(commands ? [hint('/', 'commands')] : []),
    hint(keys.tab, 'focus'),
    // With no text to type into, `?` asks for the keys; a draft keeps it as a character.
    ...(model.composer.text === '' ? [hint('?', 'keys')] : []),
    // No group for the suggested rows: each row they draw names its own key, and a group here would sit behind `? keys` in
    // a footer that drops whole groups from the end, so it could never be read.
  ]
}

/**
 * The threads list: the way out and what a row does, in priority order, since the footer has one line. Moving between
 * rows is what a list is for; renaming, archiving, restoring and swapping the rows listed are not obvious, so they are
 * named here. `v` swaps the list for the archived rows, where the same key restores what the cursor is on.
 */
const sidebarHints = (model: Model): ReadonlyArray<KeyHint> =>
  model.sidebar.searching
    ? [hint(keys.escape, 'clear search'), hint(keys.enter, 'open'), hint(keys.tab, 'focus')]
    : [
        hint(keys.escape, 'composer'),
        hint(keys.enter, 'open'),
        hint('/', 'search'),
        hint('r', 'rename'),
        hint(model.sidebar.archived ? 'u' : 'a', model.sidebar.archived ? 'restore' : 'archive'),
        ...(model.sidebar.archived ? [hint('P', 'delete')] : []),
        hint('v', model.sidebar.archived ? 'live' : 'archived'),
      ]

/** What a screen's keys do on the row the user is on; empty while it has no rows, so no key is advertised without one. */
const screenActionHints = (model: Model, id: string): ReadonlyArray<KeyHint> => {
  const overlay = model.overlay
  if (overlay._tag !== 'Screen' || overlay.id !== id || overlay.rows.length === 0) return []
  const spec = ScreenRegistry.of(id)
  const row = overlay.rows[overlay.index]
  return (spec?.actions ?? [])
    .filter(action => row === undefined || (action.appliesTo?.(row) ?? true))
    .map(action => hint(ScreenSpecs.keyLabel(action.key), action.confirm ? `${action.label} twice` : action.label))
}

const screenHints = (model: Model): ReadonlyArray<KeyHint> => {
  const overlay = model.overlay
  if (overlay._tag !== 'Screen') return []
  if (overlay.confirming !== null) return [hint('any key', 'cancels'), hint(ScreenSpecs.keyLabel(overlay.confirming.action), 'again to run it')]
  if (overlay.loading) return [hint(keys.escape, 'close')]
  const spec = ScreenRegistry.of(overlay.id)
  const navigation: ReadonlyArray<KeyHint> =
    overlay.rows.length === 0
      ? []
      : [
          hint(keys.upDown, 'move'),
          ...(ScreenSpecs.sections(overlay.rows).length > 1 ? [hint(keys.tab, 'section')] : []),
          ...(spec?.open === undefined ? [] : [hint(keys.enter, 'open')]),
        ]
  return [hint(keys.escape, 'close'), ...navigation, ...screenActionHints(model, overlay.id)]
}

const overlayHints = (model: Model): ReadonlyArray<KeyHint> =>
  Match.valueTags(model.overlay, {
    None: (): ReadonlyArray<KeyHint> => [],
    ModelMenu: () => [hint(keys.escape, 'cancel'), hint(keys.enter, 'save'), hint(keys.upDown, 'move'), hint(keys.leftRight, 'effort')],
    Palette: () => [hint(keys.escape, 'close'), hint(keys.enter, 'run'), hint(keys.upDown, 'move'), hint(keys.tab, 'move')],
    Picker: () => [hint(keys.escape, 'close'), hint(keys.enter, 'choose'), hint(keys.upDown, 'move'), hint(keys.tab, 'move')],
    StatusLinePicker: () => [hint(keys.escape, 'close'), hint(keys.enter, 'save'), hint('space', 'toggle'), hint(keys.upDown, 'move')],
    TuiModePicker: () => [hint(keys.escape, 'close'), hint(keys.enter, 'choose'), hint(keys.upDown, 'move')],
    CopyPicker: () => [hint(keys.escape, 'close'), hint(keys.enter, 'copy'), hint(keys.upDown, 'move')],
    FeedbackPicker: () => [hint(keys.escape, 'close'), hint(keys.enter, 'choose'), hint(keys.upDown, 'move')],
    Dialog: () => [hint(keys.tab, 'next'), hint(keys.enter, 'press'), hint('1-3', 'pick'), hint(keys.escape, 'cancel')],
    Help: () => [hint(keys.escape, 'close'), hint(keys.leftRight, 'page'), hint('c a', 'here, context')],
    OpForm: overlay => [hint(keys.escape, 'close'), hint(keys.enter, overlay.confirming ? 'run it' : 'run')],
    OpResult: overlay => [
      hint(keys.escape, overlay.screen === '' ? 'close' : 'back'),
      hint(keys.upDown, 'scroll'),
      hint(`${keys.pageUp} ${keys.pageDown}`, 'page'),
    ],
    Screen: () => screenHints(model),
  })

/** The context the keys act in: the overlay owns the keys, else an open completion list, else the focused panel. */
const contextOf = (model: Model): KeyContext => {
  if (model.overlay._tag !== 'None') return 'overlay'
  if (Slash.isOpen(model)) return 'slash'
  if (MentionsMenu.isOpen(model)) return 'mention'
  if (model.focus === 'card') return 'card'
  return model.focus
}

const contextTitle = (context: KeyContext): string => (context === 'overlay' ? 'overlay' : context)

/**
 * The keys of one context, in the order the footer prefers them: `esc` first when it unwinds something, then what the
 * panel does on enter, then what Tab changes. Only what dispatch takes there: a screen's key appears for the screen that
 * declares it, and only while it has a row to act on.
 */
const hintsOf = (model: Model, context: KeyContext = contextOf(model)): ReadonlyArray<KeyHint> => {
  switch (context) {
    case 'overlay':
      return overlayHints(model)
    case 'slash':
      return [hint(keys.escape, 'hide'), hint(keys.enter, 'run'), hint(keys.upDown, 'pick'), hint(keys.tab, 'next')]
    case 'mention':
      return [hint(keys.escape, 'hide'), hint(keys.enter, 'insert'), hint(keys.upDown, 'pick'), hint(keys.tab, 'next')]
    case 'card':
      return cardHints(model)
    case 'composer':
      // While the reverse search holds the keys, nothing else is dispatched: Esc keeps the draft, Enter hands the match on.
      return PromptHistory.searching(model)
        ? [hint(keys.escape, 'keep the draft'), hint(keys.enter, 'put the match in'), hint(keys.upDown, 'prev/next')]
        : composerHints(model)
    case 'timeline':
      // While the find bar holds the keys, Esc closes it and the arrows walk the matches: nothing else is dispatched.
      return model.find.searching
        ? [hint(keys.escape, 'close find'), hint(keys.enter, 'next match'), hint(keys.upDown, 'prev/next')]
        : [
            hint(keys.escape, 'composer'),
            hint(keys.enter, 'expand'),
            ...(model.selected === null ? [] : [hint('/', 'find')]),
            hint(keys.upDown, 'select'),
            hint(keys.tab, 'focus'),
            hint(keys.pageUp, 'scroll'),
          ]
    case 'sidebar':
      return sidebarHints(model)
  }
}

/** Moving a list's selection is what the list is for; its footer says how to leave it, not how to scroll it. */
const listedOverlay = (model: Model) =>
  model.overlay._tag === 'Palette' || model.overlay._tag === 'Picker' || model.overlay._tag === 'StatusLinePicker' || model.overlay._tag === 'TuiModePicker'

/** The footer's hints at `width` columns: whole groups only, in priority order, so `enter send` never splits. */
const footerHints = (model: Model, width: number): ReadonlyArray<KeyHint> => {
  const shown: Array<KeyHint> = []
  for (const entry of hintsOf(model)) {
    // The overlay lists and moves the user: its footer says how to leave it, not how to scroll what is already there.
    if (listedOverlay(model) && entry.verb === 'move') continue
    if (footerCost([...shown, entry]) > width) break
    shown.push(entry)
  }
  return shown
}

/** The keys this context shows, which a test checks against `update`'s dispatch. */
const contextKeys = (model: Model, context: KeyContext): ReadonlyArray<string> => hintsOf(model, context).map(entry => entry.keys)

/** One help row: the keys, and what they do. */
interface HelpRow {
  readonly keys: string
  readonly what: string
}

const toRow = (entry: KeyHint): HelpRow => ({ keys: `[${entry.keys}]`, what: entry.verb })

/** One row of the keys page: how the press is spelled there, and what it does. */
interface KeyRow {
  readonly spelling: string
  readonly what: string
}

/**
 * A key that runs an action the terminal already declares (`actions.ts`): the press sends that action's own input, so the
 * key and the call cannot drift. `ctrl+b` toggles the panes through `tui.panes.set`, and `ctrl+n` opens a new thread
 * through `tui.thread.select`, the same two commands a paired agent calls.
 */
interface KeyActionSpec {
  readonly _tag: 'action'
  /** The command id the press runs. */
  readonly id: string
  /** The input the press sends with it, read from the frame the press lands on. */
  readonly input: (model: Model) => Schema.Json
  /** The presses it answers: a `KeyPress` id, or the text of a printable press. */
  readonly keys: ReadonlyArray<string>
  readonly help: ReadonlyArray<KeyRow>
}

/**
 * A key that is a command of its own: a press no operation represents (opening the palette, the keys page, quitting), so
 * the controller declares one id for it and the press travels as its input. An agent is refused those by authority.
 */
interface KeyCommandSpec {
  readonly _tag: 'command'
  readonly id: string
  /** What the palette row and the tool description show. */
  readonly label: string
  /** The state paths the press changes. */
  readonly affects: ReadonlyArray<string>
  readonly keys: ReadonlyArray<string>
  readonly help: ReadonlyArray<KeyRow>
}

/** One binding of the keys the terminal answers, in the order the keys page lists them. */
export type KeyBinding = KeyActionSpec | KeyCommandSpec

/**
 * The terminal's key bindings, declared once as data next to the command each one runs: the keys page is generated from
 * this table, and a press resolves through it to a command id (apps/tui/src/app/ui-control.ts) instead of reaching the update
 * on its own. A key with no command here is a key nobody can replay, so `test/keys-through-controller.test.ts` fails on
 * one and names it.
 */
const keyBindings: ReadonlyArray<KeyBinding> = [
  {
    _tag: 'command',
    id: 'tui.key.palette',
    label: 'Open the command palette',
    affects: ['place', 'overlays'],
    keys: [keys.palette, keys.paletteAlt],
    help: [
      { spelling: keys.palette, what: 'palette: actions and every exposed operation' },
      { spelling: keys.paletteAlt, what: 'the palette too, except in the composer (there it deletes to the line end)' },
    ],
  },
  {
    _tag: 'command',
    id: 'tui.key.picker',
    label: 'Choose an agent or a model',
    affects: ['place', 'overlays'],
    keys: [keys.picker],
    help: [{ spelling: keys.picker, what: 'choose agent or model' }],
  },
  {
    _tag: 'action',
    id: 'tui.thread.select',
    input: () => ({ thread: null }),
    keys: [keys.newThread],
    help: [{ spelling: keys.newThread, what: 'new thread' }],
  },
  {
    _tag: 'command',
    id: 'tui.key.suggestion',
    label: 'Pick a suggested row',
    affects: ['composer.length'],
    keys: ['ctrl+1', 'ctrl+2', 'ctrl+3'],
    help: [{ spelling: keys.suggestion, what: 'a suggested row (a starter task), on an empty draft' }],
  },
  {
    _tag: 'command',
    id: 'tui.key.search',
    label: 'Search the threads',
    affects: ['focus'],
    keys: [keys.search],
    help: [{ spelling: keys.search, what: 'search threads' }],
  },
  {
    _tag: 'action',
    id: 'tui.panes.set',
    input: () => ({ mode: 'toggle' }),
    keys: [keys.sidebar],
    help: [{ spelling: keys.sidebar, what: 'toggle sidebar' }],
  },
  {
    _tag: 'command',
    id: 'tui.key.help',
    label: 'Show the keys',
    affects: ['place', 'overlays'],
    keys: [keys.help, '?'],
    help: [{ spelling: keys.help, what: 'these keys' }],
  },
  {
    _tag: 'command',
    id: 'tui.key.quit',
    label: 'Quit the terminal',
    affects: ['place'],
    keys: [keys.quit],
    help: [{ spelling: keys.quit, what: 'quit' }],
  },
  {
    _tag: 'command',
    id: 'tui.key.interrupt',
    label: 'Stop the run',
    affects: ['items.runs'],
    keys: [keys.interrupt],
    help: [{ spelling: keys.interrupt, what: 'stop the run, else clear the composer, else quit' }],
  },
]

/** The command keys `update` takes from any panel (`globalKey`, once nothing on top holds the keys). */
const globalHelp: ReadonlyArray<HelpRow> = keyBindings.flatMap(binding => binding.help.map(row => ({ keys: row.spelling, what: row.what })))

/** The composer's editing keys, from `updateComposer` and the field editor. */
const editorHelp: ReadonlyArray<HelpRow> = [
  { keys: keys.enter, what: 'send; while a turn runs, steer it at the next step' },
  { keys: 'meta+enter, ctrl+s', what: 'steer now (stops the model call)' },
  { keys: keys.newline, what: 'newline in the composer' },
  { keys: keys.editor, what: 'edit the draft in $VISUAL or $EDITOR; save and quit to bring it back' },
  { keys: keys.upDown, what: 'a message this thread sent: up on the first line, down on the last, the unsent draft after the newest one or on esc' },
  { keys: 'ctrl+r', what: 'search the messages this thread sent: enter puts the match in the composer, esc keeps the draft' },
  { keys: keys.word, what: 'by word; cmd+←/→ moves to the start/end of the line; shift+arrows select' },
  { keys: 'home/end, ctrl+e', what: 'line start/end; ctrl+a or cmd+a selects the whole draft' },
  { keys: 'alt+backspace, ctrl+w, alt+d', what: 'delete a word before or after the caret; ctrl+u/k delete to line start/end' },
  { keys: 'paste', what: '4+ lines collapse; click or enter expands' },
]

/** Keys that read differently by context, each with the context it is true in. */
const contextHelp: ReadonlyArray<HelpRow> = [
  { keys: keys.tab, what: 'move focus; except: commands list (next row), screen with sections (next section), question card (type)' },
  { keys: keys.escape, what: 'close what is on top, then the search or the command list; in the composer with nothing open, nothing' },
  {
    keys: `${keys.upDown} j k`,
    what: 'a list row, a thread, a timeline row; in the composer the arrows are the message history and, inside a multi-line draft, the caret',
  },
  { keys: '/', what: 'composer: commands; sidebar: thread search; transcript: find in this thread' },
  { keys: '?', what: 'the keys, with an empty composer (a draft keeps the ?)' },
  { keys: 'a r', what: 'the permission request card; a screen uses its own keys' },
  { keys: 'r a u v', what: 'a sidebar row: rename, archive, restore, and the filter that lists the archived threads' },
  { keys: keys.enter, what: 'composer sends; a list runs its row; the timeline folds a tool; a screen opens its thread' },
]

/** The timeline's keys, from `updateTimeline`. */
const timelineHelp: ReadonlyArray<HelpRow> = [
  { keys: '↑↓ j k', what: 'select a row' },
  { keys: 'g G', what: 'first row, back to the newest' },
  { keys: 'enter / space', what: 'expand or fold a tool row' },
  { keys: `${keys.pageUp} ${keys.pageDown} wheel`, what: 'scroll the timeline from any focus' },
  { keys: '/', what: 'find in this thread: enter and the arrows walk the matches, esc gives the reading place back' },
  { keys: 'mouse', what: 'click, wheel; shift+drag selects text' },
]

/**
 * A screen's keys as its page lists them: the way out, how the cursor and the sections move, the filter its `/` opens, and
 * every action it declares — a write says it takes a second press — then the keys the terminal binds anywhere. The screen
 * is not drawn while its page is up, so the page cannot know which row the cursor is on: it is a reference for the screen
 * rather than a promise for the row, which is what the footer underneath it is.
 */
const screenHelpRows = (id: string): ReadonlyArray<HelpRow> => {
  const spec = ScreenRegistry.of(id)
  if (spec === undefined) return globalHelp
  const own: ReadonlyArray<HelpRow> = [
    { keys: keys.escape, what: `close these keys, back to ${spec.title}` },
    { keys: `${keys.upDown} j k`, what: 'a row' },
    ...(spec.filter === undefined ? [] : [{ keys: '/', what: 'narrow the rows: the read runs again with what you type' }]),
    { keys: keys.tab, what: 'the next section, on a screen that groups its rows' },
    ...(spec.open === undefined ? [] : [{ keys: keys.enter, what: 'open the thread the row names' }]),
    ...spec.actions.map(action => ({ keys: ScreenSpecs.keyLabel(action.key), what: action.confirm ? `${action.label} twice` : action.label })),
  ]
  return [...own, ...globalHelp]
}

/** How a help page reads at a width: its title, its rows, and whether it needs more than one screen. */
interface HelpView {
  readonly title: string
  readonly rows: ReadonlyArray<HelpRow>
  readonly page: number
}

/**
 * A page of the keys: `current` is the keys the user is holding now, and a screen's page the keys of that screen. The
 * help overlay's own keys open for that page, so it lists the keys of the panel underneath, not `esc close` pointing at
 * itself.
 */
const pageOf = (model: Model, page: HelpPage, height: number, scroll: number): HelpView => {
  const place = screenPlaceOf(page)
  const context = model.overlay._tag === 'Help' ? contextOf({ ...model, overlay: { _tag: 'None' } }) : contextOf(model)
  const under = model.overlay._tag === 'Help' ? hintsOf({ ...model, overlay: { _tag: 'None' } }) : hintsOf(model)
  const currentRows = (): ReadonlyArray<HelpRow> =>
    under.length === 0 ? [{ keys: '', what: `nothing to act on in the ${contextTitle(context)}` }] : under.map(toRow)
  const pageRows = (): ReadonlyArray<HelpRow> => {
    if (place !== null) return screenHelpRows(place.id)
    if (page === 'current') return currentRows()
    return page === 'context' ? contextHelp : [...editorHelp, ...timelineHelp, ...globalHelp]
  }
  const rows = pageRows()
  const perPage = Math.max(1, height)
  const pages = Math.max(0, Math.ceil(rows.length / perPage) - 1)
  const shown = Math.min(Math.max(0, scroll), pages)
  return {
    title:
      place !== null
        ? `${ScreenRegistry.of(place.id)?.title ?? place.id} · this screen`
        : `${contextTitle(context)}${page === 'current' ? '' : page === 'context' ? ' · keys by context' : ' · all keys'}`,
    rows: rows.slice(shown * perPage, shown * perPage + perPage),
    page: shown,
  }
}

const pageKey = { current: 'c', context: 'a' } as const

/** The next page of the help overlay: forwards through current → context → all, and back to current from all. */
const nextPage = (page: HelpPage, delta: number): HelpPage => {
  const order: ReadonlyArray<HelpPage> = ['current', 'context', 'all']
  const index = order.indexOf(page)
  return order[Math.min(order.length - 1, Math.max(0, index + delta))] ?? 'current'
}

export class KeyHelp {
  static readonly keys = keys
  /** The keys the terminal binds, each with the command it runs: what a press resolves through. */
  static readonly bindings = keyBindings
  static readonly keysWidth = keysWidth
  static readonly context = contextOf
  static readonly title = contextTitle
  static readonly hints = hintsOf
  static readonly footer = footerHints
  static readonly contextKeys = contextKeys
  static readonly screenActions = screenActionHints
  static readonly global = globalHelp
  static readonly editor = editorHelp
  static readonly contexts = contextHelp
  static readonly timeline = timelineHelp
  static readonly page = pageOf
  static readonly pageKey = pageKey
  static readonly nextPage = nextPage
  /** The page a screen's `?` opens, and the place its Esc hands back to the screen. */
  static readonly screenPage = screenPage
  static readonly screenPlace = screenPlaceOf
  static readonly cost = footerCost
  static readonly footerText = footerText
  static readonly spans = footerSpans
  static readonly press = pressOf
}
