import type { Thread } from '@notrecode/threads/contracts'
import { Option, Result, Schema } from 'effect'
import { Canvas } from '../render/screen.ts'
import { FieldEdit } from './field.ts'
import { Layout } from './layout.ts'
import { Lists } from './lists.ts'
import type { Model, Msg } from './model.ts'
import { PromptHistory } from './prompt-history.ts'
import { ScreenRegistry } from './screens/index.ts'
import type { Frame } from './view.ts'

/**
 * The terminal's own actions, declared once as data: the things a paired agent may do to a running `notre tui`, next
 * to the Messages each one sends. The same list is what `tui.tools` describes and `tui.call` runs, so the channel needs
 * no code the terminal does not already run for a key. (`@notrecode/webmcp` makes the same bet on the page's `PageAction`.)
 *
 * A person's decisions stay out of it: the palette's approve, reject, steer, interrupt and quit rows are refused here,
 * exactly as the web channel refuses an approval, a review and the send, so an agent cannot answer a parked gate.
 */

/** One action a paired agent takes, as `tui.tools` reports it: the shape a tool catalog entry has. */
export interface TuiActionTool {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly readOnly: boolean
  readonly consequential: boolean
  readonly inputSchema: Schema.Json
}

interface TuiActionFields {
  /** `tui.screen.open`; never `tui.tools`, `tui.call` or `tui.pair`, which are the channel's own operations. */
  readonly name: string
  readonly title: string
  readonly description: string
  readonly readOnly: boolean
  readonly consequential: boolean
  readonly inputSchema: Schema.Json
}

/** A call that changes the terminal: the Messages it sends, or the text saying why its input was refused. */
interface TuiDispatchAction extends TuiActionFields {
  readonly kind: 'dispatch'
  /**
   * The Schema `inputSchema` was derived from, so the same declaration can also be a `ui-control` command: a command
   * needs the Schema its input decodes with, and one declaration has to serve both the tool and the command.
   */
  readonly schema: Schema.Top
  readonly messages: (input: Schema.Json, model: Model) => ReadonlyArray<Msg> | string
}

/** A call that reads the terminal: the frame as the person sees it, and nothing dispatched. */
interface TuiReadAction extends TuiActionFields {
  readonly kind: 'read'
  readonly read: (frame: Frame) => string
}

export type TuiAction = TuiDispatchAction | TuiReadAction

/** The palette rows a person answers with: deciding a parked call or ending the session. */
const humanOnly: ReadonlySet<string> = new Set(['approve', 'reject', 'steer-now', 'interrupt', 'quit', 'pairing', 'editor'])

const asJson = Schema.decodeUnknownOption(Schema.Json)

/** The JSON Schema below a call's input, as bounded JSON: the shape `tui.tools` publishes and a catalog entry holds. */
const inputSchemaOf = (input: Schema.Top): Schema.Json => Option.getOrElse(asJson(Schema.toJsonSchemaDocument(input).schema), () => ({ type: 'object' }))

const emptyInput = inputSchemaOf(Schema.Struct({}))

const described = (action: TuiAction): TuiActionTool => ({
  name: action.name,
  title: action.title,
  description: action.description,
  readOnly: action.readOnly,
  consequential: action.consequential,
  inputSchema: action.inputSchema,
})

/**
 * Declares a dispatch action: `messages` receives the decoded input and the model the call runs against, which is what
 * lets a refusal name the screens, threads and palette rows this terminal actually offers.
 */
const dispatchAction = <S extends Schema.Top & Schema.ConstraintDecoder<unknown>>(options: {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly input: S
  readonly readOnly?: boolean
  readonly messages: (input: S['Type'], model: Model) => ReadonlyArray<Msg> | string
}): TuiDispatchAction => {
  const decode = Schema.decodeUnknownResult(options.input)
  const readOnly = options.readOnly ?? false
  return {
    kind: 'dispatch',
    name: options.name,
    schema: options.input,
    title: options.title,
    description: options.description,
    readOnly,
    consequential: !readOnly,
    inputSchema: inputSchemaOf(options.input),
    messages: (input, model) =>
      Result.match(decode(input), {
        onFailure: error => `the input does not match ${options.name}: ${error.message}`,
        onSuccess: decoded => options.messages(decoded, model),
      }),
  }
}

