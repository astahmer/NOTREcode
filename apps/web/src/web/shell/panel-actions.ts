import type { Panel } from '@notrecode/runtime-contracts/layout'
import type { PanelHeaderAction } from '@notrecode/docklayout/ui/view'
import type { PageCommand, PanelAction } from '@notrecode/runtime-contracts/ui'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { Record } from 'effect'
import type { PaletteCommand } from '@notrecode/web-plugin/palette-command'
import type { ShellRegistry } from './shell-layout.ts'

/** Whether a command acts on the focused thread: it says so, answers its run's state (`when`), or its run names `{threadId}`. */
const actsOnThread = (command: PageCommand): boolean =>
  command.needsThread === true ||
  command.when !== undefined ||
  Object.values(command.run._tag === 'OpenPanel' ? { ...command.run.from?.input, ...command.run.params } : command.run.input).includes('{threadId}')

/** The panel kind a command opens, given its input: the shell's own `page.panel.open`, or a plugin command's `OpenPanel`. */
const opensKind = (options: { readonly action: PanelAction; readonly command: PageCommand | undefined }) => {
  if (options.command?.run._tag === 'OpenPanel') return options.command.run.kind
  const kind = options.action.input?.['kind']
  return options.action.command === 'page.panel.open' && typeof kind === 'string' ? kind : undefined
}

/**
 * Why an action cannot run now, in the person's words: its command acts on a thread and none is focused, or it opens a
 * view no enabled plugin registers. A command no plugin contributed is the shell's own (`page.panel.open`).
 */
const blockedBy = (options: {
  readonly action: PanelAction
  readonly registry: ShellRegistry
  readonly commands: ReadonlyArray<PageCommand>
  readonly threadId: string
}) => {
  const command = options.commands.find(entry => entry.id === options.action.command)
  if (command !== undefined && actsOnThread(command) && options.threadId === '') return `${options.action.title}: open a thread first`
  const kind = opensKind({ action: options.action, command })
  return kind !== undefined && options.registry.kind(kind) === undefined
    ? `${options.action.title}: enable the plugin that adds it in Settings › Plugins`
    : undefined
}

/** An action's input with each `{panel}` value set to the panel it is drawn for, so a view open twice acts on its own instance. */
const inputFor = (input: PanelAction['input'], panel: string) => (input === undefined ? {} : Record.map(input, value => (value === '{panel}' ? panel : value)))

/**
 * A panel's actions as its kind declares them (`PanelKind.actions`), for the frame round it: each runs its page command
 * the way a palette row does (`run`, the shell's `PressedCommand`), so a click, a key and a WebMCP call take one path.
 */
const actionsOf = <M>(options: {
  readonly registry: ShellRegistry
  readonly panel: Panel
  readonly threadId: string
  readonly run: (command: PaletteCommand) => M
}): ReadonlyArray<PanelHeaderAction<M>> => {
  const declared = options.registry.kind(options.panel.kind)?.actions ?? []
  if (declared.length === 0) return []
  const commands = options.registry.pageCommands()
  return declared.map(action => ({
    id: action.id,
    title: action.title,
    icon: action.icon !== undefined && isMask(action.icon) ? iconMasks[action.icon] : undefined,
    primary: action.primary === true,
    disabled: blockedBy({ action, registry: options.registry, commands, threadId: options.threadId }),
    message: options.run({ id: action.command, input: inputFor(action.input, options.panel.id) }),
  }))
}

export class PanelActions {
  static readonly actsOnThread = actsOnThread
  static readonly blockedBy = blockedBy
  static readonly inputFor = inputFor
  static readonly of = actionsOf
}
