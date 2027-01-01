import {
  commandInput,
  decodeUiInput,
  defineUiCommand,
  type UiCaller,
  type UiCommand,
  type UiCommandRecord,
  type UiController,
  UiCommandRefused,
  type UiRefusalCode,
  type UiRunResult,
  type UiSnapshot,
  uiSnapshotFindings,
} from '@notrecode/ui-control'
import { type DialogRefused, makeDialogHost } from '@notrecode/ui-control/dialog'
import { Deferred, Effect, Option, Schema } from 'effect'
import type { KeyPress } from '../input/keys.ts'
import { composerEdit, type TuiAction, TuiActions } from './actions.ts'
import { FieldEditor } from './field.ts'
import { KeyHelp, type KeyBinding } from './key-help.ts'
import { Lists } from './lists.ts'
import type { Model, Msg } from './model.ts'
import { ScreenRegistry } from './screens/index.ts'
import { ScreenSpecs } from './screens/spec.ts'

/**
 * The terminal as a controller (golden rule 12): the same five pieces the page publishes -- commands, a frame, `run`,
 * `settled()` and a log -- over `apps/tui`'s own model. `tui.tools` and `tui.call` drive it, and so does a test, so the
 * channel a paired agent reaches and the keys a person presses are one path.
 *
 * A read stays a query: `tui.frame.read` answers text and changes nothing, so it is not a command.
 */

/** The rows a driver addresses by id. */
export class TuiItems {
  static readonly threads = 'threads'
  static readonly runs = 'runs'
  static readonly approvals = 'approvals'
  /** The open thread's context cards, by `plugin.id`: the thread card and the lines above the composer. */
  static readonly cards = 'cards'
  /** The draft's suggested rows, by `source:id`. */
  static readonly suggestions = 'suggestions'
  static readonly pastes = 'pastes'

  /** The rows of the open screen, by the screen's own id: what `tui.screen.act` names as `row`. */
  static readonly screen = (id: string): string => `screen:${id}`

  /** The keys of the open screen: what `tui.screen.act` names as `key`, read instead of guessed. */
  static readonly screenKeys = 'screen.keys'
}

/** Where the box's Messages go -- the one loop drawing this terminal -- and the id of the request that is on it. */
let tell: ((messages: ReadonlyArray<Msg>) => Effect.Effect<void>) | undefined = undefined
let shown: string | undefined = undefined

/**
 * The one dialog host this terminal asks through (`@notrecode/ui-control/dialog`). A plugin asks `ask`/`confirm`; the box
 * a person sees draws that request, and the answer travels back to the fiber that asked. One host, because the terminal is
 * one surface: a second question waits for the first to be answered (`DialogBusy`) rather than stacking under it.
 */
export class TuiDialogs {
  /** The host itself: what a plugin, a command and a test all ask and answer through. */
  static readonly host = makeDialogHost()

  /** What the box shows now, or `undefined` when nothing is asked. */
  static pending() {
    return TuiDialogs.host.pending()
  }

  /**
   * Registers the loop's own `dispatch`, and tells it what the box shows: one terminal, so the loop that draws is the one
   * the host tells. A controller that replaces another one takes the box over, as the terminal itself does.
   */
  static listen(dispatch: (messages: ReadonlyArray<Msg>) => Effect.Effect<void>): void {
    tell = dispatch
    TuiDialogs.announce()
  }

  /**
   * Tells the loop what changed, as a Message it applies like any other: a request opens a box, and a request that is
   * gone closes the one carrying its id. Nothing is told twice: the id last shown is what a later silence closes.
   */
  static announce(): void {
    if (tell === undefined) return
    const pending = TuiDialogs.host.pending()
    if (pending !== undefined) {
      shown = pending.id
      Effect.runFork(tell([{ _tag: 'DialogChanged', dialog: pending }]))
      return
    }
    if (shown === undefined) return
    Effect.runFork(tell([{ _tag: 'DialogSettled', id: shown }]))
    shown = undefined
  }

  /**
   * Answers a request from the person's own keys, which never reach the controller: `true` when the host held `id`, so
   * the update knows whether the request was its own. `answer` settles the record and completes the waiting decision
   * before it returns, so nothing here waits on an effect runtime.
   */
  static settle(input: { readonly id: string; readonly choice: string; readonly by: 'human' | 'agent' }): boolean {
    if (TuiDialogs.host.pending()?.id !== input.id) return false
    // A choice the request does not offer (`invalid-choice`) stays open: the box is still the question it draws.
    return Effect.runSync(
      TuiDialogs.host.answer(input).pipe(
        Effect.as(true),
        Effect.catchTag('DialogRefused', () => Effect.succeed(false)),
      ),
    )
  }
}

// One host, one subscription for the life of the process: a request asked by any plugin reaches the frame it is owed to
// without a Message of its own, and a settled one closes the box it opened.
TuiDialogs.host.subscribe(() => TuiDialogs.announce())

/** The overlay the terminal has open, as an id: the palette, a screen, the keys. `None` is no overlay at all. */
const overlayOf = (model: Model): ReadonlyArray<{ readonly id: string; readonly kind: string }> =>
  model.overlay._tag === 'None' ? [] : [{ id: model.overlay._tag.toLowerCase(), kind: model.overlay._tag }]