/** Declares a read action: no input, and the frame's own text as the answer. */
const readAction = (options: {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly read: (frame: Frame) => string
}): TuiAction => ({
  kind: 'read',
  name: options.name,
  title: options.title,
  description: options.description,
  readOnly: true,
  consequential: false,
  inputSchema: emptyInput,
  read: options.read,
})

/** Opens a screen this connection offers, validated against the registry the palette reads. */
const openScreen = dispatchAction({
  name: 'tui.screen.open',
  title: 'Open a terminal screen',
  description:
    'Opens one of the terminal screens this connection offers — health, checkpoints, workspaces, processes, usage, plugins, accounts, team, portals, budgets, or one a plugin declares — and loads what it reads. `tui.tools` names the screens in effect.',
  input: Schema.Struct({ screen: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64)) }),
  messages: (input, model) => {
    const screens = ScreenRegistry.entries(model)
    if (!screens.some(screen => screen.id === input.screen))
      return `unknown screen ${input.screen}: this terminal offers ${screens.map(screen => screen.id).join(', ')}`
    return [{ _tag: 'ScreenOpen', id: input.screen }]
  },
})

/** The Escape key's own Message: what closes the overlay this terminal has open. */
const escape: Msg = { _tag: 'Input', event: { _tag: 'Key', key: { id: 'escape', text: '' } } }

/**
 * Closes the screen a call or a palette row opened, so a driver is never trapped behind it: the same Message Escape
 * sends. A screen whose filter line is being typed in takes two presses (the filter first, the screen next), exactly as a
 * person's do.
 */
const closeScreen = dispatchAction({
  name: 'tui.screen.close',
  title: 'Close the open screen',
  description:
    'Closes the screen or palette this terminal has open, exactly as pressing Escape does, and goes back to the thread it covered, so the composer and the keys come back. Runs only when the person asked.',
  input: Schema.Struct({}),
  messages: (_input, model) => {
    if (model.overlay._tag === 'None') return 'this terminal shows no screen: the thread already has the keys'
    return model.overlay._tag === 'Screen' && model.overlay.filtering ? [escape, escape] : [escape]
  },
})

/**
 * Narrows the open screen by a query, without a keyboard: the same read `/` and the filter line's keystrokes start, so a
 * driver reads the rows a query keeps instead of pushing key events into a terminal it does not own. It leaves the line
 * itself alone, so the caller can act on the rows it kept (`tui.screen.act`) rather than being asked for an Enter it
 * cannot press. A read of the screen it names: nothing outside this terminal changes.
 */
const filterScreen = dispatchAction({
  name: 'tui.screen.filter',
  title: 'Narrow the open screen’s rows',
  description:
    'Narrows the rows of the screen this terminal has open by a query, exactly as typing it into that screen’s filter line does (`memory.search`, `traces.list` with an error filter), and loads the answer. An empty query asks the load again, which brings the whole list back, as Escape on the line does. It names the screen it filters, so it never narrows one the caller did not mean; types nothing into the composer and sends nothing.',
  input: Schema.Struct({
    screen: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64)),
    query: Schema.String.check(Schema.isMaxLength(512)),
  }),
  messages: (input, model) => {
    if (model.overlay._tag !== 'Screen') return 'this terminal shows no screen: `tui.screen.open` opens one, and its filter narrows from there'
    if (model.overlay.id !== input.screen) return `the ${input.screen} screen is not open: this terminal shows ${model.overlay.id}`
    const spec = ScreenRegistry.of(input.screen)
    if (spec?.filter === undefined)
      return `the ${spec?.title ?? input.screen} screen declares no filter: \`/\` narrows only a screen that declares one, so open the one you meant with \`tui.screen.open\``
    return [{ _tag: 'ScreenFilter', screen: input.screen, query: input.query }]
  },
})

