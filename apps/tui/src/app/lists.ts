import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import { statusLineBuiltinItems, terminalTitleBuiltinItems } from '@notrecode/runtime-contracts/status-line'
import type { Thread } from '@notrecode/threads/contracts'
import { fuzzyRank, rankByLabel } from './fuzzy.ts'
import type { Model } from './model.ts'
import { ScreenRegistry } from './screens/index.ts'

/** What a palette row does: a TUI action, opening a thread, or invoking an exposed operation. */
export type PaletteAction =
  | { readonly _tag: 'NewThread' }
  | { readonly _tag: 'Picker' }
  | { readonly _tag: 'ToggleSidebar' }
  | { readonly _tag: 'ToggleArchived' }
  | { readonly _tag: 'Search' }
  | { readonly _tag: 'Find' }
  | { readonly _tag: 'EditDraft' }
  | { readonly _tag: 'Approve' }
  | { readonly _tag: 'Reject' }
  | { readonly _tag: 'Interrupt' }
  | { readonly _tag: 'SteerNow' }
  | { readonly _tag: 'Pairing' }
  | { readonly _tag: 'Help' }
  | { readonly _tag: 'Quit' }
  | { readonly _tag: 'Screen'; readonly id: string }
  | { readonly _tag: 'OpenThread'; readonly id: string }
  | { readonly _tag: 'Operation'; readonly tool: ToolDescriptor }

export interface Row<Action> {
  readonly key: string
  readonly label: string
  /** The key binding or the operation's first sentence, drawn dimmed on the right. */
  readonly detail: string
  readonly action: Action
}

const firstSentence = (text: string) => (/^.*?[.!?](\s|$)/u.exec(text)?.[0] ?? text).trim()

/**
 * The palette: actions that apply now (approve only with a parked approval, interrupt only with a running turn), then
 * every operation the connection exposes (`tools.list`), then threads when there is a query. Fuzzy-ranked by query.
 */
const paletteRows = (model: Model, query: string): ReadonlyArray<Row<PaletteAction>> => {
  const actions: Array<Row<PaletteAction>> = [
    { key: 'new', label: 'New thread', detail: 'ctrl+n', action: { _tag: 'NewThread' } },
    { key: 'picker', label: 'Choose agent or model', detail: 'ctrl+o', action: { _tag: 'Picker' } },
    { key: 'search', label: 'Search threads', detail: 'ctrl+f', action: { _tag: 'Search' } },
    // Find marks the rows of the open thread and hides none of them; thread search (above) filters the sidebar.
    ...(model.selected === null ? [] : [{ key: 'find', label: 'Find in this thread', detail: '/', action: { _tag: 'Find' as const } }]),
    // The palette names what ctrl+g does, as Codex and Claude Code list theirs: the editor is found without its key.
    { key: 'editor', label: 'Edit draft in $EDITOR', detail: 'ctrl+g', action: { _tag: 'EditDraft' } },
    { key: 'sidebar', label: 'Toggle sidebar', detail: 'ctrl+b', action: { _tag: 'ToggleSidebar' } },
    // The sidebar's filter, on the same row whether it lists the live rows or the archived ones: `v` is its key, and
    // `tui.sidebar.archived` the typed command an agent calls, so a restore never needs a person to press it.
    {
      key: 'archived',
      label: model.sidebar.archived ? 'Show live threads' : 'Show archived',
      detail: 'v',
      action: { _tag: 'ToggleArchived' },
    },
  ]
  if (model.pending !== null) {
    actions.push({ key: 'approve', label: 'Approve pending call', detail: 'a', action: { _tag: 'Approve' } })
    actions.push({ key: 'reject', label: 'Reject pending call', detail: 'r', action: { _tag: 'Reject' } })
  }
  if (model.run !== null) {
    actions.push({ key: 'interrupt', label: 'Stop run', detail: 'ctrl+c', action: { _tag: 'Interrupt' } })
    if (model.composer.text.trim() !== '') actions.push({ key: 'steer-now', label: 'Steer now', detail: 'meta+enter', action: { _tag: 'SteerNow' } })
  }
  // The lease an agent drives this terminal through, and the one key that revokes it (the chip does the same).
  if (model.pairing !== null)
    actions.push({ key: 'pairing', label: 'Revoke the terminal pairing', detail: 'an agent loses access', action: { _tag: 'Pairing' } })
  // The first Share from a thread (multiplayer M44), as the web header's Share stands in on a solo home: it opens Sharing,
  // which says what sharing turns on before `s` turns it on. A shared home shares a thread from its own Share.
  if (model.selected !== null && model.sharing === 'solo' && ScreenRegistry.entries(model).some(screen => screen.id === 'sharing'))
    actions.push({ key: 'share', label: 'Share this thread', detail: '/sharing · solo now', action: { _tag: 'Screen', id: 'sharing' } })
  actions.push({ key: 'help', label: 'Keys', detail: 'f1', action: { _tag: 'Help' } })
  actions.push({ key: 'quit', label: 'Quit', detail: 'ctrl+q', action: { _tag: 'Quit' } })
  const screenRows: ReadonlyArray<Row<PaletteAction>> = ScreenRegistry.entries(model).map(screen => ({
    key: `screen:${screen.id}`,
    label: `Open ${screen.title}`,
    detail: `/${screen.slash} · ${screen.operation}`,
    action: { _tag: 'Screen', id: screen.id },
  }))

  const operations: ReadonlyArray<Row<PaletteAction>> = (model.tools ?? []).map(tool => ({
    key: `op:${tool.operation}`,
    label: tool.operation,
    detail: firstSentence(tool.description),
    action: { _tag: 'Operation', tool },
  }))
  const threads: ReadonlyArray<Row<PaletteAction>> =
    query.trim() === ''
      ? []
      : model.threads.map((thread: Thread) => ({
          key: `thread:${thread.id}`,
          label: thread.title,
          detail: 'thread',
          action: { _tag: 'OpenThread', id: thread.id },
        }))
  return rankByLabel(
    [...actions, ...screenRows, ...operations, ...threads],
    query,
    row => row.label,
    row => `${row.label} ${row.detail}`,
  )
}