/** The place the terminal shows: a named screen, or the thread the keys act on. */
const screenOf = (model: Model): string =>
  model.overlay._tag === 'Screen' ? `screen:${model.overlay.id}` : model.overlay._tag === 'None' ? 'thread' : model.overlay._tag.toLowerCase()

const rows = (list: string, ids: ReadonlyArray<string>, selected?: string | null) =>
  ids.map(id => (selected === undefined ? { id, list } : { id, list, selected: id === selected }))

/**
 * The keys of the open screen, by the key it answers: a driver reads them off the frame instead of guessing from the
 * screen's pixels, and the action waiting on its second press is the selected one, so what an act armed is visible too.
 */
const screenKeys = (screen: Extract<Model['overlay'], { readonly _tag: 'Screen' }>) => {
  const spec = ScreenRegistry.of(screen.id)
  if (spec === undefined) return []
  return rows(
    TuiItems.screenKeys,
    spec.actions.map(action => action.key),
    screen.confirming?.action ?? null,
  )
}

/**
 * The rows of the open screen, by the key it answers: a driver names one to act on it (`tui.screen.act`) and reads back the
 * row the call landed on. A row whose key is blank, or that shares its key with another row, names no row on its own, so it
 * is left out: a frame lists only what a driver can address.
 */
const screenRows = (screen: Extract<Model['overlay'], { readonly _tag: 'Screen' }>) => {
  const seen = new Map<string, number>()
  for (const row of screen.rows) seen.set(row.key, (seen.get(row.key) ?? 0) + 1)
  const keys = screen.rows.map(row => row.key).filter(key => key !== '' && seen.get(key) === 1)
  return rows(TuiItems.screen(screen.id), keys, screen.rows[screen.index]?.key ?? null)
}

/**
 * The terminal as a frame: where it is, the overlay it shows, what holds the keys, the rows an agent may address and how
 * much the composer holds. The draft exposes its length and offsets, never its text -- a snapshot travels to a paired agent and into a
 * log, and what a person typed stays in their terminal.
 */
const snapshotOf = (model: Model, revision: number): UiSnapshot => ({
  revision,
  surface: 'tui',
  place: { _tag: 'tui', screen: screenOf(model) },
  overlays: overlayOf(model),
  focus: model.focus,
  items: [
    ...rows(
      TuiItems.threads,
      model.threads.map(thread => thread.id),
      model.selected,
    ),
    ...(model.run === null ? [] : rows(TuiItems.runs, [model.run.runId])),
    ...(model.pending === null ? [] : rows(TuiItems.approvals, [model.pending.key])),
    ...(model.cards === null || model.cards.thread !== model.selected
      ? []
      : rows(
          TuiItems.cards,
          model.cards.views.map(card => card.id),
        )),
    ...(model.selected === null
      ? rows(
          TuiItems.suggestions,
          model.suggestions.map(row => `${row.source}:${row.id}`),
        )
      : []),
    ...rows(
      TuiItems.pastes,
      model.pastes.map((_, index) => String(index)),
    ),
    ...(model.overlay._tag === 'Screen' ? [...screenKeys(model.overlay), ...screenRows(model.overlay)] : []),
  ],
  composerLength: model.composer.text.length,
  islands: {
    'tui.composer': { caret: model.composer.caret, anchor: model.composer.anchor ?? null },
    'tui.vim': {
      enabled: model.vim.enabled,
      mode: model.vim.mode,
      pending: model.vim.pending === null ? null : model.vim.pending._tag,
      count: model.vim.count,
    },
    'tui.transcript': { raw: model.raw },
    'tui.interface': { mode: model.interfaceMode },
  },
})

/**
 * The terminal's own declaration going wrong: an action with no command spec, a key that runs no command, two commands
 * sharing one id, or a command that published a frame breaking its own contract. A person cannot cause any of them and a
 * hint names the row to add, so they stay programmer invariants: the document fails at load, or dies where the terminal
 * would otherwise publish a frame it cannot explain.
 */