/** Opens one thread the sidebar already lists, the same as choosing its row. */
const selectThread = dispatchAction({
  name: 'tui.thread.select',
  title: 'Select a thread',
  description:
    'Opens one thread this connection already lists, exactly as choosing its row in the sidebar; `null` opens a new thread. A thread the connection has not listed is refused rather than invented.',
  input: Schema.Struct({ thread: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))) }),
  messages: (input, model) => {
    if (input.thread === null || model.threads.some(thread => thread.id === input.thread)) return [{ _tag: 'ThreadSelect', id: input.thread }]
    const listed = model.threads.slice(0, 5).map(thread => thread.id)
    return `unknown thread ${input.thread}: the sidebar lists ${model.threads.length} threads, ${listed.join(', ')}${model.threads.length > listed.length ? ', …' : ''}`
  },
})

/**
 * The three thread commands on one sidebar row: rename, archive, restore. Each names the row it acts on, so a caller
 * never falls back on the thread the transcript happens to hold, and a thread the sidebar does not list is refused.
 */
const rowThreads = (model: Model): ReadonlyArray<Thread> => [...model.threads, ...model.archivedThreads]

const rowThreadRefusal = (model: Model, thread: string): string | null => {
  const listed = rowThreads(model)
  if (listed.some(row => row.id === thread)) return null
  const named = listed.slice(0, 5).map(row => row.id)
  return `unknown thread ${thread}: the sidebar lists ${listed.length} threads, ${named.join(', ')}${listed.length > named.length ? ', …' : ''}`
}

const renameThreadCommand = dispatchAction({
  name: 'tui.thread.rename',
  title: 'Rename a thread',
  description:
    'Opens `threads.rename` for one thread the sidebar lists, its id taken from that row; the person types the new title and presses Enter, so nothing is renamed here. Runs only when the person asked.',
  input: Schema.Struct({ thread: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)) }),
  messages: (input, model) => {
    const refusal = rowThreadRefusal(model, input.thread)
    return refusal ?? [{ _tag: 'ThreadRename', thread: input.thread }]
  },
})

const archiveThreadCommand = dispatchAction({
  name: 'tui.thread.archive',
  title: 'Archive a thread',
  description:
    'Archives one live thread the sidebar lists, exactly as pressing `a` on its row does: archived from the lists, only reads, nothing deleted, and `tui.thread.restore` reverses it. Runs only when the person asked.',
  input: Schema.Struct({ thread: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)) }),
  messages: (input, model) => {
    const refusal = rowThreadRefusal(model, input.thread)
    return refusal ?? [{ _tag: 'ThreadArchive', thread: input.thread }]
  },
})

const restoreThreadCommand = dispatchAction({
  name: 'tui.thread.restore',
  title: 'Restore an archived thread',
  description:
    'Restores one archived thread the sidebar lists (the `v` filter shows those rows), as pressing `u` on its row does. Runs only when the person asked.',
  input: Schema.Struct({ thread: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)) }),
  messages: (input, model) => {
    const refusal = rowThreadRefusal(model, input.thread)
    return refusal ?? [{ _tag: 'ThreadRestore', thread: input.thread }]
  },
})

/** The frame as the person sees it: the one read action, and no draft or model field behind it. */
const readFrame = readAction({
  name: 'tui.frame.read',
  title: 'Read the visible frame',
  description:
    'The terminal as the person sees it now: every cell drawn on the last frame, as text. Read-only; it answers no model field the screen does not draw.',
  read: frame => Canvas.toPlainText(frame.screen),
})

/** Types into the composer without sending: the person still presses Enter. */
const typeInComposer = dispatchAction({
  name: 'tui.composer.type',
  title: 'Type into the composer',
  description: 'Appends text to the composer at the caret, as typing would. It never sends the message: the person reviews it and presses Enter.',
  input: Schema.Struct({ text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(16_384)) }),
  messages: input => [{ _tag: 'ComposerType', text: input.text }],
})

