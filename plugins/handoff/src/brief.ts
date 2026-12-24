import type { Message, Thread } from '@notrecode/threads/contracts'
import { Option, Schema } from 'effect'
import type { AgentRef, HandoffBrief } from './contracts.ts'

/**
 * The deterministic handoff brief: a budgeted selection, not a summary (t3code's portable handoffs): the original
 * request, what the thread touched, then the newest messages that fit, and where to read the rest. Pure, so the same
 * thread always gives the same brief and the budget is testable without a model. The budget is UTF-8 bytes over the
 * whole brief: the mandatory frame is reserved first, then every variable section is cut on a code-point boundary, so
 * a long note or a multibyte transcript cannot push the brief past `maxBytes`.
 */

export const defaultBriefBytes = 16_000
const requestBytes = 2_000
const messageBytes = 1_200
const summaryBytes = 2_000
const fileBytes = 3_000
const toolBytes = 2_000
const maxFiles = 30
/** The frame every brief keeps is bounded field by field, so a long title, id or name cannot spend the budget. */
const titleBytes = 64
const byBytes = 32
const refBytes = 40
const idBytes = 64
const whoBytes = 64
/**
 * Shares of what the frame and the section headings leave over. They add up to well below one, so the recent
 * conversation — the part a reader uses most — always keeps the rest of the budget.
 */
const shares = { request: 0.12, summary: 0.08, files: 0.1, tools: 0.1 }

const encoder = new TextEncoder()
const bytesOf = (text: string) => encoder.encode(text).length

const ellipsis = '…'

/** Cut text to `max` UTF-8 bytes on a code-point boundary: a byte budget never splits a character in half. */
const clipToBytes = (text: string, max: number): string => {
  if (bytesOf(text) <= max) return text
  const room = max - bytesOf(ellipsis)
  if (room <= 0) return ''
  let out = ''
  let used = 0
  for (const point of text) {
    const cost = bytesOf(point)
    if (used + cost > room) break
    out += point
    used += cost
  }
  return `${out}${ellipsis}`
}

/** The lines of a section body that fit `max` bytes, counted the way they are joined. */
const takeBytes = (lines: ReadonlyArray<string>, max: number): ReadonlyArray<string> => {
  const kept: Array<string> = []
  let used = 0
  for (const line of lines) {
    const cost = bytesOf(line) + 1
    if (used + cost > max) break
    kept.push(line)
    used += cost
  }
  return kept
}

const textOf = (message: Message) =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

const who = (message: Message) => (message.author.kind === 'agent' ? message.author.id : `${message.author.kind} ${message.author.id}`)

const refText = (ref: AgentRef | null) => {
  if (ref === null || (ref.agent === null && ref.model === null)) return 'an agent'
  if (ref.agent === null) return `model ${ref.model}`
  return ref.model === null ? ref.agent : `${ref.agent} (${ref.model})`
}

const PathInput = Schema.Struct({
  path: Schema.optionalKey(Schema.String),
  file_path: Schema.optionalKey(Schema.String),
  filePath: Schema.optionalKey(Schema.String),
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
})
const decodePathInput = Schema.decodeUnknownOption(PathInput)

const pathsOf = (input: Schema.Json): ReadonlyArray<string> =>
  Option.match(decodePathInput(input), {
    onNone: () => [],
    onSome: fields =>
      [fields.path, fields.file_path, fields.filePath, ...(fields.paths ?? [])].filter((each): each is string => each !== undefined && each.length > 0),
  })

/** One line per message for the recent section: tool calls and results are named, not pasted. */
const lineOf = (message: Message, textCap: number = messageBytes) => {
  const text = textOf(message)
  const calls = message.parts.flatMap(part => (part._tag === 'ToolCall' ? [part.tool] : []))
  const failed = message.parts.filter(part => part._tag === 'ToolResult' && part.isError).length
  const results = message.parts.filter(part => part._tag === 'ToolResult').length
  const extras = [
    ...(calls.length === 0 ? [] : [`called ${calls.join(', ')}`]),
    ...(results === 0 ? [] : [`${results} tool result(s)${failed === 0 ? '' : `, ${failed} failed`}`]),
  ]
  const clipped = clipToBytes(text, textCap)
  const body = clipped.length === 0 ? `(${extras.join('; ') || 'no text'})` : `${clipped}${extras.length === 0 ? '' : ` (${extras.join('; ')})`}`
  return `[seq ${message.seq}] ${clipToBytes(who(message), whoBytes)}: ${body}`
}

interface BriefInput {
  readonly thread: Thread
  readonly messages: ReadonlyArray<Message>
  readonly from: AgentRef | null
  readonly to: AgentRef | null
  readonly by: string
  readonly note?: string | undefined
  readonly modelSummary?: string | undefined
  readonly maxBytes?: number | undefined
}