class TuiUiControlError extends Schema.TaggedError<TuiUiControlError>()('TuiUiControlError', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A refusal a binding states itself: its code, the sentence and the next step. A returned string is a `precondition`. */
interface TuiRefusal {
  readonly code: UiRefusalCode
  readonly message: string
  readonly hint: string
}

/** One command and the Messages a key press would send: the terminal's binding, next to its declaration. */
interface TuiCommandBinding {
  readonly command: UiCommand
  /**
   * The Msgs a key press sends, the text saying why the terminal refuses the input, or the refusal with its own code
   * when the caller is what the binding turns on: whether an agent drives it decides what a person's key means.
   */
  readonly messages: (input: Schema.Json, model: Model, caller: UiCaller) => ReadonlyArray<Msg> | string | TuiRefusal
  /**
   * A command that settles something the frame does not hold -- the dialog host -- before its Messages land. It runs in
   * the controller, so a node this terminal has no key for is still one call away, and its refusal is the call's.
   */
  readonly settle?: ((input: Schema.Json, caller: UiCaller) => Effect.Effect<void, TuiRefusal>) | undefined
}

const opened = (snapshot: UiSnapshot) => snapshot.overlays.length === 0
/** An overlay is open: what `tui.screen.close` closes. */
const covered = (snapshot: UiSnapshot) => !opened(snapshot)
const listed = (list: string) => (snapshot: UiSnapshot) => snapshot.items.some(item => item.list === list)

/** Whether a binding refused with a code of its own, rather than answering with the Messages a press sends. */
const refusedByBinding = (messages: ReadonlyArray<Msg> | string | TuiRefusal): messages is TuiRefusal => typeof messages === 'object' && 'code' in messages

/** What one command adds to the action it binds: the state it moves, and the frame it needs. */
interface TuiCommandSpec {
  readonly affects: ReadonlyArray<string>
  /** What the frame must show for the command to apply. Absent means always. */
  readonly when?: (snapshot: UiSnapshot) => boolean
}

const threads = `items.${TuiItems.threads}`

/**
 * One spec per dispatch action, by action name: the only part of a command `actions.ts` does not declare, because it is
 * about the frame rather than the call. An action without a spec fails at load with the row to add, instead of shipping
 * a verb no driver can replay deterministically.
 */
const declaredSpecs = {
  'tui.screen.open': { affects: ['place', 'overlays'] },
  'tui.screen.close': { affects: ['place', 'overlays'], when: covered },
  // The screen's own rows narrow; the place and the overlays stay where they are.
  'tui.screen.filter': { affects: ['items'] },
  'tui.thread.select': { affects: ['place', threads] },
  'tui.thread.rename': { affects: [threads] },
  'tui.thread.archive': { affects: [threads] },
  'tui.thread.restore': { affects: [threads] },
  'tui.sidebar.archived': { affects: [threads] },
  'tui.composer.type': { affects: ['composer.length'], when: opened },
  'tui.composer.edit': { affects: ['composer.length', 'islands.tui.composer'], when: opened },
  'tui.composer.vim': { affects: ['islands.tui.vim'], when: opened },
  'tui.transcript.raw': { affects: ['islands.tui.transcript'] },
  'tui.interface.set': { affects: ['islands.tui.interface'] },
  'tui.composer.history.previous': { affects: ['composer.length'], when: opened },
  'tui.composer.history.next': { affects: ['composer.length'], when: opened },
  'tui.composer.history.search': { affects: ['composer.length'], when: opened },
  'tui.palette.run': { affects: ['place', 'overlays', threads] },
  'tui.panes.set': { affects: ['layout.panes'], when: opened },
} satisfies { readonly [name: string]: TuiCommandSpec }

/** The same declarations, lookable-up by an action's name: `actions.ts` declares names as strings, so the map is what a
 * lookup reads without narrowing a string to the keys of an object type. */
const specs: ReadonlyMap<string, TuiCommandSpec> = new Map(Object.entries(declaredSpecs))

/** The dispatch actions, narrowed: `actions.ts` also declares the read whose answer no command changes. */
const dispatches = (action: TuiAction): action is TuiAction & { readonly kind: 'dispatch' } => action.kind === 'dispatch'

/** An action `actions.ts` declares without a spec here: the command it would be has no declaration. */
const missingSpec = (name: string): TuiUiControlError =>
  new TuiUiControlError({
    message: `the terminal action \`${name}\` has no command spec.`,
    hint: 'Add it to `declaredSpecs` in apps/tui/src/app/ui-control.ts, with the state paths it changes.',
  })

/** One dispatch action as a command, and the Messages a key press would send: one declaration, two channels. */
const fromAction = (action: TuiAction & { readonly kind: 'dispatch' }): TuiCommandBinding => {
  const spec = specs.get(action.name)
  if (spec === undefined) throw missingSpec(action.name)
  const declaration = { id: action.name, label: action.title, input: commandInput(action.schema), authority: 'any' as const, affects: spec.affects }
  return {
    command: spec.when === undefined ? defineUiCommand(declaration) : defineUiCommand({ ...declaration, when: spec.when }),
    messages: (input, model) => action.messages(input, model),
  }
}

/** The input a dialog answer names: the request the box drew, and the choice one of its buttons stands for. */
const DialogAnswerInput = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()),
  choice: Schema.String.check(Schema.isNonEmpty()),
})
type DialogAnswerInput = typeof DialogAnswerInput.Type

/** The input as this terminal reads it, with the Schema the command decodes with, so a key and a call agree. */
const dialogAnswerOf = Schema.decodeUnknownOption(DialogAnswerInput)

/** The host's own refusal, as the call's: the same three fields, so a driver reads one shape from either. */
const refusalOfDialog = (refused: DialogRefused): TuiRefusal => ({
  code: refused.code === 'authority' ? 'authority' : refused.code === 'invalid-choice' ? 'invalid-input' : 'precondition',
  message: refused.message,
  hint: refused.hint,
})

/** The Messages an answer lands: the box closes with the request it showed, and what it covered comes back. */
const dialogAnswerMessages = (input: Schema.Json): ReadonlyArray<Msg> | string => {
  const answer = Option.getOrUndefined(dialogAnswerOf(input))
  return answer === undefined ? 'a dialog answer names the request and the choice: send `{ id, choice }`' : [{ _tag: 'DialogSettled', id: answer.id }]
}