export const composerEdit = dispatchAction({
  name: 'tui.composer.edit',
  title: 'Edit the draft selection',
  description: 'Moves or extends the draft selection, selects all, or deletes text. Never sends the draft. Runs only when the person asked.',
  input: FieldEdit,
  messages: (edit, model) =>
    model.overlay._tag === 'None' && !model.find.searching && !PromptHistory.searching(model) && Layout.of(model).focus === 'composer'
      ? [{ _tag: 'ComposerEdit', edit }]
      : 'Focus the composer and close overlays or searches before editing the draft.',
})

/** `/vim` as a command: switches modal Vim editing and writes `tui.composer.vim` through `config.set`. */
const composerVim = dispatchAction({
  name: 'tui.composer.vim',
  title: 'Set Vim mode in the composer',
  description:
    "Turns Vim editing in the composer on (`enabled: true`: normal mode, then the setting `tui.composer.vim` is written through `config.set`) or off (`false`: plain typing). The same toggle `/vim` runs, and the mode and pending command are readable as data in `islands['tui.vim']`.",
  input: Schema.Struct({ enabled: Schema.Boolean }),
  messages: input => [{ _tag: 'SetVim', enabled: input.enabled }],
})

/** `/raw` as a command: switches the transcript between rich Markdown and plain source text for clean selection. */
const transcriptRaw = dispatchAction({
  name: 'tui.transcript.raw',
  title: 'Show the transcript as raw text',
  description:
    "Turns the transcript raw (`enabled: true`: message text and Markdown source are shown without rich formatting for clean terminal selection) or restores rich rendering (`false`). The same toggle `/raw` runs, and the mode is readable as data in `islands['tui.transcript']`.",
  input: Schema.Struct({ enabled: Schema.Boolean }),
  messages: input => [{ _tag: 'SetRaw', enabled: input.enabled }],
})

/** `/tui` as a command: chooses what bare `notre` opens on the next launch and writes `cli.defaultInterface`. */
const setInterfaceMode = dispatchAction({
  name: 'tui.interface.set',
  title: 'Choose the terminal interface for the next launch',
  description:
    "Chooses what bare `notre` opens on the next launch: `repl` is the Scrollback line interface with native terminal copy, paste and scrollback, `tui` the Fullscreen terminal UI. Writes `cli.defaultInterface` through `config.set` without changing this session; `/tui` opens the same choice as a picker, and the preference is readable as data in `islands['tui.interface']`.",
  input: Schema.Struct({ mode: Schema.Literals(['repl', 'tui']) }),
  messages: input => [{ _tag: 'SetInterfaceMode', mode: input.mode }],
})

/**
 * The prompt history, as the three commands the composer's keys run: walking back and forward through the prompts this
 * thread sent, and searching them. Each sends the key press that already does it (`up`, `down`, `Ctrl+R`), so a command and
 * a keystroke are one path, and none of them types a message or decides anything: what they recall still waits for Enter.
 */
/** Why the history commands do not apply to this frame, or `undefined` when the composer has the keys. */
const historyRefusal = (model: Model): string | undefined => {
  if (model.focus !== 'composer' || model.overlay._tag !== 'None') return 'the composer takes the history keys only with no overlay open: press esc first'
  return PromptHistory.prompts(model).length === 0 ? 'this thread has sent no message yet: send one, and this walks back through them' : undefined
}

const historyKey = (id: string): ReadonlyArray<Msg> => [{ _tag: 'Input', event: { _tag: 'Key', key: { id, text: '' } } }]

const historyPreviousCommand = dispatchAction({
  name: 'tui.composer.history.previous',
  title: 'Recall the previous message',
  description:
    'Walks one message back through the ones this thread sent, newest first, exactly as `up` does on the composer’s first line, keeping the unsent draft to come back to. Types nothing and sends nothing.',
  input: Schema.Struct({}),
  messages: (_input, model) => historyRefusal(model) ?? historyKey('up'),
})

