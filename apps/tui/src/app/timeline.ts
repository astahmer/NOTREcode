// Ported from plugins/threads/src/ui/timeline.ts (this repository, MIT): the TUI and the web build the same rows from a thread.
import { TerminalMessages } from '@notrecode/agent-loop/terminal-messages'
import {
  Interrupts,
  cutOffLine,
  cutOffPartKind,
  interruptPartKind,
  type Message as ThreadMessage,
  ModelChanges,
  modelChangePartKind,
  RemoteStalls,
  remoteStallPartKind,
} from '@notrecode/threads/contracts'
import type { TuiLook } from '@notrecode/runtime-contracts/cli-settings'
import { Match, Option, Schema } from 'effect'
import type { Style } from '../render/style.ts'
import { Text } from '../render/text.ts'
import { FeatureRegistry } from './features/index.ts'
import { Lists } from './lists.ts'
import { markdownLines, type Line, type Span } from './markdown.ts'
import type { Model } from './model.ts'
import { ApprovalAnswers } from './approval-answers.ts'
import { Look } from './look.ts'
import { TuiStatusLine } from './status-line.ts'
import type { Theme } from './theme.ts'
import type { FindRow } from './transcript-find.ts'
import type { DrawnRow, ViewportBlock } from './transcript-viewport.ts'

/** Where a tool call stands, from its result part or the live `agent.events` of the running turn. */
type ToolStatus = 'running' | 'approval' | 'done' | 'failed' | 'idle'

/** A steering message's delivery, from `agent.events` `SteerDelivery`: queued → delivered → applied. */
export interface SteerStatus {
  readonly state: 'queued' | 'delivered' | 'applied'
  readonly mode: 'next-step' | 'now'
}

export type Item =
  | {
      readonly _tag: 'User'
      readonly key: string
      readonly author: string | undefined
      readonly text: string
      readonly steer: SteerStatus | undefined
      /** Attached files, drawn as chips: name, type and size. */
      readonly files: ReadonlyArray<{ readonly name: string; readonly mediaType: string; readonly size: number | undefined }>
    }
  | { readonly _tag: 'Prose'; readonly key: string; readonly author: string | undefined; readonly text: string; readonly live: boolean }
  | {
      readonly _tag: 'Tool'
      readonly key: string
      readonly callId: string
      readonly tool: string
      readonly input: Schema.Json
      readonly result: { readonly output: Schema.Json; readonly isError: boolean } | undefined
      readonly status: ToolStatus
    }
  | { readonly _tag: 'Notice'; readonly key: string; readonly text: string }
  /** A finished turn (`tui.look.turnVerbs`): how long it took from the person's message to the agent's last one, and when it ended. */
  | { readonly _tag: 'Turn'; readonly key: string; readonly ms: number; readonly at: number }
  | {
      /** A turn that ended failed: the reason the run recorded, and the recovery hint it carries when it carries one. */
      readonly _tag: 'Failure'
      readonly key: string
      readonly reason: string
      readonly hint: string | undefined
    }

export interface LiveStep {
  readonly runId: string
  readonly step: number
  readonly text: string
  readonly calls: ReadonlyArray<{ readonly callId: string; readonly operationId: string; readonly input: Schema.Json }>
}

export const emptyLive: LiveStep = { runId: '', step: 0, text: '', calls: [] }

export interface TimelineInput {
  readonly messages: ReadonlyArray<ThreadMessage>
  readonly live: LiveStep
  readonly toolStatus: Readonly<Record<string, 'running' | 'approval' | 'done' | 'failed'>>
  /** The local participant: their messages carry no name. */
  readonly me: string
  readonly busy: boolean
  readonly steers: Readonly<Record<string, SteerStatus>>
  /**
   * Display names by participant id, from `participants.resolve` (at most 200 ids per call). Optional: without it the
   * timeline prints the ids it always printed, and passing it never changes a row whose name equals that id.
   */
  readonly names?: ReadonlyMap<string, string>
  /** The outcome of the run that ended last: a failed one is drawn as the transcript's own row. */
  readonly lastRun?: Model['lastRun'] | undefined
  /** Whether each finished turn ends with a `Turn` item instead of the model receipt (`tui.look.turnVerbs`). */
  readonly turns?: boolean
}

/** The loop stamps each step's message with `{ runId, step }` under this extension kind. */
const stepKind = 'agent.step'
const compactionKind = 'agent.compaction'
const StepStamp = Schema.Struct({ runId: Schema.String, step: Schema.Number })
const decodeStamp = Schema.decodeUnknownOption(StepStamp)

const stampOf = (message: ThreadMessage) => {
  for (const part of message.parts) if (part._tag === 'Extension' && part.kind === stepKind) return Option.getOrUndefined(decodeStamp(part.data))
  return undefined
}

/** One step of one run, as the set of posted steps holds it. */
const stepKey = (step: { readonly runId: string; readonly step: number }): string => `${step.runId}:${String(step.step)}`

/** The steps whose message the thread holds: a live step found there gives way to it. */
const stepsOf = (messages: ReadonlyArray<ThreadMessage>): ReadonlySet<string> =>
  new Set(
    messages.flatMap(message => {
      const stamp = stampOf(message)
      return stamp === undefined ? [] : [stepKey(stamp)]
    }),
  )

const nameOf = (id: string, names: ReadonlyMap<string, string> | undefined): string => names?.get(id) ?? id.replace(/^agent:/u, '')

/** Every tool result the thread holds, by call id: what a call's row resolves its status from. */
type Results = ReadonlyMap<string, { readonly output: Schema.Json; readonly isError: boolean }>

const resultsOf = (messages: ReadonlyArray<ThreadMessage>): Results => {
  const results = new Map<string, { readonly output: Schema.Json; readonly isError: boolean }>()
  for (const message of messages)
    for (const part of message.parts) if (part._tag === 'ToolResult') results.set(part.callId, { output: part.output, isError: part.isError })
  return results
}

const statusOf = (input: TimelineInput, results: Results, callId: string): ToolStatus => {
  const result = results.get(callId)
  if (result !== undefined) return result.isError ? 'failed' : 'done'
  return input.toolStatus[callId] ?? (input.busy ? 'running' : 'idle')
}

/**
 * What separates a run's reason from the recovery hint it carries: `plugins/runs/src/run-control.ts` writes a failed
 * run's reason as `<Tag>: <message> — <hint>`, so `runs.get`, `notre runs show` and this row all name a next step.
 */
const hintSeparator = ' — '

/** A leading `<Tag>: ` on the reason: the error's own name, which is not what a reader acts on. */
const tagPrefix = /^[A-Z][A-Za-z0-9]*(?:\.[A-Z][A-Za-z0-9]*)*: /u

/**
 * A turn that ended failed, as the one row it leaves: the reason's first line without its error tag, and the hint under
 * it when the failure carried one. The rest of the reason is a detail (`runs.get` has it whole), never a transcript row.
 */
const failedTurnOf = (lastRun: Model['lastRun'] | undefined): Item | undefined => {
  if (lastRun === null || lastRun === undefined || lastRun.state !== 'failed') return undefined
  const [first = ''] = (lastRun.reason ?? '').split('\n')
  const line = first.trim()
  if (line === '') return undefined
  const cut = line.lastIndexOf(hintSeparator)
  const said = (cut < 0 ? line : line.slice(0, cut)).replace(tagPrefix, '').trim()
  const hint = cut < 0 ? '' : line.slice(cut + hintSeparator.length).trim()
  return { _tag: 'Failure', key: 'last-run', reason: said === '' ? line : said, hint: hint === '' ? undefined : hint }
}