/** Settles the open request in the host, as the caller: a person's key and a person's call are the same `by`. */
const settleDialog = (input: Schema.Json, caller: UiCaller): Effect.Effect<void, TuiRefusal> => {
  const answer = Option.getOrUndefined(dialogAnswerOf(input))
  if (answer === undefined)
    return Effect.fail<TuiRefusal>({
      code: 'invalid-input',
      message: 'a dialog answer names the request and the choice: send `{ id, choice }`',
      hint: 'read `pending()` and answer the request it names',
    })
  return TuiDialogs.host.answer({ id: answer.id, choice: answer.choice, by: caller._tag }).pipe(Effect.mapError(refusalOfDialog))
}

/** Whether the frame shows a dialog: the one thing both answer commands apply to. */
const dialogShown = (snapshot: UiSnapshot) => snapshot.overlays.some(overlay => overlay.kind === 'Dialog')

/**
 * The terminal's commands. The ones an agent may take come from `TuiActions` -- one declaration, two channels, so a verb
 * in `tui.tools` is a command and the two lists cannot disagree. The two a person answers (ending a run, approving a
 * parked call) are commands with authority `human`: an agent is refused with `authority` instead of a policy string, and
 * the palette row a person presses is the same command. `tui.screen.close` is what keeps a screen from being a dead end:
 * the agent that opened one closes it, and `tui.composer.type` applies again once the thread is back.
 */
const commandsOf = (): ReadonlyArray<TuiCommandBinding> => [
  ...TuiActions.list.filter(dispatches).map(fromAction),
  {
    command: defineUiCommand({
      id: 'tui.interrupt',
      label: 'Stop the turn',
      input: commandInput(Schema.Struct({ runId: Schema.String.check(Schema.isNonEmpty()) })),
      authority: 'human',
      affects: ['items.runs'],
    }),
    // The run named has to be the one this terminal shows: the frame says whether a run is listed, and the update would
    // otherwise be asked to end a run the person never saw.
    messages: (input, model) => {
      const runId = typeof input === 'object' && input !== null && 'runId' in input && typeof input.runId === 'string' ? input.runId : ''
      if (model.run === null || model.run.runId !== runId)
        return `this terminal runs no turn ${runId === '' ? '' : `${runId} `}— press Ctrl+C on the turn you see instead`
      // The palette row a person presses: the same Msg its key sends, so the command and the keystroke cannot drift.
      return [{ _tag: 'PaletteRun', key: 'interrupt' }]
    },
  },
  {
    command: defineUiCommand({
      id: 'tui.approve',
      label: 'Approve the waiting tool call',
      input: commandInput(Schema.Struct({ runId: Schema.String.check(Schema.isNonEmpty()), approval: Schema.String.check(Schema.isNonEmpty()) })),
      authority: 'human',
      affects: [`items.${TuiItems.approvals}`],
      when: listed(TuiItems.approvals),
    }),
    messages: (input, model) => {
      const approval = typeof input === 'object' && input !== null && 'approval' in input && typeof input.approval === 'string' ? input.approval : ''
      if (model.pending === null || model.pending.key !== approval) return 'this terminal waits on no such permission request: read the frame again'
      return [{ _tag: 'PaletteRun', key: 'approve' }]
    },
  },
  // A dialog is answered by the person whose question it is, and -- when the request says any caller may -- by an agent.
  // Both settle the host and close the box; `settle` is what makes a node the terminal has no key for reachable at all.
  {
    command: defineUiCommand({
      id: 'dialog.answer',
      label: 'Answer the open dialog',
      input: commandInput(DialogAnswerInput),
      authority: 'human',
      affects: ['overlays'],
      when: dialogShown,
    }),
    messages: dialogAnswerMessages,
    settle: settleDialog,
  },
  {
    command: defineUiCommand({
      id: 'dialog.choose',
      label: 'Answer the open dialog as it allows',
      input: commandInput(DialogAnswerInput),
      authority: 'any',
      affects: ['overlays'],
      when: dialogShown,
    }),
    messages: dialogAnswerMessages,
    settle: settleDialog,
  },
]

/** The rows of the open palette: what `tui.palette.run` may name, as a driver reads them. */
const paletteRowsOf = (model: Model): ReadonlyArray<string> => Lists.palette(model, '').map(row => row.key)

/** The input a key that is a command of its own sends: the press, so a log of presses replays as a log of calls. */
const pressInput = Schema.Struct({ key: Schema.String.check(Schema.isNonEmpty()), text: Schema.String })

/** The press inside that input, or nothing when the input is not one. */
const pressOf = (input: Schema.Json): KeyPress | undefined => {
  const key = typeof input === 'object' && input !== null && 'key' in input ? input.key : undefined
  const text = typeof input === 'object' && input !== null && 'text' in input ? input.text : undefined
  return typeof key === 'string' && key !== '' && typeof text === 'string' ? { id: key, text } : undefined
}

/** Whether a binding answers a press: its id, or the text of a printable press (`?`). */
const answers = (binding: KeyBinding, key: KeyPress) =>
  binding.keys.includes(key.id) || binding.keys.some(spelling => spelling.length === 1 && key.id === 'char' && key.text === spelling)

/** The input a press sends: the action's own, or the press itself when the key is a command of its own. */
const inputOf = (binding: KeyBinding, key: KeyPress, model: Model): Schema.Json =>
  binding._tag === 'action' ? binding.input(model) : { key: key.id, text: key.text }

