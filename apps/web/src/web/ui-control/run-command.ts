import { ShellRead } from '../shell/shell-read.ts'
import { Effect, type Record, type Schema } from 'effect'
import type { Panel } from '@notrecode/runtime-contracts/layout'
import { Palette, paletteInitial, type PaletteAction } from '../views/palette.ts'
import type { ShellStep } from '../shell/shell-update.ts'
import type { PageActions, ShellAction } from '../shell-actions.ts'
import { ShellMessage, type ShellMessages, type ShellModel } from '../shell/shell-model.ts'
import { pageRegistry } from '../shell/page-registry.ts'
import { webKeyContext } from '../shell/key-context.ts'
import { WebCommands } from './commands.ts'
import { WebKeys } from './key-bindings.ts'
import { keymapCommandOf } from './keymap-command.ts'
import { makeWebUiController } from './controller.ts'
import { pageCommandId, type PaletteCommand } from '@notrecode/web-plugin/palette-command'
import { webPlaceOf, webUiSnapshot } from './snapshot.ts'

/**
 * The page's own rows and keys, run the way a WebMCP call is (golden rule 12): a palette row and a key press name one
 * controller command id and the controller applies it -- decoded input, authority, precondition, one record -- instead of
 * calling the action behind it. Loaded with the shell actions' chunk, so the controller and the catalogue stay out of the
 * entry chunk.
 */

/**
 * One command, run as a click's: the controller sends the Messages the action sends to `dispatch`, which applies them
 * before the controller reads the frame again. Every step is synchronous once the actions are here. Returns the refusal
 * the palette shows, with its next step, or `''`.
 */
const runPageCommand = (options: {
  readonly command: PaletteCommand
  readonly actions: ReadonlyArray<ShellAction>
  readonly messages: ShellMessages
  readonly model: () => ShellModel
  readonly dispatch: (messages: ReadonlyArray<ShellMessage>) => void
}): string =>
  Effect.runSync(
    makeWebUiController({
      model: options.model,
      url: () => globalThis.location.href,
      commands: () => WebCommands.of(options.actions),
      action: name => options.actions.find(each => each.name === name),
      messages: options.messages,
      dispatch: messages => Effect.sync(() => options.dispatch(messages)),
    }).pipe(
      Effect.flatMap(controller => controller.run(options.command.id, options.command.input, { _tag: 'human' })),
      Effect.as(''),
      Effect.catchTag('UiCommandRefused', refused => Effect.succeed(`${refused.message} ${refused.hint}`)),
    ),
  )

type Apply = (done: ShellStep, message: ShellMessage) => ShellStep
const step = (model: ShellModel, commands: ShellStep['commands'] = []): ShellStep => ({ model, commands })
type OpenAction = Extract<PaletteAction, { readonly _tag: 'OpenAnswered' }>
type PanelEvent = OpenAction | Extract<ShellMessage, { readonly _tag: 'AnsweredPanel' | 'RefusedPanel' }>

export class PageCommands {
  /**
   * The command a key press runs on this frame (`WebCommands.key`), read from the frame a driver reads, then a plugin page
   * command's own key (`PageCommand.keys`, never one the page keeps); `undefined` for none.
   */
  static keyCommand(options: { readonly model: ShellModel; readonly keys: string; readonly actions: ReadonlyArray<ShellAction> }): PaletteCommand | undefined {
    const custom = keymapCommandOf({
      keys: options.keys,
      keymap: options.model.keymap.bindings,
      threadId: options.model.threads[options.model.currentPanel]?.threadView.threadId ?? '',
      context: webKeyContext(options.model),
    })
    if (custom !== undefined) return custom
    const binding =
      WebCommands.key({ snapshot: webUiSnapshot(options.model, webPlaceOf(globalThis.location.href), 0), keys: options.keys, actions: options.actions }) ??
      WebKeys.contributed(pageRegistry.pageCommands()).bindings.find(each => each.keys === options.keys)
    return binding === undefined ? undefined : { id: binding.command, input: {} }
  }

  static ranCommand(model: ShellModel, command: PaletteCommand, actions: PageActions, applied: Apply): ShellStep {
    let done = step(model)
    const error = runPageCommand({
      command,
      actions: actions(),
      messages: ShellMessage,
      model: () => done.model,
      dispatch: messages => {
        done = messages.reduce(applied, done)
      },
    })
    return applied(done, ShellMessage.FinishedPageRun({ error }))
  }

  static previewRow(model: ShellModel, command: PaletteCommand, ends: boolean, actions: PageActions, applied: Apply): ShellStep {
    const name = ends ? model.palettePreview : command.id.replace(/^page\./u, '')
    if (name === '') return step(model)
    const found = actions().find(each => each.name === name)
    if (found?.preview === undefined) return step({ ...model, palettePreview: ends ? '' : name })
    const told = found.preview({ m: ShellMessage, model, correlationId: '', input: ends ? undefined : command.input })
    return (typeof told === 'string' ? [] : told).reduce(applied, step({ ...model, palettePreview: ends ? '' : name }))
  }