export type PickerAction =
  | { readonly _tag: 'Agent'; readonly id: string }
  /** `agent` is set for a CLI's own model id: only that runtime can run it, so the pick keeps both halves. */
  | { readonly _tag: 'Model'; readonly id: string; readonly agent?: string }
  | { readonly _tag: 'Defaults' }

/**
 * The picker: the configured agents, then each CLI agent's own model catalog (a pair of runtime and exact id), then the
 * native models (callable ones first, which never move the thread to a CLI), then a row that clears both choices.
 */
const pickerRows = (model: Model, query: string): ReadonlyArray<Row<PickerAction>> => {
  const agents: ReadonlyArray<Row<PickerAction>> = model.agents.map(agent => ({
    key: `agent:${agent.id}`,
    label: `agent ${agent.id}`,
    detail: `${agent.isDefault ? 'default · ' : ''}${agent.model ?? 'model unset'}`,
    action: { _tag: 'Agent', id: agent.id },
  }))
  // Only the ids an enabled account can serve: a row nobody can run is not a choice, and picking it would leave the
  // thread on a pair the CLI refuses. A configured id shows as configured, never as verified.
  const choices: ReadonlyArray<Row<PickerAction>> = model.agents.flatMap(agent =>
    (agent.modelChoices ?? [])
      .filter(choice => choice.available)
      .map(choice => ({
        key: `choice:${agent.id}:${choice.id}`,
        label: `model ${choice.id}`,
        detail: `${agent.id} · ${choice.source === 'discovered' ? 'from the CLI' : 'configured'}`,
        action: { _tag: 'Model', id: choice.id, agent: agent.id } as const,
      })),
  )
  // The model rows are the plugins': each `picker-source` names its own label and detail, and the shell draws them.
  const models: ReadonlyArray<Row<PickerAction>> = model.pickers.flatMap(source =>
    source.rows.map(row => ({ key: `model:${row.id}`, label: row.label, detail: row.detail, action: { _tag: 'Model', id: row.id } as const })),
  )
  if (model.overlay._tag === 'Picker' && model.overlay.pending !== undefined)
    return fuzzyRank([...choices, ...models], query, row => `${row.label} ${row.detail}`)
  const reset: Row<PickerAction> = { key: 'defaults', label: 'Use the defaults', detail: 'configured agent and model', action: { _tag: 'Defaults' } }
  return fuzzyRank([...agents, ...choices, ...models, reset], query, row => `${row.label} ${row.detail}`)
}