/** One key and the command its press runs: what a key press resolves through, and what the keys page draws. */
interface TuiKeyBinding {
  readonly binding: KeyBinding
  readonly command: TuiCommandBinding
}

/** A press resolved to a command: the id a log records, the input the press sends and the Messages that lands. */
export interface TuiKeyPress {
  readonly id: string
  readonly input: Schema.Json
  readonly messages: ReadonlyArray<Msg>
}

/**
 * One command per key that is one of its own: it takes the press as its input and sends the same Message a key press
 * does, so the two channels cannot drift. `authority` is `human` because a press is a person at their keyboard: a paired
 * agent is refused with `authority` instead of being handed the keys of the terminal it was paired with.
 */
const keyCommandOf = (binding: KeyBinding & { readonly _tag: 'command' }): TuiCommandBinding => ({
  command: defineUiCommand({
    id: binding.id,
    label: binding.label,
    input: commandInput(pressInput),
    authority: 'human',
    affects: binding.affects,
  }),
  messages: input => {
    const key = pressOf(input)
    return key === undefined ? 'this command is a key: send the press it answers, as `{ key, text }`' : [{ _tag: 'Input', event: { _tag: 'Key', key } }]
  },
})

/**
 * The keys the terminal binds, each with the command its press runs, in the order the keys page lists them. A key that
 * runs an action (`tui.panes.set`, `tui.thread.select`) resolves to that action's command, so the press and the call are
 * one declaration; a key nothing represents (`tui.key.palette`, `tui.key.quit`) is a command of its own here.
 */
const keyBindingsOf = (): ReadonlyArray<TuiKeyBinding> => {
  const declared = new Map(commandsOf().map(binding => [binding.command.id, binding]))
  return KeyHelp.bindings.map(binding => {
    if (binding._tag === 'command') return { binding, command: keyCommandOf(binding) }
    const command = declared.get(binding.id)
    if (command === undefined)
      throw new TuiUiControlError({
        message: `the key \`${binding.help[0]?.spelling ?? binding.id}\` runs \`${binding.id}\`, which is no command on this terminal.`,
        hint: 'Add the action to apps/tui/src/app/actions.ts, or declare the key as a command of its own in apps/tui/src/app/key-help.ts.',
      })
    return { binding, command }
  })
}

/** Built once: a key's command is a declaration, so none of it can depend on the frame. A bad row fails here, at load. */
const keyBindings = keyBindingsOf()

/** Every command a keymap binding may name: the terminal's commands and the keys that are commands of their own. */
const keymapCommands: ReadonlyMap<string, TuiCommandBinding> = new Map(
  [...commandsOf(), ...keyBindings.map(entry => entry.command)].map(binding => [binding.command.id, binding]),
)

/** The modifier a keymap key names, as `keys.ts` spells it in a press id. */
const keymapModifiers = new Map<string, 'ctrl' | 'meta' | 'shift'>([
  ['ctrl', 'ctrl'],
  ['control', 'ctrl'],
  ['alt', 'meta'],
  ['meta', 'meta'],
  ['option', 'meta'],
  ['shift', 'shift'],
])
/** A key's other spellings, as the terminal names it. */
const keymapNames = new Map([
  ['enter', 'return'],
  ['esc', 'escape'],
  ['del', 'delete'],
])

/**
 * A keymap key (`ctrl+t`, `alt+b`, `?`, `shift+?`) as the press the terminal reports (`keys.ts`: modifiers in the order
 * ctrl, meta, shift; Alt arrives as meta; a printable character as `char`), or nothing for a key no terminal reports to
 * the TUI (`super+left`, `cmd+…`).
 */
const pressOfKeymapKey = (key: string): KeyPress | undefined => {
  const parts = key.split('+')
  const last = parts.at(-1) === '' && parts.length > 1 ? '+' : (parts.at(-1) ?? '')
  const held = new Set<string>()
  for (const part of parts.slice(0, last === '+' ? -2 : -1)) {
    const modifier = keymapModifiers.get(part.toLowerCase())
    if (modifier === undefined) return undefined
    held.add(modifier)
  }
  if ([...last].length === 1 && !held.has('ctrl') && !held.has('meta')) return { id: 'char', text: held.has('shift') ? last.toUpperCase() : last }
  const name = keymapNames.get(last.toLowerCase()) ?? last.toLowerCase()
  return { id: `${held.has('ctrl') ? 'ctrl+' : ''}${held.has('meta') ? 'meta+' : ''}${held.has('shift') ? 'shift+' : ''}${name}`, text: '' }
}

const samePress = (bound: KeyPress | undefined, key: KeyPress): boolean =>
  bound !== undefined && bound.id === key.id && (bound.id !== 'char' || bound.text === key.text)

/**
 * The press the resolved `tui` keymap binds, run as the command it names with the binding's input. `composerFocus` holds
 * when the composer has the keys and Vim editing is off (Vim owns every composer key). A binding whose command this
 * terminal does not declare, or whose command refuses the frame, falls through to the terminal's own keys.
 */
