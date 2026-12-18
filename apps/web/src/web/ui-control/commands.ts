import { commandInput, defineUiCommand, type UiCommand, type UiSnapshot } from '@notrecode/ui-control'
import { Match, type Schema } from 'effect'
import { islands, type IslandEntry } from '../effect-ui/islands.ts'
import type { ShellAction } from '../shell-actions.ts'
import type { PaletteAction, PaletteRow } from '../views/palette.ts'
import { type PaletteCommand, pageCommandId } from '@notrecode/web-plugin/palette-command'
import { WebKeys } from './key-bindings.ts'

/**
 * The web surface's commands (golden rule 12): every action the page offers, declared once (`action()` in
 * `shell-actions.ts`, a plugin's `PageCommand`) as data with the authority that may run it, the state it changes
 * (`affects`), when it applies (`when`) and the keys that run it. The palette row, the key, the click and the `page.*`
 * WebMCP tool are all bindings to these ids, so a driver, a replay and a person reach the same update.
 *
 * A command changes state by dispatching the Messages its binding already sends: this file reads the declarations, the
 * controller applies. That split is what lets `commands()` report what the page offers without running anything.
 */

/** The generated rows: one per island, bound by id to the two commands that open a panel or a Settings section. */
const generated = /^island\.[^.]+$/u

/**
 * The commands the page offers, from the actions it declares. The generated `island.*` rows are not commands: they bind
 * to `panel.open` and `settings.section` with the island's id as input (`islandBindings`), so a driver sees one command
 * per verb and every panel it can open is `panel.open` with a kind.
 */
const commandsOf = (actions: ReadonlyArray<ShellAction>): ReadonlyArray<UiCommand> =>
  actions
    .filter(action => !generated.test(action.name))
    .map(action => {
      const declaration = {
        id: WebCommands.id(action.name),
        label: action.title,
        input: commandInput(action.input),
        // A page tool is what an agent may run (`webmcpLocal`): every other action decides something a person answers.
        authority: action.webmcpLocal ? ('any' as const) : ('human' as const),
        affects: action.affects,
      }
      return action.when === undefined ? defineUiCommand(declaration) : defineUiCommand({ ...declaration, when: action.when })
    })

/** Where one generated island row runs: the command id and the input that names the island. */
const islandOf = (entry: IslandEntry): { readonly id: string; readonly input: Schema.Json } =>
  entry.place === 'panel'
    ? { id: WebCommands.id('panel.open'), input: { kind: entry.id } }
    : { id: WebCommands.id('settings.section'), input: { section: `island:${entry.id}` } }

/**
 * The command a palette row or a WebMCP call stands for: the row's action name resolved to its command id, with the
 * input the row already carries -- or the island's own id when the row is one of the generated ones.
 */
const bindingOf = (name: string, input: Schema.Json, islands: ReadonlyArray<IslandEntry>): PaletteCommand => {
  if (!generated.test(name)) return { id: WebCommands.id(name), input }
  const entry = islands.find(candidate => `island.${candidate.id}` === name)
  // A row for a kind no island entry names is still the generic opener -- a plugin's own panel is exactly that -- and
  // `panel.open` answers a kind that has gone with the next step ("reopen the palette to choose an installed view").
  return entry === undefined ? { id: WebCommands.id('panel.open'), input: { kind: name.slice('island.'.length) } } : islandOf(entry)
}

/**
 * The command each row action stands for, by tag: a row that names one of the page's verbs (`Page`) binds by name, the
 * rest are the shell's own verbs with the input the row already carries. `RunTool` is not a row: a generated form runs
 * its operation itself, and `page.palette.tool` is what opens that form.
 */