/** The items the thread's own messages draw: everything the run has already posted. */
const postedItemsOf = (input: TimelineInput, results: Results): ReadonlyArray<Item> => {
  const items: Array<Item> = []
  /** The first answer's receipt, held until its turn ends (the next message a person sends, or the transcript's end), as the web draws it. */
  let receipt: Item | undefined
  /** The person's message the open turn started at, and the agent's last message in it. */
  let turn: { readonly key: string; readonly at: number; end: number | undefined } | undefined
  const settle = () => {
    if (receipt !== undefined) items.push(receipt)
    receipt = undefined
    if (turn?.end !== undefined) items.push({ _tag: 'Turn', key: `${turn.key}:turn`, ms: Math.max(0, turn.end - turn.at), at: turn.end })
    turn = undefined
  }
  for (const message of input.messages) {
    // What a subagent asks this thread's agent reads the same whoever posted it.
    const asked = TerminalMessages.subagentQuestion(message.parts)
    if (asked !== undefined) {
      items.push({ _tag: 'Prose', key: message.id, author: nameOf(message.author.id, input.names), text: asked, live: false })
      continue
    }
    if (message.author.kind === 'human') {
      settle()
      if (input.turns === true) turn = { key: message.id, at: message.at, end: undefined }
      const text = TerminalMessages.answers(message.parts) ?? message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')
      const files = message.parts.flatMap(part =>
        part._tag === 'AttachmentRef' ? [{ name: part.name ?? part.uri, mediaType: part.mediaType, size: part.size }] : [],
      )
      const author = message.author.id === input.me ? undefined : message.author.id
      if (text.trim() !== '' || files.length > 0) items.push({ _tag: 'User', key: message.id, author, text, steer: input.steers[message.id], files })
      continue
    }
    const author = nameOf(message.author.id, input.names)
    if (turn !== undefined) turn.end = message.at
    // The loop's context reminder is for its agent: one quiet line, never its `<system-reminder>` text.
    const reminder = TerminalMessages.notice(message.parts)
    if (reminder !== undefined) {
      items.push({ _tag: 'Notice', key: message.id, text: reminder })
      continue
    }
    message.parts.forEach((part, index) => {
      const key = `${message.id}:${index}`
      if (part._tag === 'Text' && part.text.trim() !== '') items.push({ _tag: 'Prose', key, author, text: part.text, live: false })
      if (part._tag === 'ToolCall')
        items.push({
          _tag: 'Tool',
          key,
          callId: part.callId,
          tool: part.tool,
          input: part.input,
          result: results.get(part.callId),
          status: statusOf(input, results, part.callId),
        })
      if (part._tag === 'Extension' && part.kind === compactionKind) items.push({ _tag: 'Notice', key, text: 'Context compacted' })
      if (part._tag === 'Extension' && part.kind === modelChangePartKind) {
        const change = ModelChanges.decode(part.data)
        const first = change === undefined ? undefined : ModelChanges.receipt(change)
        // A look that ends turns with their time says no receipt: the footer and the welcome already name the model.
        if (first !== undefined) receipt = input.turns === true ? undefined : { _tag: 'Notice', key: `${message.id}:receipt`, text: first }
        else if (change !== undefined) items.push({ _tag: 'Notice', key, text: ModelChanges.describe(change) })
      }
      if (part._tag === 'Extension' && part.kind === cutOffPartKind) items.push({ _tag: 'Notice', key, text: cutOffLine })
      if (part._tag === 'Extension' && part.kind === remoteStallPartKind) {
        const stall = RemoteStalls.decode(part.data)
        if (stall !== undefined) items.push({ _tag: 'Notice', key, text: RemoteStalls.describe(stall) })
      }
      if (part._tag === 'Extension' && part.kind === interruptPartKind) {
        const interrupt = Interrupts.decode(part.data)
        // The terminal is the surface this reader stops turns from: a stop from the page names the page.
        if (interrupt !== undefined)
          items.push({
            _tag: 'Notice',
            key,
            text: Interrupts.describe(interrupt, {
              me: input.me,
              channel: 'tui',
              nameOf: input.names === undefined ? undefined : id => input.names?.get(id) ?? id,
            }),
          })
      }
    })
  }
  // A turn still running has no time yet.
  if (input.busy) turn = undefined
  settle()
  const failed = failedTurnOf(input.lastRun)
  if (failed !== undefined) items.push(failed)
  return items
}

/** The items the running step draws until its own message lands. */
const liveItemsOf = (input: TimelineInput, results: Results, steps: ReadonlySet<string>): ReadonlyArray<Item> => {
  const items: Array<Item> = []
  if (input.live.runId !== '' && !steps.has(stepKey(input.live))) {
    if (input.live.text !== '') items.push({ _tag: 'Prose', key: 'live', author: undefined, text: input.live.text, live: true })
    for (const call of input.live.calls)
      items.push({
        _tag: 'Tool',
        key: `live:${call.callId}`,
        callId: call.callId,
        tool: call.operationId,
        input: call.input,
        result: results.get(call.callId),
        status: statusOf(input, results, call.callId),
      })
  }
  return items
}

/**
 * The thread as items to draw: user messages, assistant prose, one row per tool call with its result folded in, and the
 * running step's streamed text and calls until its message is posted.
 */
export const timelineItems = (input: TimelineInput): ReadonlyArray<Item> => {
  const results = resultsOf(input.messages)
  return [...postedItemsOf(input, results), ...liveItemsOf(input, results, stepsOf(input.messages))]
}

/** One drawn row: the spans of a markdown line, the item it belongs to, and whether it is part of the inline card. */
export interface TimelineRow extends Line {
  readonly item?: number
  /** A line of the inline card; `buttons` marks its `[a] approve  [r] reject …` line. */
  readonly card?: 'body' | 'buttons'
}

/** The transcript as the frame draws it: the rows, and the blocks a viewport anchors against. */
interface Transcript {
  readonly rows: ReadonlyArray<TimelineRow>
  readonly blocks: ReadonlyArray<ViewportBlock>
  /** The rows the error banner takes above the transcript; the viewport must not count them. */
  readonly banner: number
}

const json = (value: Schema.Json | undefined): string => {
  if (value === undefined) return ''
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return String(value)
  }
}

/** A one-line summary of a tool input: its string fields as `key=value`, else compact JSON. */
const summarize = (input: Schema.Json): string => {
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const fields = Object.entries(input)
      .filter(([, value]) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      .map(([key, value]) => `${key}=${String(value).replace(/\s+/gu, ' ')}`)
    if (fields.length > 0) return fields.join(' ')
    if (Object.keys(input).length === 0) return ''
  }
  return JSON.stringify(input) ?? ''
}

const statusGlyph = (status: ToolStatus, theme: Theme): Span => {
  switch (status) {
    case 'running':
      return { text: '… running', style: theme.accent }
    case 'approval':
      return { text: '⏸ permission', style: theme.warn }
    case 'done':
      return { text: '✓', style: theme.ok }
    case 'failed':
      return { text: '✗ failed', style: theme.error }
    case 'idle':
      return { text: '·', style: theme.faint }
  }
}