const keymapPressOf = (model: Model, key: KeyPress): TuiKeyPress | undefined => {
  if (model.keymap.length === 0) return undefined
  const composerFocus = !model.vim.enabled && KeyHelp.context(model) === 'composer'
  const binding = model.keymap.find(entry => samePress(pressOfKeymapKey(entry.key), key) && (composerFocus ? entry.inComposer : entry.elsewhere))
  const command = binding === undefined ? undefined : keymapCommands.get(binding.command)
  if (binding === undefined || command === undefined || !command.command.allows(snapshotOf(model, 0))) return undefined
  const input = binding.input
  const messages = command.messages(input, model, { _tag: 'human' })
  if (typeof messages === 'string' || refusedByBinding(messages)) return undefined
  return { id: command.command.id, input, messages }
}

/**
 * What a screen act names: the screen it acts on, the key a row answers, the row itself (absent for the row the screen is
 * on) and the second press. `confirm` is a person's own assertion: an action whose consequence is a person's decision is
 * refused to an agent whichever shape it sends, so stating it buys an agent nothing.
 */
const ScreenActInput = Schema.Struct({
  screen: Schema.String.check(Schema.isNonEmpty()),
  key: Schema.String.check(Schema.isNonEmpty()),
  row: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
  confirm: Schema.optionalKey(Schema.Boolean),
})
type ScreenActInput = typeof ScreenActInput.Type

/** The input as this terminal reads it: the same Schema the command decodes with, so a raw call and a decoded one agree. */
const screenActOf = Schema.decodeUnknownOption(ScreenActInput)

const press = (key: KeyPress): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key } })

/** The press an action's key is: one printable character, or Enter for the action a screen declares as `return`. */
const pressOfAction = (key: string): KeyPress => (key === 'return' ? { id: 'return', text: '' } : { id: 'char', text: key })

/**
 * One row of the open screen, acted on by the key that row answers: the screen's own keys (claim, verify, mute, revoke) as
 * a command, so a driver replays what a person presses instead of posting key events into the terminal. The key, its row
 * and its confirmation come from the screen's own declaration; a key or a row the screen does not offer is refused with
 * the ones it does.
 *
 * A key whose consequence is a person's decision -- allowing a joiner, resuming a goal, resuming a held run, revoking a
 * session, accepting a drop -- is refused to an agent with `authority`, whichever second press it asserts: the agent that
 * was paired with this terminal may not answer what the person alone answers. `confirmed` is what `tui.screen.confirm`
 * adds: the person's second press, taken as given.
 */
const screenActMessages = (input: Schema.Json, model: Model, caller: UiCaller, confirmed: boolean): ReadonlyArray<Msg> | string | TuiRefusal => {
  const act = Option.getOrUndefined(screenActOf(input))
  if (act === undefined) return 'a screen act names the screen, the key and its row: send `{ screen, key, row }`'
  const overlay = model.overlay
  if (overlay._tag !== 'Screen') return 'this terminal shows no screen: `tui.screen.open` opens one, and its keys act from there'
  if (overlay.id !== act.screen) return `the ${act.screen} screen is not open: this terminal shows ${overlay.id}`
  const spec = ScreenRegistry.of(overlay.id)
  if (spec === undefined) return `the ${overlay.id} screen has loaded no keys yet: read the frame again, then act`
  const action = spec.actions.find(entry => entry.key === act.key)
  if (action === undefined)
    return `unknown key ${act.key} on the ${spec.title} screen: it answers ${spec.actions.map(entry => ScreenSpecs.keyLabel(entry.key)).join(', ')}`
  if (overlay.filtering) return `the ${spec.title} screen is narrowing its rows: press enter to keep them, then act`
  const listed = overlay.rows.map(row => row.key)
  const index = act.row === undefined ? overlay.index : overlay.rows.findIndex(row => row.key === act.row)
  if (act.row !== undefined && index === -1)
    return `unknown row ${act.row} on the ${spec.title} screen: it lists ${listed.length === 0 ? 'no rows yet' : listed.join(', ')}`
  const picked = overlay.rows[index]
  if (picked !== undefined && action.appliesTo?.(picked) === false)
    return `${ScreenSpecs.keyLabel(action.key)} does not apply to ${picked.key} on the ${spec.title} screen: pick a row where the footer offers it`
  if (picked === undefined && action.input.length > 0)
    return `nothing to ${action.label.toLowerCase()} yet on the ${spec.title} screen: it lists no row, and \`${ScreenSpecs.keyLabel(action.key)}\` reads one`
  const named = picked === undefined ? 'this screen' : picked.key
  // A `confirm` key asks and then runs; a key the screen marks `human` runs once and is still the person's to answer.
  if (action.confirm || action.human === true) {
    // The second press is the person's: an agent that asserts it decides nothing, and the refusal names the press instead.
    if (caller._tag === 'agent')
      return {
        code: 'authority',
        message: `${action.label} on ${named} is a person's decision on the ${spec.title} screen, and its caller is an agent.`,
        hint: `${action.confirm ? 'a person confirms this on the terminal' : 'a person decides this on the terminal'}: press \`${ScreenSpecs.keyLabel(action.key)}\`${action.confirm ? ' twice' : ''} in the ${spec.title} screen`,
      }
    if (action.confirm && !confirmed && act.confirm !== true)
      return `${action.label} on ${named} changes something and takes a second press: run \`tui.screen.confirm\` as the person, or send this act again with \`confirm: true\``
  }
  // The Messages the press sends, moved onto the named row first: the update sees the keys a person would have pressed.
  const distance = index - overlay.index
  const moves = Array.from({ length: Math.abs(distance) }, () => press({ id: distance > 0 ? 'down' : 'up', text: '' }))
  const key = pressOfAction(action.key)
  // A `confirm` action asks on its first press and runs on the second, so the confirmed form sends the key twice.
  return [...moves, press(key), ...(action.confirm ? [press(key)] : [])]
}

