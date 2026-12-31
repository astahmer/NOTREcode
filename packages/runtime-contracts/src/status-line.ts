import { captureProcess } from '@notrecode/kernel/bounded-output'
import { type Duration, Effect, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { StatusItemText } from './status-items.ts'

/**
 * The status line and terminal title items shared by the terminal UI and the line REPL (Codex's `/statusline` and
 * `/title`, Claude Code's status line command). One setting each, one renderer, and one command runner: the TUI draws
 * the entries as chips, the REPL prints the same entries as one line, and a plugin's `StatusItem` (`ui.statusItems`) is
 * just another item id here, never a second renderer.
 */

const statusLineItemIds = [
  'place',
  'status',
  'model',
  'model-effort',
  'effort',
  'approval',
  'folder',
  'branch',
  'context-used',
  'tokens',
  'thread-name',
  'mode',
  'pairing',
  'notice',
] as const
type StatusLineItemId = (typeof statusLineItemIds)[number]

export interface StatusLineItemInfo {
  readonly id: StatusLineItemId
  readonly label: string
  readonly description: string
}

/** The built-in items a person picks from, in the order `/statusline` lists them. */
export const statusLineBuiltinItems: ReadonlyArray<StatusLineItemInfo> = [
  { id: 'model', label: 'Model', description: 'Agent and model the next turn runs on' },
  { id: 'effort', label: 'Reasoning effort', description: 'Reasoning effort of the next turns (omitted when unset)' },
  { id: 'model-effort', label: 'Model with effort', description: 'Model and reasoning effort of the next turns, as `gpt-5.5 high`' },
  { id: 'approval', label: 'Approval mode', description: 'When agents ask before acting: ask, auto-edit or full-access' },
  { id: 'folder', label: 'Folder', description: 'The project folder this terminal is in' },
  { id: 'branch', label: 'Branch', description: 'The thread workspace branch or bookmark (omitted when unavailable)' },
  { id: 'context-used', label: 'Context used', description: 'Share of the context window the next prompt fills' },
  { id: 'tokens', label: 'Tokens', description: 'Prompt tokens the open thread uses (omitted when unknown)' },
  { id: 'thread-name', label: 'Thread name', description: 'Title of the open thread (omitted when unnamed)' },
  { id: 'status', label: 'Run state', description: 'Compact run state: Ready, Working, approval, waiting or idle' },
  { id: 'place', label: 'Server', description: 'Whether this terminal talks to the local installation or a remote server' },
  { id: 'mode', label: 'Plan mode', description: 'Shows plan when the thread is in plan mode' },
  { id: 'pairing', label: 'Terminal pairing', description: 'The lease an agent drives this terminal through, when paired' },
  { id: 'notice', label: 'Notice', description: 'The short message the terminal last announced' },
]

/** What an unset `tui.statusLine` draws: the TUI's standing chips, in their long-standing order. */
export const defaultStatusLineItems: ReadonlyArray<string> = ['place', 'status', 'model', 'mode', 'pairing', 'notice']

/** One item id a plugin contributed (`plugin.id`), or one of the built-in ids. */
const StatusLineItemRef = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)?$/u))

/**
 * `tui.statusLine`: the ordered items the status line draws, and an optional command (Claude Code's `statusLine`, Codex's
 * `/statusline`). `command` runs through Effect's ChildProcess with the session JSON on stdin; its first output line is
 * the status line. An unset setting keeps the built-in default list plus every plugin status item.
 */
export const StatusLineSetting = Schema.Struct({
  items: Schema.Array(StatusLineItemRef).annotate({
    description:
      'Ordered status line item ids: built-in ids (model, model-effort, effort, approval, folder, branch, context-used, tokens, thread-name, status, place, mode, pairing, notice) and plugin status item ids (`ui.statusItems`).',
  }),
  command: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description:
      'Shell command run with the session JSON on stdin; its first output line replaces the items. A failed or slow command falls back to the items with a hint.',
  }),
})
export type StatusLineSetting = typeof StatusLineSetting.Type

const terminalTitleItemIds = ['activity', 'thread-name', 'project-name', 'current-dir', 'model', 'git-branch', 'status'] as const
type TerminalTitleItemId = (typeof terminalTitleItemIds)[number]

export interface TerminalTitleItemInfo {
  readonly id: TerminalTitleItemId
  readonly label: string
  readonly description: string
}

export const terminalTitleBuiltinItems: ReadonlyArray<TerminalTitleItemInfo> = [
  { id: 'activity', label: 'Activity', description: 'While working, blocked or waiting on you' },
  { id: 'thread-name', label: 'Thread name', description: 'Title of the open thread (omitted when unnamed)' },
  { id: 'project-name', label: 'Project name', description: 'The folder name of the project' },
  { id: 'current-dir', label: 'Current folder', description: 'The full project folder path' },
  { id: 'model', label: 'Model', description: 'Agent and model the next turn runs on' },
  { id: 'git-branch', label: 'Branch', description: 'The thread workspace branch or bookmark (omitted when unavailable)' },
  { id: 'status', label: 'Run state', description: 'Compact run state: Working, approval, waiting or idle' },
]