const historyNextCommand = dispatchAction({
  name: 'tui.composer.history.next',
  title: 'Recall the next message',
  description:
    'Walks one message forward, and past the newest one it restores the unsent draft the walk started from, exactly as `down` on the composer’s last line does. Types nothing and sends nothing.',
  input: Schema.Struct({}),
  messages: (_input, model) => {
    const refusal = historyRefusal(model)
    if (refusal !== undefined) return refusal
    return PromptHistory.walking(model) ? historyKey('down') : 'no walk through the messages is running: `tui.composer.history.previous` starts one'
  },
})

const historySearchCommand = dispatchAction({
  name: 'tui.composer.history.search',
  title: 'Search the messages this thread sent',
  description:
    'Opens the reverse search over the messages this thread sent, as `Ctrl+R` does: the person types a fuzzy query, the arrows walk the matches, Enter puts one in the composer and Esc restores the draft. The status line shows the query and the match. Types nothing and sends nothing.',
  input: Schema.Struct({}),
  messages: (_input, model) => historyRefusal(model) ?? historyKey('ctrl+r'),
})

/** Runs one palette row by its key, except the rows a person decides with. */
const runPaletteRow = dispatchAction({
  name: 'tui.palette.run',
  title: 'Run a palette action',
  description:
    'Runs one command-palette row by its key, exactly as choosing it would — new thread, search, a screen (`screen:<id>`), a plugin’s command. The rows that decide or end something (approve, reject, steer now, stop, quit) are refused: a person answers those.',
  input: Schema.Struct({ action: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64)) }),
  messages: (input, model) => {
    if (humanOnly.has(input.action)) return `${input.action} decides what happens in this terminal: the person presses it, not a channel.`
    const rows = Lists.palette(model, '')
    if (!rows.some(row => row.key === input.action)) return `unknown palette row ${input.action}: this terminal offers ${rows.map(row => row.key).join(', ')}`
    return [{ _tag: 'PaletteRun', key: input.action }]
  },
})

const setPanes = dispatchAction({
  name: 'tui.panes.set',
  title: 'Switch terminal panes',
  description: 'Show Threads, Transcript, or the layout that fits the terminal; toggle zooms the focused pane or swaps the full-width panes.',
  input: Schema.Struct({ mode: Schema.Literals(['auto', 'threads', 'transcript', 'toggle']) }),
  messages: (input, model) => (model.overlay._tag === 'None' ? [{ _tag: 'PanesSet', mode: input.mode }] : 'Close the overlay before switching panes.'),
})

/** The sidebar's filter as a command: `v` typed by a caller, so the archived rows restore reaches are reachable. */
const setArchivedFilter = dispatchAction({
  name: 'tui.sidebar.archived',
  title: 'Show the archived threads in the sidebar',
  description:
    'Turns the sidebar’s archived filter on (`on: true`) or off, exactly as pressing `v` does: on, the sidebar reads the archived rows and `tui.thread.restore` can name one; off, the live rows come back. Asking for the filter already shown changes nothing. Runs only when the person asked.',
  input: Schema.Struct({ on: Schema.Boolean }),
  messages: (input, model) => (model.sidebar.archived === input.on ? [] : [{ _tag: 'PaletteRun', key: 'archived' }]),
})

/** Every action a paired agent may take, in the order `tui.tools` lists them. */
const tuiActions: ReadonlyArray<TuiAction> = [
  openScreen,
  closeScreen,
  filterScreen,
  selectThread,
  renameThreadCommand,
  archiveThreadCommand,
  restoreThreadCommand,
  setArchivedFilter,
  readFrame,
  typeInComposer,
  composerEdit,
  composerVim,
  transcriptRaw,
  setInterfaceMode,
  historyPreviousCommand,
  historyNextCommand,
  historySearchCommand,
  runPaletteRow,
  setPanes,
]

/** The registry the channel asks: what exists, and what one action is. */
export class TuiActions {
  static readonly list = tuiActions

  /** One action by the name `tui.tools` printed. */
  static readonly of = (name: string): TuiAction | undefined => tuiActions.find(action => action.name === name)

  /** What `tui.tools` reports: one descriptor per action, with the JSON Schema of its input. */
  static readonly describe = (): ReadonlyArray<TuiActionTool> => tuiActions.map(described)
}