const capLines = (text: string, width: number, max: number, style: Style, theme: Theme): ReadonlyArray<Line> => {
  const rows = text.split('\n').flatMap(row => Text.wrap(row, Math.max(1, width)))
  const shown = rows.slice(0, max).map(row => ({ spans: [{ text: `    ${row}`, style }] }))
  return rows.length > max ? [...shown, { spans: [{ text: `    … ${rows.length - max} more lines`, style: theme.faint }] }] : shown
}

/** One attached file as a chip: ` ▤ shot.png · image/png · 7 KB `. Images are not drawn in a terminal. */
const fileChip = (file: { readonly name: string; readonly mediaType: string; readonly size: number | undefined }) => {
  const size = file.size === undefined ? '' : file.size < 1024 ? ` · ${file.size} B` : ` · ${Math.round(file.size / 1024)} KB`
  return ` ▤ ${file.name} · ${file.mediaType}${size} `
}

interface PreviousRows {
  speaker: string
  answer: string
  /**
   * In the `verbs` tool rows (`tui.look`), what this item's call draws: the summary of the run of finished calls it starts,
   * `null` when an earlier call's summary already counts it, `undefined` when it is not folded (running, waiting).
   */
  group?: string | null | undefined
}

/**
 * The runs of finished calls the `verbs` tool rows fold into one line, by item index: the first call of a run carries
 * the run's summary, the others `null`. Anything that is not a finished call (an answer, a notice, a call still running
 * or waiting) ends a run.
 */
const toolGroups = (items: ReadonlyArray<Item>, look: TuiLook): ReadonlyMap<number, string | null> => {
  const groups = new Map<number, string | null>()
  if (!Look.verbs(look)) return groups
  let start = -1
  let tools: Array<string> = []
  const close = () => {
    if (start !== -1) groups.set(start, Look.summary(look, tools))
    start = -1
    tools = []
  }
  for (const [index, item] of items.entries()) {
    if (item._tag === 'Tool' && (item.status === 'done' || item.status === 'failed')) {
      if (start === -1) start = index
      else groups.set(index, null)
      tools.push(item.tool)
    } else close()
  }
  close()
  return groups
}

/** Plain source lines for `/raw`: every line carries no prefix, decoration or rich style, so selection copies it clean. */
const rawText = (text: string, width: number, theme: Theme): ReadonlyArray<Line> =>
  text === '' ? [] : Text.wrap(text, Math.max(1, width)).map(row => (row === '' ? { spans: [] } : { spans: [{ text: row, style: theme.text }] }))

/**
 * One item as `/raw` draws it: message text and Markdown source verbatim, tool input and output plain, no headings. A look
 * with `rawCommands` reads it as the Codex CLI's raw mode does: a blank line between items, a command as `$ <command>`
 * with its output and end line, and the approval record and the turn line kept.
 */
const rawItemRows = (item: Item, width: number, theme: Theme, look: TuiLook, above: boolean, decisions: Model['decisions']): ReadonlyArray<Line> => {
  const terminal = look.rawCommands !== undefined
  const rows = Match.valueTags(item, {
    User: item => [...rawText(item.text, width, theme), ...item.files.flatMap(file => rawText(file.name, width, theme))],
    Prose: item => rawText(item.text, width, theme),
    Tool: item => {
      const decision = terminal ? decisions[item.callId] : undefined
      const record = decision === undefined ? null : Look.record(look, decision, item.tool, item.input)
      // Plain words for selection: the mark is decoration (the Codex CLI's raw record has none).
      const words = record?.flatMap(part => (part.kind === 'mark' ? [] : [part.text])).join('') ?? ''
      const recorded = words === '' ? [] : [...rawText(words, width, theme), { spans: [] }]
      const command = Look.rawCommand(look, item.input, item.result?.output)
      if (command !== null)
        return [
          ...recorded,
          ...rawText(command.command, width, theme),
          ...rawText(command.output.replace(/\n$/u, ''), width, theme),
          ...(command.end === null ? [] : [{ spans: [{ text: command.end.text, style: command.end.ok ? theme.ok : theme.error }] }]),
        ]
      const input =
        item.input === null || typeof item.input !== 'object' || Array.isArray(item.input) || Object.keys(item.input).length === 0
          ? ''
          : ` ${JSON.stringify(item.input)}`
      const rows: Array<Line> = [...recorded, ...rawText(`${item.tool}${input}`, width, theme)]
      if (item.result !== undefined) {
        const output = typeof item.result.output === 'string' ? item.result.output : json(item.result.output)
        rows.push(...rawText(output, width, theme))
      }
      return rows
    },
    Notice: item => rawText(item.text, width, theme),
    // A turn's "Worked for" line is decoration the look draws, not text the thread holds, unless the look keeps it.
    Turn: item => (terminal ? rawText(Look.turnLine(look, item.key, item.ms, item.at), width, theme) : []),
    Failure: item => [...rawText(item.reason, width, theme), ...(item.hint === undefined ? [] : rawText(item.hint, width, theme))],
  })
  return terminal && above && rows.length > 0 ? [{ spans: [] }, ...rows] : rows
}