/** One row of the short model list: the configured default, a model an account can run, or the way to the full picker. */
interface ModelMenuRow {
  readonly key: string
  readonly label: string
  readonly detail: string
  /** The model this row picks; `null` for the default row (clears the choice) and the `More models` row. */
  readonly model: string | null
  readonly more: boolean
  /** Whether it is what the next turn runs on now. */
  readonly current: boolean
}

/** The short list shows this many models after the default, as a terminal menu keeps to one screen. */
const modelMenuSize = 4

/** A model id as the short list names it: without its provider prefix. */
const shortName = (id: string): string => id.slice(id.lastIndexOf('/') + 1)

/** A model id as words: `claude-opus-5-6` reads `Claude Opus 5.6`, its trailing number parts joined by dots. */
const spokenName = (id: string): string => {
  const words = shortName(id)
    .split(/[-_]/u)
    .filter(word => word !== '')
  const number = words.findIndex((word, index) => /^\d+$/u.test(word) && words.slice(index).every(rest => /^\d+$/u.test(rest)))
  const named = (number === -1 ? words : words.slice(0, number)).map(word => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
  return [...named, ...(number === -1 ? [] : [words.slice(number).join('.')])].join(' ')
}

/**
 * A model's name as a person says it, without the first word every model the accounts can run shares (the family a
 * subscription serves): `Opus 5.6` when every listed model is a `claude-…`, the whole name otherwise.
 */
const modelName = (model: Model, id: string): string => {
  const spoken = spokenName(id)
  const firsts = new Set(
    model.pickers
      .flatMap(source => source.rows)
      .filter(row => row.available === true)
      .map(row => spokenName(row.id).split(' ')[0]),
  )
  const [first, ...rest] = spoken.split(' ')
  return firsts.size === 1 &&
    firsts.has(first) &&
    rest.length > 0 &&
    model.pickers.flatMap(source => source.rows).filter(row => row.available === true).length > 1
    ? rest.join(' ')
    : spoken
}

/**
 * The short `/model` list (`tui.look.modelPicker: inline`): the default the configuration names first, then the first
 * models an account can run, then `More models`, which opens the full picker with every agent and model.
 */
const modelMenuRows = (model: Model): ReadonlyArray<ModelMenuRow> => {
  const fallback = model.agents.find(agent => agent.isDefault)?.model ?? null
  const describe = (id: string | null) => model.pickers.flatMap(source => source.rows).find(row => row.id === id)?.description ?? ''
  const chosen = model.choice.model ?? null
  const defaultDetail = [fallback === null ? '' : modelName(model, fallback), describe(fallback)].filter(part => part !== '').join(' · ')
  const models = model.pickers
    .flatMap(source => source.rows)
    .filter(row => row.available === true)
    .slice(0, modelMenuSize)
    .map((row): ModelMenuRow => ({
      key: `model:${row.id}`,
      label: modelName(model, row.id),
      detail: row.description ?? row.detail,
      model: row.id,
      more: false,
      current: chosen === row.id,
    }))
  return [
    { key: 'default', label: 'Default (recommended)', detail: defaultDetail, model: null, more: false, current: chosen === null },
    ...models,
    { key: 'more', label: 'More models', detail: '', model: null, more: true, current: false },
  ]
}

/**
 * The sidebar list: every thread, or, while searching, fuzzy title matches followed by full-text hits not already
 * listed. A filter asking for the archived rows draws those instead, from their own read, so restore has a way in.
 */
const sidebarThreads = (model: Model): ReadonlyArray<Thread> => {
  const pool = model.sidebar.archived ? model.archivedThreads : model.threads
  const query = model.sidebar.query.text
  if (!model.sidebar.searching || query.trim() === '') return pool
  const byTitle = fuzzyRank(pool, query, thread => thread.title)
  if (model.sidebar.archived) return byTitle
  const listed = new Set(byTitle.map(thread => thread.id))
  return [...byTitle, ...model.sidebar.hits.map(hit => hit.thread).filter(thread => !listed.has(thread.id))]
}

/** The rows of the `/statusline` and `/title` pickers: each built-in item, then plugin status items. */
const statusLinePickerRows = (model: Model, target: 'statusLine' | 'terminalTitle', selected: ReadonlyArray<string>): ReadonlyArray<Row<string>> => {
  const marked = (id: string, label: string, detail: string): Row<string> => ({
    key: `statusline:${id}`,
    label: `${selected.includes(id) ? '[x]' : '[ ]'} ${label}`,
    detail,
    action: id,
  })
  const builtins =
    target === 'statusLine'
      ? statusLineBuiltinItems.map(item => marked(item.id, item.label, item.description))
      : terminalTitleBuiltinItems.map(item => marked(item.id, item.label, item.description))
  if (target === 'terminalTitle') return builtins
  const pluginRows = model.statusItems
    .filter(item => !statusLineBuiltinItems.some(builtin => builtin.id === item.id))
    .map(item => marked(item.id, item.id, `plugin status item · ${item.text}`))
  return [...builtins, ...pluginRows]
}

/**
 * The rows of the `/tui` next-launch picker: Codex's Scrollback and Fullscreen modes, mapped to NOTREcode's
 * `cli.defaultInterface` (`repl` is the line interface with native terminal scrollback, `tui` the full-screen UI).
 */
const tuiModePickerRows = (model: Model): ReadonlyArray<Row<'repl' | 'tui'>> => [
  {
    key: 'tui-mode:repl',
    label: `Scrollback${model.interfaceMode === 'repl' ? ' (current)' : ''}`,
    detail: 'Native terminal copy, paste and scrollback',
    action: 'repl',
  },
  {
    key: 'tui-mode:tui',
    label: `Fullscreen${model.interfaceMode === 'tui' ? ' (current)' : ''}`,
    detail: "Scroll within NOTREcode's fullscreen view",
    action: 'tui',
  },
]

/** One row of the `/copy` picker: the whole last answer or one code block of it. */
interface CopyPickerRow {
  readonly label: string
  readonly detail: string
  readonly text: string
}

/**
 * The `/copy` picker's rows: `Copy whole response`, then each fenced code block of the last answer, labelled with its
 * language when it names one and its first line as the detail.
 */
const copyPickerRows = (text: string): ReadonlyArray<CopyPickerRow> => {
  const rows: Array<CopyPickerRow> = [{ label: 'Copy whole response', detail: '', text }]
  for (const match of text.matchAll(/```([^\n]*)\n([\s\S]*?)```/gu)) {
    const language = (match[1] ?? '').trim()
    const body = (match[2] ?? '').replace(/\n$/u, '')
    const first =
      body
        .split('\n')
        .find(line => line.trim() !== '')
        ?.trim() ?? ''
    rows.push({ label: language === '' ? 'Copy code block' : `Copy ${language} block`, detail: first, text: body })
  }
  return rows
}

/** The `/feedback` category rows, as the Codex CLI asks "How was this?" before it writes its report. */
const feedbackPickerRows = (): ReadonlyArray<Row<string>> => [
  { key: 'feedback:bug', label: 'bug', detail: 'Crash, error message, hang, or broken UI/behavior', action: 'bug' },
  { key: 'feedback:bad-result', label: 'bad result', detail: 'Output was off-target, incorrect, incomplete, or unhelpful', action: 'bad result' },
  {
    key: 'feedback:good-result',
    label: 'good result',
    detail: 'Helpful, correct, high\u2011quality, or delightful result worth celebrating',
    action: 'good result',
  },
  { key: 'feedback:safety-check', label: 'safety check', detail: 'Benign usage blocked due to safety checks or refusals', action: 'safety check' },
  { key: 'feedback:other', label: 'other', detail: 'Slowness, feature suggestion, UX feedback, or anything else', action: 'other' },
]

/** The rows of the palette, the picker, the status line pickers, the TUI mode picker and the sidebar. */
export class Lists {
  static readonly palette = paletteRows
  static readonly picker = pickerRows
  static readonly modelMenu = modelMenuRows
  static readonly modelName = modelName
  static readonly statusLinePicker = statusLinePickerRows
  static readonly tuiModePicker = tuiModePickerRows
  static readonly copyPicker = copyPickerRows
  static readonly feedbackPicker = feedbackPickerRows
  static readonly sidebarThreads = sidebarThreads
}