/** The command a driver runs without a person: it refuses every key whose consequence is one. */
const screenActBinding = (): TuiCommandBinding => ({
  command: defineUiCommand({
    id: 'tui.screen.act',
    label: 'Act on a row of the open screen',
    input: commandInput(ScreenActInput),
    authority: 'any',
    affects: ['overlays', 'items'],
    // A screen's own keys act on the screen it opened: with no screen there, nothing here applies.
    when: snapshot => snapshot.overlays.some(overlay => overlay.kind === 'Screen'),
  }),
  messages: (input, model, caller) => screenActMessages(input, model, caller, false),
})

/**
 * The confirmed form of the same key, for the person at the terminal: authority `human`, so an agent is refused with
 * `authority` by the controller before any of it runs, and the second press a `confirm` key asks for is taken as given.
 */
const screenConfirmBinding = (): TuiCommandBinding => ({
  command: defineUiCommand({
    id: 'tui.screen.confirm',
    label: "Confirm the picked row's key",
    input: commandInput(ScreenActInput),
    authority: 'human',
    affects: ['overlays', 'items'],
    when: snapshot => snapshot.overlays.some(overlay => overlay.kind === 'Screen'),
  }),
  messages: (input, model, caller) => screenActMessages(input, model, caller, true),
})

interface TuiUiControllerOptions {
  /** The terminal as it stands, read after every call. */
  readonly model: () => Model
  /** The commands the terminal declares; `tuiCommands` in the app. */
  readonly commands: () => ReadonlyArray<TuiCommandBinding>
  /** Applies a key press' Messages through the update and resolves once the frame is drawn. */
  readonly dispatch: (messages: ReadonlyArray<Msg>) => Effect.Effect<void>
}

/**
 * The commands a screen brings: they are the screen module's own declaration, so they are declared with the controller
 * rather than in `actions.ts`, which lists the actions this terminal declares itself. A screen's keys are therefore
 * runnable through the controller before they are listed as a tool of their own, and the ones a person alone answers are
 * the confirmed form's `human` authority rather than a second shape the agent-facing command accepts.
 */
const screenCommands = (): ReadonlyArray<TuiCommandBinding> => [screenActBinding(), screenConfirmBinding()]