/** The rows one item draws at `width`, top first; `above` is whether anything was drawn before it. */
const itemRows = (
  item: Item,
  width: number,
  theme: Theme,
  selected: boolean,
  expanded: ReadonlyArray<string>,
  comments: ReadonlyArray<string>,
  above: boolean,
  previous: PreviousRows,
  look: TuiLook,
  raw: boolean,
  decisions: Model['decisions'] = {},
): ReadonlyArray<Line> => {
  if (raw) return rawItemRows(item, width, theme, look, above, decisions)
  const mark = selected ? '›' : ' '
  const rows: Array<Line> = []
  return Match.valueTags(item, {
    User: item => {
      if (above) rows.push({ spans: [] })
      if (Look.marks(look)) {
        // The person's message reads as the prompt it was typed at: the prompt mark, then the text, wrapped under it.
        const prompt = Look.prompt(look)
        const indent = ' '.repeat(Text.width(prompt))
        for (const file of item.files)
          rows.push({
            spans: [
              { text: indent, style: theme.text },
              { text: fileChip(file), style: theme.codeLabel },
            ],
          })
        const text = item.steer === undefined ? item.text : `${item.text} (steer · ${item.steer.state})`
        // A theme that shades the person's rows (`promptRow` has a background) draws them on that shade, the text in full.
        const shaded = theme.promptRow.bg !== undefined
        const body = shaded ? theme.promptRow : theme.muted
        const mark = shaded ? { ...theme.promptRow, fg: theme.muted.fg } : theme.muted
        for (const [index, row] of Text.wrap(text, Math.max(1, width - Text.width(prompt) - 1)).entries())
          rows.push({
            spans: [
              { text: index === 0 ? prompt : indent, style: mark },
              { text: shaded ? `${row} ` : row, style: body },
            ],
          })
        previous.speaker = 'user'
        return rows
      }
      const steer = item.steer === undefined ? '' : ` · steer ${item.steer.mode} · ${item.steer.state}`
      rows.push({
        spans: [
          { text: `${mark}${item.author ?? 'you'}`, style: theme.user },
          { text: steer, style: theme.muted },
        ],
      })
      for (const file of item.files)
        rows.push({
          spans: [
            { text: '  ', style: theme.text },
            { text: fileChip(file), style: theme.codeLabel },
          ],
        })
      if (item.text !== '') for (const row of Text.wrap(item.text, Math.max(1, width - 3))) rows.push({ spans: [{ text: `  ${row}`, style: theme.text }] })
      previous.speaker = 'user'
      return rows
    },
    Prose: item => {
      const speaker = item.author ?? 'agent'
      if (Look.marks(look)) {
        // Each answer starts at a mark of its own, its lines under the text; no speaker name.
        if (above) rows.push({ spans: [] })
        previous.speaker = speaker
        previous.answer = item.text
        const answerMark = Look.answerMark(look)
        const indent = ' '.repeat(Text.width(answerMark))
        const body = markdownLines(
          item.text + (item.live ? '▍' : ''),
          Math.max(1, width - Text.width(answerMark) - 1),
          theme,
          FeatureRegistry.commentMarkdown(comments),
        )
        for (const [index, line] of body.entries())
          rows.push({
            spans: [{ text: index === 0 ? answerMark : indent, style: theme.text }, ...line.spans],
            ...(line.fill === undefined ? {} : { fill: line.fill }),
          })
        return rows
      }
      if (speaker !== previous.speaker) {
        if (above) rows.push({ spans: [] })
        rows.push({ spans: [{ text: `${mark}${speaker}`, style: theme.agent }] })
      }
      previous.speaker = speaker
      // A model with nothing reachable answers every turn with the same words (the offline fallback): the paragraph is
      // drawn once, and each repeat keeps one row so the timeline still selects and clicks it.
      if (item.text !== '' && !item.live && item.text === previous.answer) {
        rows.push({ spans: [{ text: `${mark}  ↳ the same answer as above`, style: theme.faint }] })
        return rows
      }
      previous.answer = item.text
      const body = markdownLines(item.text + (item.live ? '▍' : ''), Math.max(1, width - 3), theme, FeatureRegistry.commentMarkdown(comments))
      for (const line of body) rows.push({ spans: [{ text: '  ', style: theme.text }, ...line.spans], ...(line.fill === undefined ? {} : { fill: line.fill }) })
      return rows
    },
    Tool: item => {
      const open = expanded.includes(item.callId)
      const decision = decisions[item.callId]
      const record = decision === undefined ? null : Look.record(look, decision, item.tool, item.input)
      if (record !== null) {
        // What the person answered, above the call it let run (the Codex CLI's approval history cell).
        if (above) rows.push({ spans: [] })
        const styles = { mark: decision === 'rejected' ? theme.error : theme.ok, text: theme.text, strong: theme.heading, command: theme.muted }
        rows.push({ spans: record.map(part => ({ text: part.text, style: styles[part.kind] })) })
      }
      if (Look.verbs(look)) {
        const group = previous.group
        // Folded into the summary an earlier call of the same run drew.
        if (group === null) return rows
        if (above && previous.speaker !== 'tool') rows.push({ spans: [] })
        previous.speaker = 'tool'
        if (group !== undefined) {
          const fold = Look.foldMark(look)
          rows.push({
            spans: [{ text: selected ? `›${fold.slice(1)}${group}` : `${fold}${group}`, style: item.status === 'failed' ? theme.error : theme.muted }],
          })
        } else if (Look.described(item.input) !== '' && Look.toolWords(look, item.tool).prefix !== undefined) {
          // A call that says what it does reads as that sentence, its command under it after the tool's prefix (`⎿  $ touch a`).
          const prefix = Look.toolWords(look, item.tool).prefix ?? ''
          rows.push({ spans: [{ text: `  ${Text.truncate(Look.described(item.input), Math.max(1, width - 2))}`, style: theme.text }] })
          rows.push({
            spans: [
              { text: '  ⎿  ', style: theme.faint },
              { text: Text.truncate(`${prefix}${Look.argument(item.input)}`, Math.max(1, width - 5)), style: theme.muted },
            ],
          })
        } else {
          const words = Look.toolWords(look, item.tool)
          const toolMark = Look.toolMark(look)
          const markStyle = item.status === 'approval' ? theme.warn : theme.accent
          if (words.running !== undefined) {
            // `● Running touch a`: the tool's word for what it does now, then the call's argument.
            const head = `${words.running} `
            const room = Math.max(0, width - Text.width(toolMark) - Text.width(head) - 1)
            rows.push({
              spans: [
                { text: toolMark, style: markStyle },
                { text: head, style: theme.heading },
                { text: Text.truncate(Look.argument(item.input), room), style: theme.text },
              ],
            })
          } else {
            const head = `${words.name}(`
            const room = Math.max(0, width - Text.width(toolMark) - Text.width(head) - 2)
            rows.push({
              spans: [
                { text: toolMark, style: markStyle },
                { text: head, style: theme.heading },
                { text: Text.truncate(Look.argument(item.input), room), style: theme.text },
                { text: ')', style: theme.heading },
              ],
            })
          }
        }
        if (open) {
          rows.push(...capLines(json(item.input), width - 4, 12, theme.text, theme))
          if (item.result !== undefined) {
            const output = typeof item.result.output === 'string' ? item.result.output : json(item.result.output)
            const lines = capLines(output, width - 6, 20, item.result.isError ? theme.error : theme.text, theme)
            lines.forEach((line, index) => rows.push({ spans: [{ text: index === 0 ? '  ⎿' : '   ', style: theme.faint }, ...line.spans] }))
          }
        }
        return rows
      }
      const glyph = statusGlyph(item.status, theme)
      const head = `${mark} ${open ? '▾' : '▸'} ${item.tool} `
      const room = Math.max(0, width - Text.width(head) - Text.width(glyph.text) - 2)
      rows.push({
        spans: [
          { text: head, style: theme.accent },
          { text: Text.fit(summarize(item.input), room), style: theme.muted },
          { text: ' ', style: theme.text },
          glyph,
        ],
      })
      if (open) {
        rows.push({ spans: [{ text: '    input', style: theme.faint }] })
        rows.push(...capLines(json(item.input), width - 4, 12, theme.text, theme))
        if (item.result !== undefined) {
          rows.push({ spans: [{ text: item.result.isError ? '    error' : '    output', style: item.result.isError ? theme.error : theme.faint }] })
          const output = typeof item.result.output === 'string' ? item.result.output : json(item.result.output)
          rows.push(...capLines(output, width - 4, 20, theme.text, theme))
        }
      }
      return rows
    },
    Notice: item => {
      if (Look.marks(look)) {
        if (above) rows.push({ spans: [] })
        for (const row of Text.wrap(`✻ ${item.text}`, Math.max(1, width - 2))) rows.push({ spans: [{ text: row, style: theme.faint }] })
        previous.speaker = 'notice'
        return rows
      }
      // A notice wraps inside the pane like any other row: a failover's reason is longer than a narrow transcript.
      for (const row of Text.wrap(`── ${item.text} ──`, Math.max(1, width - 2))) rows.push({ spans: [{ text: `  ${row}`, style: theme.faint }] })
      return rows
    },
    Turn: item => {
      if (above) rows.push({ spans: [] })
      rows.push({ spans: [{ text: Text.truncate(Look.turnLine(look, item.key, item.ms, item.at), Math.max(1, width - 1)), style: theme.faint }] })
      previous.speaker = 'notice'
      return rows
    },
    Failure: item => {
      if (above) rows.push({ spans: [] })
      for (const [index, row] of Text.wrap(item.reason, Math.max(1, width - 5)).entries())
        rows.push({
          spans: [
            { text: index === 0 ? `${mark}✗ ` : '  ', style: theme.error },
            { text: row, style: theme.error },
          ],
        })
      if (item.hint !== undefined)
        for (const row of Text.wrap(`→ ${item.hint}`, Math.max(1, width - 6)))
          rows.push({
            spans: [
              { text: '    ', style: theme.text },
              { text: row, style: theme.faint },
            ],
          })
      return rows
    },
  })
}