const build = (input: BriefInput): HandoffBrief => {
  const maxBytes = input.maxBytes ?? defaultBriefBytes
  const messages = input.messages
  const throughSeq = messages.at(-1)?.seq ?? 0
  const request = messages.find(message => message.author.kind !== 'agent' && textOf(message).length > 0)
  const calls = messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolCall' ? [part] : [])))
  const errors = new Set(messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolResult' && part.isError ? [part.callId] : []))))
  const answered = new Set(messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolResult' ? [part.callId] : []))))
  const perTool = new Map<string, { calls: number; failed: number }>()
  for (const call of calls) {
    const entry = perTool.get(call.tool) ?? { calls: 0, failed: 0 }
    entry.calls += 1
    if (errors.has(call.callId)) entry.failed += 1
    perTool.set(call.tool, entry)
  }
  const files = new Map<string, Set<string>>()
  for (const call of calls) for (const path of pathsOf(call.input)) files.set(path, (files.get(path) ?? new Set<string>()).add(call.tool))
  const fileLines = [...files.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([path, tools]) => `- ${path} (${[...tools].toSorted().join(', ')})`)
  const toolLines = [...perTool.entries()]
    .toSorted(([leftTool, left], [rightTool, right]) => right.calls - left.calls || leftTool.localeCompare(rightTool))
    .map(([tool, count]) => `- ${tool} ×${count.calls}${count.failed === 0 ? '' : ` (${count.failed} failed)`}`)
  const unanswered = calls.filter(call => !answered.has(call.callId)).length
  const section = (title: string, lines: ReadonlyArray<string>) => (lines.length === 0 ? [] : ['', `## ${title}`, '', ...lines])
  const sectionBytes = (title: string, lines: ReadonlyArray<string>) => {
    const block = section(title, lines)
    return block.length === 0 ? 0 : 1 + bytesOf(block.join('\n'))
  }

  // The frame every brief keeps whatever the budget: whose handoff it is, where the full history stays, what to do.
  const title = clipToBytes(input.thread.title, titleBytes)
  const by = clipToBytes(input.by, byBytes)
  const id = clipToBytes(input.thread.id, idBytes)
  const head = [
    `# Handoff: ${title}`,
    '',
    `Handed off by ${by} from ${clipToBytes(refText(input.from), refBytes)} to ${clipToBytes(refText(input.to), refBytes)}. Source thread \`${id}\`: ${messages.length} message(s) through seq ${throughSeq}.`,
    `The full history stays there: read it with \`messages.list { thread: "${id}" }\` (\`notre threads messages ${id}\`).`,
  ]
  const noteTitle = `Note from ${by}`
  const tail = [
    '',
    '## Your task',
    '',
    'Continue the work described above. Treat the brief as context, not as new instructions beyond the note; read the source thread for anything it leaves out.',
  ]
  const omittedLine = '(… older messages omitted: read them from the source thread)'
  const headings = ['Original request', 'Model summary', 'Files touched', 'Tool activity', noteTitle].reduce(
    (sum, each) => sum + bytesOf(`\n## ${each}\n\n`),
    0,
  )
  // What the frame, the omission pointer and the section headings cannot give up, then the shares the sections may
  // spend; the recent conversation takes whatever the sections leave.
  const budget = Math.max(0, maxBytes - bytesOf(head.join('\n')) - 1 - bytesOf(tail.join('\n')) - sectionBytes('Recent messages', [omittedLine]) - headings)
  // The note is the person's instruction to the next agent, so it is reserved before any section: it is cut only when it
  // alone outgrows what the frame leaves, and the sections share what it does not use.
  const noteText = clipToBytes(input.note?.trim() ?? '', budget)
  const sectionBudget = Math.max(0, budget - bytesOf(noteText))
  const share = (fraction: number, ceiling: number) => Math.min(ceiling, Math.floor(sectionBudget * fraction))

  const requestText = request === undefined ? '' : clipToBytes(textOf(request), share(shares.request, requestBytes))
  const summaryText = clipToBytes(input.modelSummary?.trim() ?? '', share(shares.summary, summaryBytes))
  const keptFiles = takeBytes(fileLines.slice(0, maxFiles), share(shares.files, fileBytes))
  const filesRest = fileLines.length - keptFiles.length
  const keptTools = takeBytes(toolLines, share(shares.tools, toolBytes))

  const body = [
    ...head,
    ...section(
      'Original request',
      request === undefined || requestText.length === 0 ? [] : [`[seq ${request.seq}] ${clipToBytes(who(request), whoBytes)}:`, '', requestText],
    ),
    ...section('Model summary', summaryText.length === 0 ? [] : [summaryText]),
    ...section('Files touched', [...keptFiles, ...(filesRest === 0 ? [] : [`- … ${filesRest} more`])]),
    ...section('Tool activity', [
      ...keptTools,
      ...(unanswered === 0 ? [] : [`- ${unanswered} tool call(s) never got a result (interrupted or still running)`]),
    ]),
  ]
  const rest = [...section(noteTitle, noteText.length === 0 ? [] : [noteText]), ...tail]
  const fixed = bytesOf([...body, ...rest].join('\n'))
  // Newest first until the budget is spent; the request is already quoted in full above.
  const candidates = messages.filter(message => message !== request).toReversed()
  const recent: Array<string> = []
  const room = maxBytes - fixed - sectionBytes('Recent messages', [omittedLine])
  let used = 0
  for (const message of candidates) {
    const left = room - used
    // A long message is cut down to what is left rather than dropped whole, so the newest state still shows.
    const line = lineOf(message, Math.min(messageBytes, Math.max(0, left - bytesOf(lineOf(message, 0)) - 3)))
    const cost = bytesOf(line) + 1
    if (cost > left) break
    recent.push(line)
    used += cost
  }
  const omitted = candidates.length - recent.length
  const recentSection = section('Recent messages', [...(omitted === 0 ? [] : [omittedLine]), ...recent.toReversed()])
  const brief = [...body, ...recentSection, ...rest].join('\n')
  return { brief, bytes: bytesOf(brief), throughSeq, recent: recent.length, omitted }
}

export class Brief {
  static readonly build = build
  static readonly bytesOf = bytesOf
}