/**
 * `tui.terminalTitle`: the ordered items written into the terminal window title with OSC 0. Unset (or an empty list)
 * leaves the title alone, so the terminal title is off by default.
 */
export const TerminalTitleSetting = Schema.Struct({
  items: Schema.Array(Schema.String).annotate({
    description:
      'Ordered terminal title item ids (activity, thread-name, project-name, current-dir, model, git-branch, status). Empty or unset writes no title.',
  }),
})
export type TerminalTitleSetting = typeof TerminalTitleSetting.Type

/**
 * The session facts a status line item or a status line command reads. Claude Code's command receives this JSON on
 * stdin; no field holds a credential. Every field is optional so a partial terminal state omits what it does not know.
 */
export const StatusLineSession = Schema.Struct({
  threadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  threadName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The person's home folder, so a folder under it reads `~/demo`. */
  home: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
  approval: Schema.optionalKey(Schema.NullOr(Schema.String)),
  branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  contextUsed: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  tokens: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  mode: Schema.optionalKey(Schema.NullOr(Schema.String)),
  place: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pairing: Schema.optionalKey(Schema.NullOr(Schema.String)),
  notice: Schema.optionalKey(Schema.NullOr(Schema.String)),
  runState: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type StatusLineSession = typeof StatusLineSession.Type

/** One rendered status line entry: its id (also the region item id it fills), text and tone. */
export interface StatusLineEntry {
  readonly id: string
  readonly text: string
  readonly tone: 'accent' | 'warning' | 'danger' | null
  /** From a plugin's `StatusItem` declaration (`ui.statusItems`). */
  readonly plugin: boolean
  /** The bare value a footer of values draws (`~/demo` for `folder ~/demo`); absent, the text is the value. */
  readonly value?: string
}

const textOf = (value: string | null | undefined): string | null => (value === null || value === undefined || value.trim() === '' ? null : value.trim())

/** `project` with the home folder written `~`, as a shell prompt does; any other path unchanged; null when unknown. */
const homeRelative = (project: string | null | undefined, home: string | null | undefined): string | null => {
  if (project === null || project === undefined || project === '') return null
  if (home === null || home === undefined || home === '' || home === '/') return project
  const base = home.endsWith('/') ? home.slice(0, -1) : home
  if (project === base) return '~'
  return project.startsWith(`${base}/`) ? `~${project.slice(base.length)}` : project
}

const compactCount = (count: number): string =>
  count < 1_000 ? String(Math.round(count)) : `${(count / 1_000).toFixed(count < 10_000 ? 1 : 0).replace(/\.0$/u, '')}k`

/**
 * The text one built-in item draws now, or null when this session has no value for it. A missing fact omits the item,
 * as Codex's items do, so a fresh idle session never prints `branch` or `0 tokens`.
 */
const builtinStatusLineText = (id: string, session: StatusLineSession): string | null => {
  switch (id) {
    case 'place':
      return session.place ?? null
    case 'status':
      return session.status ?? session.runState ?? null
    case 'model': {
      const model = textOf(session.model)
      const agent = textOf(session.agent)
      if (model === null && agent === null) return null
      return `${agent ?? 'default'}${model === null ? '' : ` · ${model}`}`
    }
    case 'model-effort': {
      const model = textOf(session.model)
      return model === null ? null : `${model} ${textOf(session.effort) ?? 'default'}`
    }
    case 'effort':
      return session.effort === null || session.effort === undefined ? null : `effort ${session.effort}`
    case 'approval':
      return session.approval === null || session.approval === undefined ? null : `approval ${session.approval}`
    case 'folder': {
      const folder = homeRelative(session.project, session.home)
      return folder === null ? null : `folder ${folder}`
    }
    case 'branch':
      return session.branch === null || session.branch === undefined || session.branch === '' ? null : `branch ${session.branch}`
    case 'context-used':
      return typeof session.contextUsed === 'number' ? `ctx ${Math.round(session.contextUsed)}%` : null
    case 'tokens':
      return typeof session.tokens === 'number' && session.tokens > 0 ? `tokens ${compactCount(session.tokens)}` : null
    case 'thread-name':
      return textOf(session.threadName)
    case 'mode':
      return session.mode === 'plan' ? 'plan' : null
    case 'pairing':
      return textOf(session.pairing) === null ? null : `pair ${String(session.pairing).slice(0, 8)}`
    case 'notice':
      return textOf(session.notice)
    default:
      return null
  }
}

/** The bare value of a built-in item whose text carries a word before it (`effort high` is `high`); null keeps the text. */
const builtinStatusLineValue = (id: string, session: StatusLineSession): string | null => {
  switch (id) {
    case 'model':
      return textOf(session.model)
    case 'effort':
      return textOf(session.effort)
    case 'approval':
      return textOf(session.approval)
    case 'folder':
      return homeRelative(session.project, session.home)
    case 'branch':
      return textOf(session.branch)
    default:
      return null
  }
}

const alerts = (entry: StatusLineEntry) => entry.tone === 'warning' || entry.tone === 'danger'

/**
 * The entries a status line draws: the configured `items` in order, or (unset) the default built-in items followed by
 * the plugin status items, warnings first, as the TUI has always drawn them. Unknown item ids and items with no value
 * now draw nothing.
 */
const renderStatusLine = (options: {
  readonly setting?: StatusLineSetting | null | undefined
  readonly session: StatusLineSession
  readonly pluginItems?: ReadonlyArray<StatusItemText> | undefined
}): ReadonlyArray<StatusLineEntry> => {
  const pluginById = new Map((options.pluginItems ?? []).map(item => [item.id, item] as const))
  const fromId = (id: string): StatusLineEntry | null => {
    const plugin = pluginById.get(id)
    if (plugin !== undefined) {
      return {
        id,
        text: plugin.text,
        tone: plugin.tone === 'accent' || plugin.tone === 'warning' || plugin.tone === 'danger' ? plugin.tone : null,
        plugin: true,
      }
    }
    const text = builtinStatusLineText(id, options.session)
    if (text === null) return null
    const value = builtinStatusLineValue(id, options.session)
    return value === null || value === text ? { id, text, tone: null, plugin: false } : { id, text, tone: null, plugin: false, value }
  }
  if (options.setting !== undefined && options.setting !== null) {
    return options.setting.items.flatMap(id => {
      const entry = fromId(id)
      return entry === null ? [] : [entry]
    })
  }
  const builtins = defaultStatusLineItems.flatMap(id => {
    const entry = fromId(id)
    return entry === null ? [] : [entry]
  })
  const plugins = (options.pluginItems ?? []).flatMap(item => {
    const entry = fromId(item.id)
    return entry === null ? [] : [entry]
  })
  return [...builtins, ...plugins.filter(alerts), ...plugins.filter(entry => !alerts(entry))]
}

/** The entries joined as the REPL prints one line, or '' when nothing draws. */
const statusLineText = (entries: ReadonlyArray<StatusLineEntry>): string => entries.map(entry => entry.text).join(' · ')

/** The outcome of `tui.statusLine.command`. */
export type StatusLineCommandResult = { readonly _tag: 'Text'; readonly text: string } | { readonly _tag: 'Failed'; readonly hint: string }

/** How long a status line command may run before the items come back with a hint. */
const statusLineCommandTimeout = '2 seconds'

const firstLine = (text: string): string | null => {
  const line = text.split(/\r?\n/u).find(candidate => candidate.trim() !== '')
  return line === undefined ? null : line.trim()
}

const statusLineCommandHint = (reason: string): string => `status line command ${reason}: fix tui.statusLine.command, or clear it to show the items again`

/**
 * Runs `tui.statusLine.command` through Effect's ChildProcess with the session JSON on stdin: the first output line on
 * success, or a one-line recovery hint on a non-zero exit, an empty output or the short timeout. Never throws: a status
 * line is never worth an error. Span: `statusline run`.
 */
const runStatusLineCommand = Effect.fn('statusline run')(function* (options: {
  readonly command: string
  readonly session: StatusLineSession
  readonly cwd?: string | undefined
  readonly timeout?: Duration.Input | undefined
}): Effect.fn.Return<StatusLineCommandResult, never, ChildProcessSpawner.ChildProcessSpawner> {
  const timeout: Duration.Input = options.timeout ?? statusLineCommandTimeout
  yield* Effect.annotateCurrentSpan({ command: options.command.split(/\s/u)[0] ?? options.command })
  const json = JSON.stringify(options.session)
  const captured = yield* captureProcess({
    command: options.command,
    shell: true,
    stdin: json,
    cwd: options.cwd,
    timeout,
    maxBytes: 4096,
  }).pipe(Effect.catchCause(() => Effect.succeed({ exitCode: 1, stdout: '', stderr: '', truncated: false, timedOut: false })))

  if (captured.timedOut) return { _tag: 'Failed', hint: statusLineCommandHint(`timed out after ${timeout}`) } satisfies StatusLineCommandResult
  if (captured.exitCode !== 0) {
    const reason = firstLine(captured.stderr)
    return {
      _tag: 'Failed',
      hint: statusLineCommandHint(`failed (exit ${captured.exitCode ?? 'signal'}${reason === null ? '' : `: ${reason}`})`),
    } satisfies StatusLineCommandResult
  }
  const line = firstLine(captured.stdout)
  return line === null
    ? ({ _tag: 'Failed', hint: statusLineCommandHint('printed nothing') } satisfies StatusLineCommandResult)
    : ({ _tag: 'Text', text: line } satisfies StatusLineCommandResult)
})

/** The fallback entries and one-line hint a failed command shows: the item list the person configured, then the hint. */
const statusLineFallback = (options: {
  readonly setting: StatusLineSetting
  readonly session: StatusLineSession
  readonly pluginItems?: ReadonlyArray<StatusItemText> | undefined
  readonly hint: string
}) => ({
  text: statusLineText(renderStatusLine({ setting: { items: options.setting.items }, session: options.session, pluginItems: options.pluginItems })),
  hint: options.hint,
})

/** The shared status line's renderer, joined text, command runner and failed-command fallback. */
export class StatusLine {
  static readonly render = renderStatusLine
  static readonly text = statusLineText
  static readonly runCommand = runStatusLineCommand
  static readonly fallback = statusLineFallback
  static readonly homeRelative = homeRelative
}

const terminalTitleActivity = (session: StatusLineSession): string | null => {
  switch (session.status ?? session.runState ?? null) {
    case 'waitingApproval':
    case 'approval':
      return '⏸ Action Required'
    case 'running':
    case 'working':
      return '⠋'
    case 'waiting':
    case 'queued':
      return '⏳'
    default:
      return null
  }
}

const basenameOf = (path: string): string =>
  path
    .replace(/[\\/]+$/u, '')
    .split(/[\\/]/u)
    .filter(Boolean)
    .at(-1) ?? path

const terminalTitleItemText = (id: string, session: StatusLineSession): string | null => {
  switch (id) {
    case 'activity':
      return terminalTitleActivity(session)
    case 'thread-name':
      return textOf(session.threadName)
    case 'project-name':
      return session.project === null || session.project === undefined || session.project === '' ? null : basenameOf(session.project)
    case 'current-dir':
      return textOf(session.project)
    case 'model': {
      const model = textOf(session.model)
      const agent = textOf(session.agent)
      if (model === null && agent === null) return null
      return `${agent ?? 'default'}${model === null ? '' : ` · ${model}`}`
    }
    case 'git-branch':
      return textOf(session.branch)
    case 'status':
      return textOf(session.status ?? session.runState)
    default:
      return null
  }
}

/**
 * Sanitizes untrusted title text the way Codex does: one line, controls and bidi/invisible formatting removed,
 * whitespace collapsed, at most 240 characters. A title never terminates its OSC sequence early.
 */
const sanitizeTerminalTitle = (title: string, maxChars = 240): string => {
  let out = ''
  let count = 0
  let pendingSpace = false
  for (const ch of title) {
    if (/\s/u.test(ch)) {
      pendingSpace = out !== ''
      continue
    }
    const code = ch.codePointAt(0) ?? 0
    const invisible =
      code <= 0x1f ||
      code === 0x7f ||
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x061c ||
      code === 0x180e ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      (code >= 0xfe00 && code <= 0xfe0f) ||
      (code >= 0x1d173 && code <= 0x1d17a)
    if (invisible) continue
    if (pendingSpace) {
      if (count + 1 >= maxChars) break
      out += ' '
      count += 1
      pendingSpace = false
    }
    if (count >= maxChars) break
    out += ch
    count += 1
  }
  return out
}

/**
 * The terminal title for `tui.terminalTitle`, or null when the setting is unset or empty (off by default). The
 * items join with ` · `; a title whose visible text is empty is null, never an empty OSC sequence.
 */
const renderTerminalTitle = (options: { readonly setting?: TerminalTitleSetting | null | undefined; readonly session: StatusLineSession }): string | null => {
  if (options.setting === undefined || options.setting === null || options.setting.items.length === 0) return null
  const parts = options.setting.items.flatMap(id => {
    const text = terminalTitleItemText(id, options.session)
    return text === null || text.trim() === '' ? [] : [text.trim()]
  })
  if (parts.length === 0) return null
  const title = sanitizeTerminalTitle(parts.join(' · '))
  return title === '' ? null : title
}

/** The OSC 0 bytes that set the terminal window/tab title. */
const terminalTitleSequence = (title: string): string => `\u001b]0;${title}\u0007`

/** The terminal title's text sanitizer, renderer and OSC 0 sequence. */
export class TerminalTitle {
  static readonly sanitize = sanitizeTerminalTitle
  static readonly render = renderTerminalTitle
  static readonly sequence = terminalTitleSequence
}