/**
 * A parked approval as the `menu` approval draws it (`tui.look`): a rule, the tool's title and the call's description, the request between two dashed
 * rules, and a numbered menu whose marked row Enter answers. The words of each tool come from the look's `tools`.
 */
const menuRows = (model: Model, width: number, theme: Theme): ReadonlyArray<TimelineRow> => {
  const pending = model.pending
  if (pending === null) return []
  const call = Timeline.items(model).findLast(item => item._tag === 'Tool' && item.status === 'approval')
  const tool = pending.tool ?? (call?._tag === 'Tool' ? call.tool : 'tool')
  const words = Look.toolWords(model.look, tool)
  const request = call?._tag === 'Tool' ? Look.argument(call.input) : pending.reason
  // The call's own words for what it does (a `description` field, as shell calls carry), never the generic reason.
  const input = call?._tag === 'Tool' ? call.input : undefined
  const described = input === undefined ? '' : Look.described(input)
  const row = (text: string, style: Style): TimelineRow => ({ spans: [{ text, style }], card: 'body' })
  const wrapped = (text: string, style: Style, indent = ' ') =>
    Text.wrap(text, Math.max(1, width - Text.width(indent) - 1)).map(line => row(`${indent}${line}`, style))
  const answers = Look.menuAnswers(model.look, words.name, input)
  const pick = Math.min(model.menuPick, answers.length - 1)
  const hint = model.look.approvalHint ?? 'esc to cancel'
  const lines = Look.menuLines(model.look, { title: words.title, request, reason: pending.reason, description: described })
  if (lines !== null) {
    // The pack's own words: each row a blank row apart, the first in bold, then the answers marked with the prompt.
    const prompt = Look.prompt(model.look)
    const indent = ' '.repeat(Text.width(prompt))
    return [
      ...lines.flatMap((line, index) => [...wrapped(line, index === 0 ? { ...theme.text, bold: true } : theme.text, indent), { spans: [] }]),
      { spans: [] },
      ...answers.flatMap((answer, index) =>
        Text.wrap(`${index + 1}. ${answer.label}`, Math.max(1, width - Text.width(prompt) - 1)).map((text, line) =>
          row(`${line === 0 && index === pick ? prompt : indent}${line === 0 ? '' : '   '}${text}`, index === pick ? theme.accent : theme.text),
        ),
      ),
      { spans: [] },
      { spans: [{ text: `${indent}${hint}`, style: theme.faint }], card: 'buttons' },
    ]
  }
  // A label too long for one row wraps under its own text, after the digit, as a terminal menu does.
  const answerRows = answers.flatMap((answer, index) => {
    const head = `${index === pick ? ' ❯ ' : '   '}${index + 1}. `
    const style = index === pick ? theme.accent : theme.text
    return Text.wrap(answer.label, Math.max(1, width - Text.width(head))).map((line, at) =>
      row(`${at === 0 ? head : ' '.repeat(Text.width(head))}${line}`, style),
    )
  })
  return [
    row('─'.repeat(Math.max(0, width)), theme.accent),
    row(` ${words.title}`, { ...theme.accent, bold: true }),
    ...(described === '' || described === request ? [] : wrapped(described, theme.muted)),
    { spans: [] },
    row('╌'.repeat(Math.max(0, width)), theme.faint),
    ...wrapped(request, theme.text),
    row('╌'.repeat(Math.max(0, width)), theme.faint),
    { spans: [] },
    row(' Do you want to proceed?', theme.text),
    ...answerRows,
    { spans: [] },
    { spans: [{ text: ` ${hint}`, style: theme.faint }], card: 'buttons' },
  ]
}

/**
 * `/model` as a short list under the transcript (`tui.look.modelPicker: inline`): a rule, its title, the numbered rows with
 * the current one ticked, "More models", the effort ←/→ sets and the keys. Rows line up their detail in one column.
 */
const modelMenuRows = (model: Model, width: number, theme: Theme): ReadonlyArray<TimelineRow> => {
  if (model.overlay._tag !== 'ModelMenu') return []
  const overlay = model.overlay
  const rows = Lists.modelMenu(model)
  const row = (text: string, style: Style): TimelineRow => ({ spans: [{ text: Text.truncate(text, Math.max(1, width)), style }], card: 'body' })
  const labels = rows.map(each => `${each.label}${each.current ? ' ✔' : ''}`)
  const column = Math.max(...labels.map(label => Text.width(label))) + 2
  const listed = rows.map((each, index): TimelineRow => {
    const marked = index === overlay.index
    const head = `${marked ? '  ❯ ' : '    '}${each.more ? '▸ ' : `${index + 1}.`}  `
    const label = labels[index] ?? each.label
    const text = each.more ? `${head}${each.label}` : `${head}${label}${' '.repeat(Math.max(1, column - Text.width(label)))}${each.detail}`
    return row(text, marked ? theme.accent : each.more ? theme.muted : theme.text)
  })
  const effort = overlay.effort ?? 'medium'
  const named = `${effort.charAt(0).toUpperCase()}${effort.slice(1)} effort${effort === model.statusFacts.effort || overlay.effort === null ? ' (default)' : ''}`
  return [
    row('▔'.repeat(Math.max(0, width)), theme.accent),
    row('  Select model', { ...theme.accent, bold: true }),
    row('  Your pick is the default for new turns here. For another agent or model, use ctrl+p.', theme.muted),
    { spans: [] },
    ...listed,
    { spans: [] },
    {
      spans: [
        { text: `  ${Look.effortGlyph(overlay.effort)} `, style: theme.accent },
        { text: named, style: theme.text },
        { text: ' ←/→ to adjust', style: theme.faint },
      ],
      card: 'body',
    },
    { spans: [] },
    { spans: [{ text: '  ↑/↓ to navigate · enter to save · esc to cancel', style: theme.faint }], card: 'buttons' },
  ]
}

/** A local command and its answer, kept in the transcript as a terminal keeps a command line: `❯ /model` and `⎿ Kept model as …`. */
const echoRows = (model: Model, width: number, theme: Theme): ReadonlyArray<TimelineRow> => {
  const prompt = Look.prompt(model.look)
  const shaded = theme.promptRow.bg !== undefined
  return model.echoes.flatMap((echo): ReadonlyArray<TimelineRow> => [
    { spans: [] },
    {
      spans: [
        { text: prompt, style: shaded ? { ...theme.promptRow, fg: theme.muted.fg } : theme.muted },
        { text: shaded ? `${echo.command} ` : echo.command, style: shaded ? theme.promptRow : theme.muted },
      ],
    },
    ...Text.wrap(echo.answer, Math.max(1, width - 5)).map((line, index): TimelineRow => ({
      spans: [
        { text: index === 0 ? '  ⎿  ' : '     ', style: theme.faint },
        { text: line, style: theme.muted },
      ],
    })),
  ])
}

/**
 * Local command notes (`tui.look.notes`): each answer or failure as a line of the transcript with its mark (`• `, `■`),
 * wrapped under the mark, as the Codex CLI writes an info or error event into its history.
 */