const rowBindings = {
  Page: (action: Extract<PaletteAction, { _tag: 'Page' }>) => bindingOf(action.name, action.input, islands),
  NewThread: () => ({ id: WebCommands.id('thread.new'), input: {} }),
  SwitchThread: (action: Extract<PaletteAction, { _tag: 'SwitchThread' }>) => ({
    id: WebCommands.id('thread.open'),
    input: { threadId: action.threadId, title: action.title, newTab: false },
  }),
  ChangeModel: () => ({ id: WebCommands.id('picker.open'), input: {} }),
  // A decision reads the frame for the run and the approval it answers: the id is enough, and a stale row cannot name one.
  Approve: () => ({ id: WebCommands.id('approval.approve'), input: {} }),
  Reject: () => ({ id: WebCommands.id('approval.reject'), input: {} }),
  Interrupt: () => ({ id: WebCommands.id('run.interrupt'), input: {} }),
  OpenTool: (action: Extract<PaletteAction, { _tag: 'OpenTool' }>) => ({ id: WebCommands.id('palette.tool'), input: { operation: action.operation } }),
  // A scope's create row names the one verb that runs it, with the input the scope's declaration built for this text.
  Capture: (action: Extract<PaletteAction, { _tag: 'Capture' }>) => ({
    id: WebCommands.id('palette.capture'),
    input: { scope: action.scope, operation: action.operation, input: action.input },
  }),
  RunTool: () => 'A tool form runs its operation itself; `page.palette.tool` is what opens that form, from its operation id.',
  Operation: () => 'A plugin page command runs its operation itself; its palette row names that command (`page.<plugin>.<name>`).',
  PageEvent: () => 'A page event is the page command itself; its palette row names that command (`page.<plugin>.<name>`).',
} satisfies { readonly [Tag in PaletteAction['_tag']]: (action: Extract<PaletteAction, { _tag: Tag }>) => PaletteCommand | string }

/** The command a palette row runs, or why this row has none: the row is one the controller cannot be asked to run. */
const rowCommand = (action: PaletteAction): PaletteCommand | string => Match.valueTags(action, rowBindings)

/** A palette row with the command it runs: the same pair a WebMCP call for it sends. */
export interface BoundPaletteRow extends PaletteRow {
  readonly command: PaletteCommand
}

/**
 * The rows bound to the commands they run: a row whose action no command covers is not listed, because nothing on the
 * page -- a key, a WebMCP call, a replay -- could reach it.
 */
const boundRows = (rows: ReadonlyArray<PaletteRow>): ReadonlyArray<BoundPaletteRow> =>
  rows.flatMap(row => {
    const command = rowCommand(row.action)
    return typeof command === 'string' ? [] : [{ ...row, command }]
  })

/** One key the page answers outside a field, and the command it runs. */
export interface WebKeyBinding {
  /** The key in the shell's grammar: `Mod+K`, `Escape`. */
  readonly keys: string
  /** Only while the frame shows this; absent means always. */
  readonly when?: (snapshot: UiSnapshot) => boolean
  readonly command: string
}

/** The page's commands, the bindings that reach them, and the ids they go by: one namespace, so a driver reads them here. */
export class WebCommands {
  /** The command id of a shell action: `page.<name>`, which is also the WebMCP tool's name. */
  static readonly id = pageCommandId

  /** The commands the page offers, from the actions it declares. */
  static readonly of = commandsOf

  /** The command a palette row or a WebMCP call stands for. */
  static readonly binding = bindingOf

  /** The palette's rows, each bound to the command it runs. */
  static readonly rows = boundRows

  /** The command one generated island row runs. */
  static readonly islandBinding = islandOf

  /**
   * The keys the shell answers, bound to commands: the ones an action declares (`action({ keys })`, each with the frame it
   * needs), then the ones that always run (`key-bindings.ts`). ⌘K closes the palette while it is the open overlay -- a
   * command that opens an open palette changes nothing, so the closing binding comes first and `key` takes the first one
   * the frame allows.
   */
  static readonly keys = (actions: ReadonlyArray<ShellAction>): ReadonlyArray<WebKeyBinding> => [
    ...actions.flatMap(action =>
      action.keys.map(key =>
        key.when === undefined
          ? { keys: key.keys, command: pageCommandId(action.name) }
          : { keys: key.keys, when: key.when, command: pageCommandId(action.name) },
      ),
    ),
    ...WebKeys.bindings,
  ]

  /** The command a key press runs on this frame: the first binding for the key whose `when` holds, as the page answers it. */
  static readonly key = (options: {
    readonly snapshot: UiSnapshot
    readonly keys: string
    readonly actions: ReadonlyArray<ShellAction>
  }): WebKeyBinding | undefined =>
    WebCommands.keys(options.actions).find(binding => binding.keys === options.keys && (binding.when === undefined || binding.when(options.snapshot)))
}