/** A controller over the terminal: the same order as the page -- decode, authority, `when`, Messages, one revision. */
const makeController = Effect.fn('controller make')(function* (options: TuiUiControllerOptions): Effect.fn.Return<UiController> {
  const bindings = options.commands()
  // Every key a person presses is a command too, unless the action it runs already declared that id: `ctrl+b` is
  // `tui.panes.set`, and the press and the call share one declaration.
  const every = [
    ...bindings,
    ...screenCommands(),
    ...keyBindings.map(entry => entry.command).filter(command => !bindings.some(published => published.command.id === command.command.id)),
  ]
  const byId = new Map(every.map(binding => [binding.command.id, binding]))
  if (byId.size !== every.length)
    return yield* Effect.die(
      new TuiUiControlError({
        message: 'two commands share one id; the terminal looks a command up by id alone.',
        hint: 'Give each command its own id in `commandsOf` or in `key-help.ts`.',
      }),
    )
  // The one host this terminal owns tells the loop when a request must be drawn, and when one went away on its own
  // (`close`, an interrupt): the controller is where the loop's `dispatch` lives, so it is what the host tells.
  TuiDialogs.listen(options.dispatch)

  let frame = snapshotOf(options.model(), 0)
  const log: Array<UiCommandRecord> = []
  let pending = 0
  let idle = yield* Deferred.make<void>()
  yield* Deferred.succeed(idle, undefined)

  const begin = Effect.gen(function* () {
    pending += 1
    if (pending === 1) idle = yield* Deferred.make<void>()
  })
  const end = Effect.gen(function* () {
    pending -= 1
    if (pending === 0) yield* Deferred.succeed(idle, undefined)
  })

  const refuse = (id: string, caller: UiCaller, input: Schema.Json, code: UiRefusalCode, message: string, hint: string) =>
    Effect.gen(function* () {
      log.push({ seq: log.length, id, caller, input, outcome: 'refused', refused: code, revisionBefore: frame.revision, revisionAfter: frame.revision })
      return yield* new UiCommandRefused({ code, command: id, caller, message, hint })
    })

  const body = (id: string, input: Schema.Json, caller: UiCaller): Effect.Effect<UiRunResult, UiCommandRefused> =>
    Effect.gen(function* () {
      const revisionBefore = frame.revision
      const binding = byId.get(id)
      if (binding === undefined)
        return yield* refuse(
          id,
          caller,
          input,
          'unknown-command',
          `\`${id}\` is not a command on this terminal.`,
          `Use one of: ${[...byId.keys()].join(', ')}.`,
        )
      const { command } = binding
      const decoded = yield* decodeUiInput(command, input, caller).pipe(
        Effect.catchTag('UiCommandRefused', refusal => refuse(id, caller, input, refusal.code, refusal.message, refusal.hint)),
      )
      if (!command.permits(caller))
        return yield* refuse(
          id,
          caller,
          input,
          'authority',
          `\`${id}\` is a human command, and its caller is an agent.`,
          `Ask the person to press \`${command.label}\` in the terminal, or use a command whose authority is \`any\`.`,
        )
      if (!command.allows(frame))
        return yield* refuse(
          id,
          caller,
          input,
          'precondition',
          `\`${id}\` does not apply to this frame (revision ${frame.revision}).`,
          `Bring the terminal to the state \`${id}\` declares first: \`commands()\` reports what this frame permits.`,
        )
      // A binding that settles something outside the frame runs first, and its refusal is the call's: the host has
      // already closed the box the Messages then close on the frame.
      if (binding.settle !== undefined) {
        const settled = yield* Effect.result(binding.settle(decoded, caller))
        if (settled._tag === 'Failure') return yield* refuse(id, caller, input, settled.failure.code, settled.failure.message, settled.failure.hint)
      }
      const messages = binding.messages(decoded, options.model(), caller)
      if (typeof messages === 'string')
        return yield* refuse(id, caller, input, 'precondition', messages, `\`commands()\` reports what revision ${frame.revision} permits.`)
      // A binding that refuses with its own code: a person's decision an agent may not take is `authority`, not a frame.
      if (refusedByBinding(messages)) return yield* refuse(id, caller, input, messages.code, messages.message, messages.hint)
      yield* options.dispatch(messages)
      const next = snapshotOf(options.model(), revisionBefore + 1)
      const findings = uiSnapshotFindings(next)
      if (findings.length > 0)
        return yield* Effect.die(
          new TuiUiControlError({
            message: `\`${id}\` published an invalid frame: ${findings.join('; ')}.`,
            hint: 'Fix the Message this command sends: `uiSnapshotFindings` names the field the frame breaks.',
          }),
        )

      const record: UiCommandRecord = { seq: log.length, id, caller, input: decoded, outcome: 'applied', revisionBefore, revisionAfter: next.revision }
      log.push(record)
      frame = next
      return { record, snapshot: frame }
    })

  return {
    commands: () => bindings.map(binding => binding.command),
    snapshot: () => Effect.sync(() => frame),
    run: (id, input, caller) => Effect.andThen(begin, body(id, input, caller)).pipe(Effect.ensuring(end)),
    settled: () => Deferred.await(idle),
    records: () => Effect.sync(() => log),
  }
})

/** The terminal's control layer: its frame, its commands, the rows its palette offers and the controller a driver holds. */
export class TuiControl {
  /** The terminal as a `UiSnapshot`, at the revision the controller publishing it last raised. */
  static readonly snapshot = snapshotOf

  /** The commands the terminal declares, each with the Msgs a key press sends. */
  static readonly commands = commandsOf

  /** The keys the terminal binds, each with the command its press runs: the keys page reads this list. */
  static readonly keys = keyBindings

  /**
   * The command a press runs, with the Messages that lands: a key and the call that names it end in the same update, so a
   * logged press replays as a logged call. Nothing when no key binds the press, or when the frame the press lands on
   * refuses the action's own precondition -- then the update's key layer answers it, exactly as before.
   */
  static readonly keyPress = (model: Model, key: KeyPress): TuiKeyPress | undefined => {
    // Codex's `← for agents` hint: left on an empty composer opens the agent picker, as ctrl+o does.
    if (
      key.id === 'left' &&
      model.look.agentsHint !== undefined &&
      !model.vim.enabled &&
      model.overlay._tag === 'None' &&
      KeyHelp.context(model) === 'composer' &&
      model.composer.text === ''
    )
      return TuiControl.keyPress(model, { id: 'ctrl+o', text: '' })
    const bound = keymapPressOf(model, key)
    if (bound !== undefined) return bound
    // Vim editing owns every composer key, arrows and word deletions included, so a shortcut never bypasses it.
    if (!model.vim.enabled) {
      const edit = FieldEditor.shortcut(key)
      if (edit !== undefined) {
        const messages = composerEdit.messages(edit, model)
        if (typeof messages !== 'string') return { id: composerEdit.name, input: edit, messages }
      }
    }
    const found = keyBindings.find(entry => answers(entry.binding, key))
    if (found === undefined) return undefined
    if (found.binding._tag === 'action' && !found.command.command.allows(snapshotOf(model, 0))) return undefined
    const input = inputOf(found.binding, key, model)
    // A press is a person at their keyboard: a key that is nobody's decision resolves, and a refused one resolves to none.
    const messages = found.command.messages(input, model, { _tag: 'human' })
    if (typeof messages === 'string' || refusedByBinding(messages)) return undefined
    return { id: found.command.command.id, input, messages }
  }

  /** The rows of the open palette, by key: what `tui.palette.run` may name. */
  static readonly paletteRows = paletteRowsOf

  /** A controller over a running terminal. */
  static readonly make = makeController
}