const noteRows = (model: Model, width: number, theme: Theme): ReadonlyArray<TimelineRow> => {
  const marks = model.look.notes
  if (marks === undefined) return []
  return model.notes.flatMap((note): ReadonlyArray<TimelineRow> => {
    const mark = note.tone === 'error' ? marks.error : marks.info
    const markStyle = note.tone === 'error' ? theme.error : theme.muted
    const textStyle = note.tone === 'error' ? theme.error : theme.text
    return Text.wrap(note.text, Math.max(1, width - Text.width(mark))).map((line, index) => ({
      spans: [
        { text: index === 0 ? mark : ' '.repeat(Text.width(mark)), style: markStyle },
        { text: line, style: textStyle },
      ],
    }))
  })
}

/** The inline card under the transcript: the agent's question, else a parked approval. */
const cardRows = (model: Model, width: number, theme: Theme): ReadonlyArray<TimelineRow> => {
  const focused = model.focus === 'card'
  const title = (text: string): TimelineRow => ({
    spans: [{ text: ` ${text}`, style: { ...theme.card, ...theme.warn, bg: theme.card.bg } }],
    fill: theme.card,
    card: 'body',
  })
  const body = (text: string): ReadonlyArray<TimelineRow> =>
    Text.wrap(text, Math.max(1, width - 4)).map(row => ({ spans: [{ text: ` ${row}`, style: theme.card }], fill: theme.card, card: 'body' as const }))
  const keys = (text: string): TimelineRow => ({
    spans: [{ text: ` ${text}`, style: { ...theme.card, bold: focused } }],
    fill: theme.card,
    card: 'buttons',
  })
  if (model.overlay._tag === 'ModelMenu') return modelMenuRows(model, width, theme)
  if (model.question !== null)
    return [
      title('❓ Agent asks'),
      ...body(model.question.question),
      ...model.question.options.flatMap((option, index) => {
        const picked = model.questionPick.includes(option.label)
        const digit = index < 9 ? String(index + 1) : '·'
        const description = option.description === undefined ? '' : ` — ${option.description}`
        return body(`${picked ? '●' : '○'} [${digit}] ${option.label}${description}`)
      }),
      keys(focused ? '[1-9] pick  [enter] send  [tab] type  [esc] palette' : 'tab to answer · esc palette'),
    ]
  const answers = ApprovalAnswers.pending(model)
  // A wait its tool declares answers for (a question the agent asks) is answered with those, never approved.
  if (model.pending !== null && answers !== undefined)
    return [
      title('⏸ Waiting on you'),
      ...body(model.pending.reason),
      keys(
        focused
          ? [...answers.map(each => `[${each.key}] ${each.answer.label.toLowerCase()}`), '[esc] later'].join('  ')
          : `tab to answer · ${answers.map(each => `${each.key} ${each.answer.label.toLowerCase()}`).join(' · ')}`,
      ),
    ]
  if (model.pending !== null && Look.menu(model.look)) return menuRows(model, width, theme)
  if (model.pending !== null)
    return [title('⏸ Permission needed'), ...body(model.pending.reason), keys(focused ? '[a] approve  [r] reject  [esc] later' : 'tab to answer · a approve')]
  return []
}

/** A path that fits `width`: under the home folder it starts `~`, and when the whole does not fit, its tail after `…/`. */
const pathTail = (path: string, width: number, home: string | null): string => {
  const homed = home !== null && home !== '' && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path
  if (Text.width(homed) <= width) return homed
  const lead = homed.startsWith('~/') ? '~/' : ''
  const parts = homed.slice(lead.length).split('/')
  for (let start = 1; start < parts.length; start++) {
    const tail = `${lead}…/${parts.slice(start).join('/')}`
    if (Text.width(tail) <= width) return tail
  }
  return Text.truncate(parts.at(-1) ?? homed, width)
}

/**
 * The welcome block the look draws at the top of the transcript (`tui.look.welcome`): the name and version, the model the
 * next turn runs on with its agent, and the folder, between two blank rows. It scrolls away with the transcript, as a
 * terminal's first lines do.
 */
const welcomeRows = (model: Model, width: number, theme: Theme): ReadonlyArray<TimelineRow> => {
  const words = Look.welcome(model.look)
  if (words === null) return []
  const session = TuiStatusLine.session(model)
  const agent = session.agent ?? 'default'
  // The bare id: the session's label also carries the effort, which the effort row shows.
  const modelId = model.choice.model ?? ModelChanges.currentOf(model.messages)?.model ?? model.agents.find(each => each.isDefault)?.model ?? null
  const mark = ` ${words.mark}`
  const indent = ' '.repeat(Text.width(mark))
  const room = Math.max(1, width - indent.length)
  const line = (lead: string, spans: ReadonlyArray<{ readonly text: string; readonly style: Style }>): TimelineRow => ({
    spans: [{ text: lead, style: theme.accent }, ...spans],
  })
  return [
    { spans: [] },
    line(mark, [
      { text: words.title, style: { ...theme.text, bold: true } },
      // `welcome: true` names the build after the title; a look that sets its own title writes its version itself.
      ...(model.version === '' || model.look.welcome !== true ? [] : [{ text: ` v${model.version}`, style: theme.muted }]),
    ]),
    ...(words.model
      ? [line(indent, [{ text: Text.truncate(modelId === null ? agent : `${Lists.modelName(model, modelId)} · ${agent}`, room), style: theme.muted }])]
      : []),
    ...(session.project == null ? [] : [line(indent, [{ text: pathTail(session.project, room, model.home), style: theme.muted }])]),
    { spans: [] },
  ]
}

/** The keys a block answers to besides its own: a live call keeps its `callId` once its message is posted. */
const aliasesOf = (item: Item): ReadonlyArray<string> => (item._tag === 'Tool' && item.key.startsWith('live:') ? [item.callId] : [])

/** The rows the error banner takes above the transcript, at `width` columns. */
const bannerRows = (model: Model, width: number): number => (model.error === '' ? 0 : Text.wrap(`! ${model.error}`, Math.max(1, width - 1)).length)

/** Whether the look ends each turn with its time (`turnVerbs` with `marks`). */
const turnsOf = (model: Model): boolean => Look.marks(model.look) && (model.look.turnVerbs?.length ?? 0) > 0

/** What the timeline reads from a model, which is also what a posted half is valid for. */
const inputOf = (model: Model): TimelineInput => ({
  messages: model.messages,
  live: model.live,
  toolStatus: model.toolStatus,
  me: model.me,
  busy: model.run !== null,
  steers: model.steers,
  lastRun: model.lastRun,
  turns: turnsOf(model),
})

/** What the thread's own messages say, before any width or theme: read once, whatever the frame draws it with. */
interface History {
  /** The exact inputs the rest was read from, compared by identity. */
  readonly input: TimelineInput
  readonly results: Results
  readonly steps: ReadonlySet<string>
  readonly items: ReadonlyArray<Item>
}

let history: History | undefined

const historyOf = (model: Model): History => {
  if (
    history !== undefined &&
    history.input.messages === model.messages &&
    history.input.toolStatus === model.toolStatus &&
    history.input.steers === model.steers &&
    history.input.me === model.me &&
    history.input.busy === (model.run !== null) &&
    history.input.lastRun === model.lastRun &&
    history.input.turns === turnsOf(model)
  )
    return history
  const input = inputOf(model)
  const results = resultsOf(model.messages)
  history = { input, results, steps: stepsOf(model.messages), items: postedItemsOf(input, results) }
  return history
}

/** One item as the frame draws it: the rows it wrapped to, and the block a viewport anchors against. */
interface DrawnItem {
  readonly lines: ReadonlyArray<TimelineRow>
  readonly block: ViewportBlock
  /** Whether any row was drawn above it: the first one takes no blank row. */
  readonly above: boolean
  /** The speaker and answer it continued from, and those it left: the same item after the same rows draws the same. */
  readonly before: PreviousRows
  readonly after: PreviousRows
}