  /** A late command leaves a newer palette open and keeps its caret there. */
  static runWaiting(model: ShellModel, command: PaletteCommand, actions: PageActions, applied: Apply): ShellStep {
    const asked = command.id
    // A plugin's own command is known once the plugins' UI is here (`LoadedPluginUi` asks again): too early is not unknown.
    if (!model.pluginsLoaded && !actions().some(action => pageCommandId(action.name) === asked)) return step(model)
    const ran = PageCommands.ranCommand(model, command, actions, applied)
    if (!model.pageRunBehind || !model.palette.open) return ran
    const kept = ran.model.palette.open ? ran.model : { ...ran.model, palette: model.palette, paletteFocus: model.paletteFocus }
    return step(
      kept,
      ran.commands.filter(command => command.name !== 'MoveFocus' && command.name !== 'FocusOnceDrawn'),
    )
  }

  /** Press and answer handling load with the page commands that produce them. */
  static panelCommand(
    model: ShellModel,
    event: PanelEvent,
    ports: {
      readonly runCommand: (model: ShellModel, command: PaletteCommand) => ShellStep
      readonly showTab: (model: ShellModel, panel: string) => ShellStep
      readonly focus: (args: { selector: string; opened?: string }) => ShellStep['commands'][number]
      readonly ask: (args: Omit<OpenAction, '_tag' | 'fresh' | 'open'>) => ShellStep['commands'][number]
    },
  ): ShellStep {
    const { runCommand, showTab, focus } = ports
    /**
     * Shows a panel: a press always activates its tab and focuses its field, even when it is already on screen; an answer
     * only does so when the panel is covered, so it never pulls the focus from another field while the panel shows.
     */
    const showPanel = (model: ShellModel, panelId: string, from: 'press' | 'answer'): ShellStep => {
      if (model.panels.layout.panels[panelId] === undefined) return step(model)
      if (from === 'answer' && !ShellRead.panelCovered(model.panels.layout, panelId)) return step(model)
      const activated = showTab(model, panelId)
      const focused = focus(model.panels.phone ? { selector: `[data-wb-body="${panelId}"]` } : { selector: `[data-wb-tab="${panelId}"]`, opened: panelId })
      return step(activated.model, [...activated.commands, focused])
    }

    /** The panel of `kind` whose params hold every one of `params`, if any. */
    const panelOf = (model: ShellModel, kind: string, params: Record.ReadonlyRecord<string, Schema.Json>): Panel | undefined =>
      Object.values(model.panels.layout.panels).find(
        panel => panel.kind === kind && Object.entries(params).every(([name, value]) => panel.params[name] === value),
      )

    type OpenAnsweredAction = Omit<OpenAction, '_tag'>

    /**
     * A page command that opens the panel its operation names: the press shows its panel at once (the open one it reads
     * `{open.…}` for, else the one its made `{new.…}` ids open) so it is on screen before the answer; a press already under
     * way shows its panel again and sends nothing. The operation still decides what the answer names.
     */
    const paletteOpenAnswered = (model: ShellModel, action: OpenAnsweredAction): ShellStep => {
      const { fresh, open, ...asked } = action
      const closed = { ...model, palette: paletteInitial }
      const underWay = closed.opening.find(entry => entry.press === action.press)
      if (underWay !== undefined) {
        const panel = panelOf(closed, underWay.kind, underWay.params)
        return panel === undefined ? step(closed) : showPanel(closed, panel.id, 'press')
      }
      const ask = ports.ask(asked)
      const opened = open === undefined ? undefined : closed.panels.layout.panels[open]
      if (opened !== undefined && opened.kind === action.kind) {
        const shown = showPanel(closed, opened.id, 'press')
        const entry = { press: action.press, kind: action.kind, params: opened.params }
        return step({ ...shown.model, opening: [...shown.model.opening, entry] }, [...shown.commands, ask])
      }
      if (Object.keys(fresh).length > 0) {
        const params = { ...action.params, ...fresh }
        const next = runCommand(closed, { id: pageCommandId('panel.open'), input: { kind: action.kind, params } })
        const entry = { press: action.press, kind: action.kind, params }
        return step({ ...next.model, opening: [...next.model.opening, entry] }, [...next.commands, ask])
      }
      const entry = { press: action.press, kind: action.kind, params: action.params }
      return step({ ...closed, opening: [...closed.opening, entry] }, [ask])
    }

    if (event._tag === 'OpenAnswered') {
      const { _tag, ...action } = event
      return paletteOpenAnswered(model, action)
    }
    const base = { ...model, opening: model.opening.filter(entry => entry.press !== event.press) }
    if (event._tag === 'RefusedPanel') return step({ ...base, palette: Palette.seeded(model.palette, { error: event.message }), paletteRequest: null })
    const shown = panelOf(base, event.kind, event.params)
    if (shown === undefined) return runCommand(base, { id: pageCommandId('panel.open'), input: { kind: event.kind, params: event.params } })
    return showPanel(base, shown.id, 'answer')
  }
}
