import { type ContributedSlash, ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import { SlashAliases, slashCommands } from '@notrecode/cli-plugin/slash-commands'
import type { ContributedScreen } from '@notrecode/cli-plugin/tui'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import { rankByLabel } from './fuzzy.ts'
import type { Row } from './lists.ts'
import type { Model } from './model.ts'
import { contributedScreens } from './screens.gen.ts'
import { ScreenRegistry } from './screens/index.ts'

/** What a slash command does in the TUI. The names follow the REPL's (`plugins/cli-repl/src/repl-commands.ts` `replCommands`). */
type SlashCommand =
  | 'new'
  | 'clear'
  | 'threads'
  | 'switch'
  | 'resume'
  | 'search'
  | 'model'
  | 'effort'
  | 'agent'
  | 'approve'
  | 'reject'
  | 'interrupt'
  | 'stop'
  | 'steer'
  | 'now'
  | 'statusline'
  | 'title'
  | 'permissions'
  | 'hooks'
  | 'export'
  | 'copy'
  | 'raw'
  | 'tui'
  | 'palette'
  | 'help'
  | 'vim'
  | 'voice'
  | 'exit'
  | 'quit'

type SlashAction =
  | { readonly _tag: 'Command'; readonly name: SlashCommand }
  /** One declarative screen (`screens/spec.ts`), opened like the palette does. */
  | { readonly _tag: 'Screen'; readonly id: string }
  /** An exposed operation: opened like the palette does, with `threadId` filled from the open thread. */
  | { readonly _tag: 'Operation'; readonly tool: ToolDescriptor }
  /**
   * A plugin's `ComposerCommand`: its operation runs at once with its declared input, `{threadId}` filled, or its form
   * opens on that input when a field is still to fill (or words follow the name); `opens` moves to the thread it answers.
   */
  | { readonly _tag: 'Contributed'; readonly command: ContributedSlash; readonly tool: ToolDescriptor }

export interface SlashRow extends Row<SlashAction> {
  /** What the user types after the slash. */
  readonly name: string
  /** `required`: Enter on the bare name completes `/name ` for the argument instead of running. */
  readonly argument: 'none' | 'optional' | 'required'
  /** What the argument is, when it is not a message: drawn after the name (default `<message>` for `required`). */
  readonly usage?: string
}

interface Entry {
  readonly name: SlashCommand
  readonly argument: SlashRow['argument']
  readonly usage?: string
  readonly summary: string
  readonly when: (model: Model) => boolean
}

const always = () => true

/** The one-line summary the shared table gives a command, so the TUI list and `/help` say the same thing. */
const sharedSummary = (name: string): string => slashCommands.find(command => command.name === name)?.summary ?? name

const commands: ReadonlyArray<Entry> = [
  { name: 'new', argument: 'none', summary: 'New thread: the next message creates and names it', when: always },
  { name: 'threads', argument: 'none', summary: 'Threads of this project in the sidebar', when: always },
  { name: 'search', argument: 'optional', summary: 'Search threads by title and full text', when: always },
  { name: 'model', argument: 'optional', summary: 'Use a model for the next turns, or pick one', when: always },
  { name: 'agent', argument: 'optional', summary: 'Use an agent for the next turns, or pick one', when: always },
  { name: 'approve', argument: 'none', summary: 'Approve the call the run waits for', when: model => model.pending !== null },
  { name: 'reject', argument: 'none', summary: 'Reject the call the run waits for', when: model => model.pending !== null },
  { name: 'interrupt', argument: 'none', summary: 'Stop the running turn', when: model => model.run !== null },
  { name: 'stop', argument: 'none', summary: sharedSummary('stop'), when: model => model.run !== null },
  { name: 'steer', argument: 'required', summary: 'Steer the running turn at its next step', when: model => model.run !== null },
  { name: 'now', argument: 'required', summary: 'Stop the step in flight and continue with this message', when: model => model.run !== null },
  { name: 'statusline', argument: 'none', summary: 'Choose the status line items', when: always },
  { name: 'title', argument: 'none', summary: 'Choose the terminal title items (off by default)', when: always },
  { name: 'palette', argument: 'none', summary: 'Every action and exposed operation', when: always },
  { name: 'help', argument: 'none', summary: 'The keys', when: always },
  { name: 'vim', argument: 'none', summary: 'Toggle Vim mode for the composer (tui.composer.vim)', when: always },
  { name: 'voice', argument: 'none', summary: 'Start or stop dictation into the composer (never sends)', when: always },
  { name: 'exit', argument: 'none', summary: 'Leave; a running turn stays durable', when: always },
  { name: 'quit', argument: 'none', summary: 'Same as /exit', when: always },
  { name: 'clear', argument: 'none', summary: sharedSummary('clear'), when: always },
  { name: 'switch', argument: 'required', usage: ' <threadId>', summary: sharedSummary('switch'), when: always },
  { name: 'resume', argument: 'optional', usage: ' [threadId]', summary: sharedSummary('resume'), when: always },
  { name: 'effort', argument: 'optional', usage: ' [level]', summary: sharedSummary('effort'), when: always },
  { name: 'permissions', argument: 'none', summary: sharedSummary('permissions'), when: always },
  { name: 'hooks', argument: 'optional', usage: ' [status]', summary: sharedSummary('hooks'), when: always },
  { name: 'export', argument: 'none', summary: sharedSummary('export'), when: model => model.selected !== null },
  { name: 'copy', argument: 'none', summary: 'Copy the last assistant message to the clipboard', when: always },
  { name: 'raw', argument: 'optional', usage: ' [on|off]', summary: 'Toggle raw transcript mode for clean terminal selection', when: always },
  { name: 'tui', argument: 'none', summary: 'Choose the TUI mode for the next launch', when: always },
]

const firstSentence = (text: string) => (/^.*?[.!?](\s|$)/u.exec(text)?.[0] ?? text).trim()

const needsThread = (tool: ToolDescriptor) => {
  const schema = tool.inputSchema
  if (schema === null || typeof schema !== 'object' || !('required' in schema)) return false
  const required = schema.required
  return Array.isArray(required) && required.includes('threadId')
}

/** Every slash command that applies now: the REPL's names, then each exposed operation as `/<operation id>`. */
const allRows = (model: Model): ReadonlyArray<SlashRow> => {
  const tools = model.tools ?? []
  const usable = (tool: ToolDescriptor) => model.selected !== null || !needsThread(tool)
  const local = commands
    .filter(entry => entry.when(model))
    .map((entry): SlashRow => ({
      key: `slash:${entry.name}`,
      name: entry.name,
      label: `/${entry.name}${entry.usage ?? (entry.argument === 'required' ? ' <message>' : '')}`,
      detail: entry.summary,
      argument: entry.argument,
      action: { _tag: 'Command', name: entry.name },
    }))
  // A plugin's `/` command, as the web composer lists it: offered while the connection exposes its operation and, when it
  // acts on a thread, one is open. The shell's own names never yield to one (`/new`, `/exit`), and a screen of the same
  // name is listed first (`/plan` the screen, then `/plan` the mode).
  const taken = new Set(local.map(row => row.name))
  const contributed = model.composerCommands.flatMap((command): ReadonlyArray<SlashRow> => {
    const tool = tools.find(entry => entry.operation === command.operation)
    if (tool === undefined || taken.has(command.slash) || (model.selected === null && command.needsThread)) return []
    return [
      {
        key: `slash:${command.slash}`,
        name: command.slash,
        label: ComposerCommands.usage(command, tool.cli?.positional ?? []),
        detail: `${command.title} · ${command.description ?? command.operation}`,
        argument: 'optional',
        action: { _tag: 'Contributed', command, tool },
      },
    ]
  })
  const screenRows: ReadonlyArray<SlashRow> = ScreenRegistry.entries(model).map(screen => ({
    key: `slash:${screen.slash}`,
    name: screen.slash,
    label: `/${screen.slash}`,
    detail: `${screen.title} · ${screen.operation}`,
    argument: 'none',
    action: { _tag: 'Screen', id: screen.id },
  }))
  const operations = tools.filter(usable).map((tool): SlashRow => ({
    key: `slash-op:${tool.operation}`,
    name: tool.operation,
    label: `/${tool.operation}`,
    detail: firstSentence(tool.description),
    argument: 'none',
    action: { _tag: 'Operation', tool },
  }))
  const base = [...local, ...screenRows, ...contributed, ...operations]
  // A `cli-repl.aliases` entry (`{"cost":"usage"}`): the alias row runs whatever the target row does, and never hides
  // an existing row of the same name.
  const aliases = SlashAliases.entries(model.aliases).flatMap((alias): ReadonlyArray<SlashRow> => {
    if (base.some(row => row.name === alias.name)) return []
    const resolved = SlashAliases.target(alias.name, model.aliases)
    if (resolved.kind !== 'target') return []
    const target = base.find(row => row.name === resolved.target)
    if (target === undefined) return []
    return [
      {
        ...target,
        key: `slash:alias:${alias.name}`,
        name: alias.name,
        label: `/${alias.name}${target.argument === 'required' ? ' <message>' : ''}`,
        detail: `Alias for /${resolved.target} · ${target.detail}`,
      },
    ]
  })
  return [...base, ...aliases]
}

/** The word being typed after `/` while the menu applies: `/mo` → `mo`; null once a space starts the arguments. */
const queryOf = (text: string): string | null => (/^\/[^\s/]*$/u.test(text) ? text.slice(1) : null)

/** Whether the completion list shows: the composer holds `/word` (no argument yet), it has focus, nothing covers it. */
const isOpen = (model: Model) => model.overlay._tag === 'None' && model.focus === 'composer' && !model.slash.dismissed && queryOf(model.composer.text) !== null

/**
 * The rows matching what follows the slash: the exact name, names starting with it, then fuzzy matches. A loose match
 * is only offered below a name the typed word names or starts, because Enter runs the picked row: `/traces` on a server
 * with no `traces` screen is a subsequence of `threads.access`, so it stays an unknown command instead of a row.
 */
const rows = (model: Model): ReadonlyArray<SlashRow> => {
  const query = queryOf(model.composer.text) ?? ''
  const ranked = rankByLabel(
    allRows(model),
    query,
    row => row.name,
    row => row.name,
  )
  const typed = query.toLowerCase()
  if (typed === '' || ranked.some(row => row.name.toLowerCase().startsWith(typed))) return ranked
  return []
}

/** `/name rest` typed in full: the row it names and its argument. `//text` is a message starting with `/`, not a command. */
const parse = (model: Model, text: string): { readonly row: SlashRow; readonly argument: string } | 'not-a-command' | 'unknown' => {
  if (!text.startsWith('/') || text.startsWith('//')) return 'not-a-command'
  const match = /^\/(\S+)\s*([\s\S]*)$/u.exec(text)
  const name = match?.[1] ?? ''
  const row = allRows(model).find(entry => entry.name === name)
  return row === undefined ? 'unknown' : { row, argument: (match?.[2] ?? '').trim() }
}

/**
 * The plugin screen a typed word names when this connection does not offer it: declared, but the server does not expose
 * every operation it works on, so neither `/` nor the palette has its row.
 */
const hiddenScreen = (model: Model, word: string): ContributedScreen | undefined => {
  const offered = new Set(ScreenRegistry.entries(model).map(entry => entry.id))
  return contributedScreens.find(screen => !offered.has(screen.screen) && (screen.slash === word || screen.screen === word))
}

/** The name a mistyped `/word` probably meant, from every row the slash list offers. */
const suggestion = (model: Model, word: string): string | undefined =>
  SlashAliases.suggest(
    word,
    allRows(model).map(row => row.name),
  )

/** The composer's slash commands: the completion list, its rows and parsing a typed command. */
export class Slash {
  static readonly rows = rows
  static readonly isOpen = isOpen
  static readonly queryOf = queryOf
  static readonly parse = parse
  static readonly suggestion = suggestion
  static readonly needsThread = needsThread
  static readonly hiddenScreen = hiddenScreen
}