/** Everything the thread's own messages draw at one width, and what the streaming tail continues from. */
interface Posted {
  readonly history: History
  readonly comments: Model['comments']
  readonly look: Model['look']
  readonly width: number
  readonly theme: Theme
  readonly raw: boolean
  readonly decisions: Model['decisions']
  readonly expanded: Model['timeline']['expanded']
  /** `expanded` as a set: whether one call's card is open. */
  readonly open: ReadonlySet<string>
  /** The item drawn selected; `null` while the transcript has no focus or no selection. */
  readonly marked: number | null
  readonly drawn: ReadonlyArray<DrawnItem>
  readonly rows: ReadonlyArray<TimelineRow>
  readonly blocks: ReadonlyArray<ViewportBlock>
  /** The speaker and answer the tail continues from, so the first live row draws its header like the row above it. */
  readonly previous: PreviousRows
}

/**
 * The last posted halves built, most recent first. A model is drawn with two themes (the one on screen and the default
 * the keys measure against), and an open find bar reads each with every card open: four, or one would miss on every frame.
 */
const postedCache: Array<Posted> = []
const postedKept = 4

const markedOf = (model: Model): number | null => (model.focus === 'timeline' ? model.timeline.selected : null)

const samePlace = (left: PreviousRows, right: PreviousRows): boolean =>
  left.speaker === right.speaker && left.answer === right.answer && left.group === right.group

/** Whether two items draw the same rows: what each draws, by value for text and by identity for a call's payloads. */
const sameItem = (left: Item, right: Item): boolean => {
  if (left.key !== right.key) return false
  if (left._tag === 'User')
    return (
      right._tag === 'User' &&
      left.author === right.author &&
      left.text === right.text &&
      left.steer === right.steer &&
      left.files.length === right.files.length &&
      left.files.every((file, index) => {
        const other = right.files[index]
        return file.name === other?.name && file.mediaType === other.mediaType && file.size === other.size
      })
    )
  if (left._tag === 'Prose') return right._tag === 'Prose' && left.author === right.author && left.text === right.text && left.live === right.live
  if (left._tag === 'Tool')
    return (
      right._tag === 'Tool' &&
      left.callId === right.callId &&
      left.tool === right.tool &&
      left.input === right.input &&
      left.status === right.status &&
      left.result?.output === right.result?.output &&
      left.result?.isError === right.result?.isError
    )
  if (left._tag === 'Notice') return right._tag === 'Notice' && left.text === right.text
  if (left._tag === 'Turn') return right._tag === 'Turn' && left.ms === right.ms && left.at === right.at
  return right._tag === 'Failure' && left.reason === right.reason && left.hint === right.hint
}

/** One item's rows and its block, with the selection and the sentence the next item continues from applied. */
const drawnItem = (item: Item, index: number, model: Model, width: number, theme: Theme, above: boolean, before: PreviousRows): DrawnItem => {
  const after: PreviousRows = { ...before }
  const lines = itemRows(
    item,
    width,
    theme,
    markedOf(model) === index,
    model.timeline.expanded,
    model.comments,
    above,
    after,
    model.look,
    model.raw,
    model.decisions,
  ).map(line =>
    // A spacer row belongs to no item: it is never a click target and never takes the selection's style.
    line.spans.length === 0 ? line : { ...line, item: index },
  )
  const aliases = aliasesOf(item)
  return {
    lines,
    block: {
      itemKey: item.key,
      aliases,
      sourceOffset: 0,
      rows: lines.map((_, row) => ({ itemKey: item.key, sourceOffset: row, aliases, selectable: true })),
      selectable: true,
    },
    above,
    before,
    after,
  }
}

/**
 * The posted half of a transcript, reused while only the streaming tail changes. When the thread itself moves (a message
 * lands, a call settles, the selection steps) the half drawn before it lends every item that draws the same, so only the
 * ones that changed are wrapped again: wrapping is what a long thread spends its frame on.
 */
const postedOf = (model: Model, width: number, theme: Theme): Posted => {
  const read = historyOf(model)
  const marked = markedOf(model)
  const expanded = model.timeline.expanded
  const looksSame = (posted: Posted) =>
    posted.width === width &&
    posted.theme === theme &&
    posted.comments === model.comments &&
    posted.look === model.look &&
    posted.raw === model.raw &&
    posted.decisions === model.decisions
  const cached = postedCache.find(posted => looksSame(posted) && posted.expanded === expanded && posted.history === read && posted.marked === marked)
  if (cached !== undefined) {
    // Move it to the front: the entry a frame keeps asking for is the one that stays.
    postedCache.splice(postedCache.indexOf(cached), 1)
    postedCache.unshift(cached)
    return cached
  }
  const earlier = postedCache.find(posted => looksSame(posted) && posted.expanded === expanded)
  const near = earlier ?? postedCache.find(looksSame)
  const open = new Set(expanded)
  /** The rows `near` drew for this item, when nothing they show has changed. */
  const lent = (item: Item, index: number, above: boolean, before: PreviousRows): DrawnItem | undefined => {
    const drawn = near?.drawn[index]
    const was = near?.history.items[index]
    if (near === undefined || drawn === undefined || was === undefined) return undefined
    if ((near.marked === index) !== (marked === index) || drawn.above !== above || !samePlace(drawn.before, before) || !sameItem(was, item)) return undefined
    return item._tag === 'Tool' && near.open.has(item.callId) !== open.has(item.callId) ? undefined : drawn
  }
  let previous: PreviousRows = { speaker: '', answer: '' }
  const drawn: Array<DrawnItem> = []
  const rows: Array<TimelineRow> = []
  const groups = toolGroups(Timeline.items(model), model.look)
  for (const [index, item] of read.items.entries()) {
    const above = rows.length > 0
    const before: PreviousRows = { ...previous, group: groups.get(index) }
    const built = lent(item, index, above, before) ?? drawnItem(item, index, model, width, theme, above, before)
    drawn.push(built)
    rows.push(...built.lines)
    previous = built.after
  }
  const posted: Posted = {
    history: read,
    width,
    comments: model.comments,
    look: model.look,
    theme,
    raw: model.raw,
    decisions: model.decisions,
    expanded,
    open,
    marked,
    drawn,
    rows,
    blocks: drawn.map(entry => entry.block),
    previous,
  }
  // The half it continues from is out of date for this view, so it goes; the other views keep theirs.
  if (earlier !== undefined) postedCache.splice(postedCache.indexOf(earlier), 1)
  postedCache.unshift(posted)
  if (postedCache.length > postedKept) postedCache.length = postedKept
  return posted
}

/** The transcript last built, and the exact values it was built from, compared by identity. */
interface Drawn {
  readonly posted: Posted
  /** The card draws its keys by the focus, which the posted half does not read. */
  readonly focus: Model['focus']
  readonly live: Model['live']
  readonly questionPick: Model['questionPick']
  readonly question: Model['question']
  readonly pending: Model['pending']
  readonly menuPick: Model['menuPick']
  /** The welcome block's text: it reads the model and folder, which the posted half does not. */
  readonly welcome: string
  readonly approvalViews: Model['approvalViews']
  /** The short model list draws as the card does, from the overlay and the effort read. */
  readonly overlay: Model['overlay']
  readonly echoes: Model['echoes']
  readonly notes: Model['notes']
  readonly statusFacts: Model['statusFacts']
  readonly error: string
  readonly transcript: Transcript
}

let drawn: Drawn | undefined

/**
 * The transcript at one width: every row, and one block per item carrying its stable key, so a reader's anchor survives
 * appends, folds and a rewrap. Pure and style-only in `theme`: the row count never depends on the colors.
 *
 * The last one is kept: a frame redraws for a keystroke or a mouse move that changed none of this, and rebuilding every
 * row for the ones on screen is what a long thread spent its frame on. `posted` is the cached half, so its identity is the
 * key of everything the thread's own messages decide.
 */
const transcriptOf = (model: Model, width: number, theme: Theme): Transcript => {
  const posted = postedOf(model, width, theme)
  const welcome = welcomeRows(model, width, theme)
  const welcomeText = welcome.map(row => row.spans.map(span => span.text).join('')).join('\n')
  if (
    drawn !== undefined &&
    drawn.posted === posted &&
    drawn.welcome === welcomeText &&
    drawn.focus === model.focus &&
    drawn.live === model.live &&
    drawn.questionPick === model.questionPick &&
    drawn.question === model.question &&
    drawn.pending === model.pending &&
    drawn.menuPick === model.menuPick &&
    drawn.approvalViews === model.approvalViews &&
    drawn.overlay === model.overlay &&
    drawn.echoes === model.echoes &&
    drawn.notes === model.notes &&
    drawn.statusFacts === model.statusFacts &&
    drawn.error === model.error
  )
    return drawn.transcript
  const rows: Array<TimelineRow> = [...welcome, ...posted.rows]
  const blocks: Array<ViewportBlock> =
    welcome.length === 0
      ? [...posted.blocks]
      : [
          {
            itemKey: 'welcome',
            aliases: [],
            sourceOffset: 0,
            rows: welcome.map((_, row) => ({ itemKey: 'welcome', sourceOffset: row, aliases: [], selectable: false })),
            selectable: false,
          },
          ...posted.blocks,
        ]
  let previous = posted.previous
  const { items, results, steps } = posted.history
  const groups = toolGroups(Timeline.items(model), model.look)
  for (const [offset, item] of liveItemsOf(inputOf(model), results, steps).entries()) {
    const built = drawnItem(item, items.length + offset, model, width, theme, rows.length > 0, { ...previous, group: groups.get(items.length + offset) })
    previous = built.after
    rows.push(...built.lines)
    blocks.push(built.block)
  }
  const echoes = echoRows(model, width, theme)
  if (echoes.length > 0) {
    const block = rows.length > 0 ? echoes : echoes.slice(1)
    rows.push(...block)
    blocks.push({
      itemKey: 'echoes',
      aliases: [],
      sourceOffset: 0,
      rows: block.map((_, row) => ({ itemKey: 'echoes', sourceOffset: row, aliases: [], selectable: false })),
      selectable: false,
    })
  }
  const notes = noteRows(model, width, theme)
  if (notes.length > 0) {
    const block = rows.length > 0 ? [{ spans: [] }, ...notes] : notes
    rows.push(...block)
    blocks.push({
      itemKey: 'notes',
      aliases: [],
      sourceOffset: 0,
      rows: block.map((_, row) => ({ itemKey: 'notes', sourceOffset: row, aliases: [], selectable: false })),
      selectable: false,
    })
  }
  const card = cardRows(model, width, theme)
  if (card.length > 0) {
    // The blank row above the card belongs to the card's block, so the rows and the blocks stay one list.
    const block: ReadonlyArray<TimelineRow> = rows.length > 0 ? [{ spans: [] }, ...card] : card
    rows.push(...block)
    blocks.push({
      itemKey: 'card',
      aliases: [],
      sourceOffset: 0,
      rows: block.map((_, row) => ({ itemKey: 'card', sourceOffset: row, aliases: [], selectable: false })),
      selectable: false,
    })
  }
  const transcript: Transcript = { rows, blocks, banner: bannerRows(model, width) }
  drawn = {
    posted,
    focus: model.focus,
    live: model.live,
    questionPick: model.questionPick,
    question: model.question,
    pending: model.pending,
    menuPick: model.menuPick,
    welcome: welcomeText,
    approvalViews: model.approvalViews,
    overlay: model.overlay,
    echoes: model.echoes,
    notes: model.notes,
    statusFacts: model.statusFacts,
    error: model.error,
    transcript,
  }
  return transcript
}

/** Every loaded call of one history and one live step: the cards a find query reads open. */
interface OpenCalls {
  readonly history: History
  readonly live: Model['live']['calls']
  readonly posted: boolean
  readonly calls: ReadonlyMap<string, string>
  readonly expanded: ReadonlyArray<string>
}

let openCalls: OpenCalls | undefined

/** Kept while the calls stay the same: a new `expanded` list per frame would wrap the whole thread again for each one. */
const openCallsOf = (model: Model): OpenCalls => {
  const read = historyOf(model)
  const posted = read.steps.has(stepKey(model.live))
  if (openCalls !== undefined && openCalls.history === read && openCalls.live === model.live.calls && openCalls.posted === posted) return openCalls
  const tools = Timeline.items(model).flatMap(item => (item._tag === 'Tool' ? [item] : []))
  openCalls = {
    history: read,
    live: model.live.calls,
    posted,
    calls: new Map(tools.map(item => [item.key, item.callId])),
    expanded: tools.map(item => item.callId),
  }
  return openCalls
}

/** Whether the card (a waiting approval or question) falls inside the window. */
const cardDrawn = (window: ReadonlyArray<DrawnRow>): boolean => window.some(row => row.itemKey === 'card')

/** The transcript the view, the keys and the mouse share: one thread's rows and the anchors a reader keeps. */
export class Timeline {
  /** The items of a thread, as a model holds it. */
  static readonly items = (model: Model): ReadonlyArray<Item> => {
    const { items, results, steps } = historyOf(model)
    return [...items, ...liveItemsOf(inputOf(model), results, steps)]
  }

  /** Every row at one width, with one block per item carrying its stable key. */
  static readonly of = transcriptOf

  /**
   * The transcript a find query reads while it is open: the same rows with every loaded tool card open, so a payload the
   * frame folds is still a match, plus the call id each item's key belongs to — the card a picked match must open. The
   * frame keeps drawing the folds the reader chose: this projection is counted and walked, never drawn. It covers what is
   * loaded, never more history, and it is built only while a query is typed.
   */
  static readonly searchable = (model: Model, width: number, theme: Theme) => {
    const { calls, expanded } = openCallsOf(model)
    const transcript = transcriptOf({ ...model, timeline: { ...model.timeline, expanded } }, width, theme)
    return { rows: transcript.rows, blocks: transcript.blocks, calls }
  }

  /** Whether the card (a waiting approval or question) falls inside the window. */
  static readonly drawn = cardDrawn

  /**
   * The rows a query searches, in the order the frame draws them: each drawn line's own text, with the key and offset the
   * viewport anchors on, so a match is a place in the transcript and not a cell on one frame.
   */
  static readonly findable = (rows: ReadonlyArray<TimelineRow>, blocks: ReadonlyArray<ViewportBlock>): ReadonlyArray<FindRow> => {
    const drawn = blocks.flatMap(block => block.rows)
    return rows.map((line, index) => ({
      itemKey: drawn[index]?.itemKey ?? 'card',
      sourceOffset: drawn[index]?.sourceOffset ?? index,
      text: line.spans.map(span => span.text).join(''),
    }))
  }
}
