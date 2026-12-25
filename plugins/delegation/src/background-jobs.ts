import { TextKit } from '@notrecode/runtime-contracts/text'
import type { Message } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import { oneLine } from './turn-children.ts'

/**
 * A thread's background commands for its context column (owner 2026-12-14: "you said a background job started but I see
 * it nowhere"). A CLI starts one with a `Bash` call that asks for `run_in_background`, or a `Monitor` call; its first
 * result only says it started, and the `task_notification` that ends it is mapped to a second result of that same call
 * carrying a `status`. A command that held its turn too long is moved to the background by the CLI itself: its call asked for
 * nothing, and its first result says it was moved. So a call with no such result still runs, read from the thread alone: no process is asked.
 */

const BashInput = Schema.Struct({
  command: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  run_in_background: Schema.optionalKey(Schema.Boolean),
})
const decodeBash = Schema.decodeUnknownOption(BashInput)

/** The end of a background command: the `task_notification` the runtime maps to its call's result. */
const Ended = Schema.Struct({ status: Schema.String, summary: Schema.optionalKey(Schema.NullOr(Schema.String)) })
const decodeEnded = Schema.decodeUnknownOption(Ended)

/** A command's printed result as Claude Code's calls carry it: one text, or text blocks. */
const Printed = Schema.Union([
  Schema.Struct({ text: Schema.String }),
  Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })) }),
])
const decodePrinted = Schema.decodeUnknownOption(Printed)

/** How long a finished command stays in the card after it ended, so its outcome is seen before it goes. */
export const finishedLingerMs = 10 * 60_000

interface BackgroundJob {
  readonly callId: string
  /** The command on one line, or its description when the call names one. */
  readonly name: string
  /** The command itself on one line, when the name is its description. */
  readonly command: string
  readonly mark: 'running' | 'passed' | 'failed' | 'unknown'
  readonly startedAt: number
  /** While it runs, its live timer; null once ended or unknown. */
  readonly since: number | null
  /** What it ended with (the notification's summary), else its status; `''` while it runs. */
  readonly result: string
  /** Its right-hand line: `exit 0 · 4m 10s`, `stopped · 12s`, `No end reported` when nobody reports one, `''` while it runs. */
  readonly outcome: string
}

/** The words an ended command's outcome opens with: its exit code, else a status other than `completed`, else nothing. */
const exitOf = (summary: string, status: string): string => {
  const exit = /exit code (\d+)/u.exec(summary)
  if (exit !== null) return `exit ${exit[1] ?? ''}`
  return status === 'completed' ? '' : status
}

/**
 * The line Claude Code ends a foreground command's result with when it moved it (2.1.354), after the output so far: its
 * own move after a while names the wait, and one it was asked for (a person's message, Ctrl+B) says who asked.
 */
const movedLine = /(?:^|\n)Command (?:[^\n]{0,80}moved to the background \(ID: |was manually backgrounded by user with ID: )/u

const wasMoved = (output: Option.Option<typeof Printed.Type>): boolean =>
  Option.match(output, {
    onNone: () => false,
    onSome: printed => ('text' in printed ? movedLine.test(printed.text) : printed.content.some(block => movedLine.test(block.text ?? ''))),
  })

const launchOf = (part: Extract<Message['parts'][number], { readonly _tag: 'ToolCall' }>, moved: boolean) => {
  if (part.tool === 'Monitor') {
    const input = decodeBash(part.input)
    const command = Option.match(input, { onNone: () => '', onSome: value => value.command ?? '' })
    const description = Option.match(input, { onNone: () => '', onSome: value => value.description ?? '' })
    return { command, description }
  }
  if (part.tool !== 'Bash') return undefined
  const input = decodeBash(part.input)
  if (Option.isNone(input) || (input.value.run_in_background !== true && !moved)) return undefined
  return { command: input.value.command ?? '', description: input.value.description ?? '' }
}

/** The thread's background commands, running first then newest first; ended ones only within `finishedLingerMs` of `now`. */
const of = (messages: ReadonlyArray<Message>, now: number, followed: boolean): ReadonlyArray<BackgroundJob> => {
  // A job whose end can no longer be reported (no run of the thread is active to wake and post it) stops showing a
  // growing timer: it reads `No end reported` and leaves on the same linger as an ended one, counted from the thread's
  // last message.
  const lastAt = messages.at(-1)?.at ?? now
  const moved = new Set<string>()
  const ends = new Map<string, { readonly status: string; readonly summary: string; readonly at: number }>()
  for (const message of messages)
    for (const part of message.parts) {
      if (part._tag !== 'ToolResult') continue
      if (wasMoved(decodePrinted(part.output))) moved.add(part.callId)
      const ended = decodeEnded(part.output)
      if (Option.isSome(ended)) ends.set(part.callId, { status: ended.value.status, summary: ended.value.summary ?? '', at: message.at })
    }
  const jobs: Array<BackgroundJob> = []
  for (const message of messages)
    for (const part of message.parts) {
      if (part._tag !== 'ToolCall') continue
      const launch = launchOf(part, moved.has(part.callId))
      if (launch === undefined) continue
      const end = ends.get(part.callId)
      if (end !== undefined && now - end.at > finishedLingerMs) continue
      const unreported = end === undefined && !followed
      if (unreported && now - lastAt > finishedLingerMs) continue
      const command = oneLine(launch.command, 120)
      jobs.push({
        callId: part.callId,
        name: oneLine(launch.description, 80) || command || part.tool,
        command: launch.description === '' ? '' : command,
        mark: end === undefined ? (unreported ? 'unknown' : 'running') : end.status === 'completed' ? 'passed' : 'failed',
        startedAt: message.at,
        since: end === undefined && !unreported ? message.at : null,
        result: end === undefined ? '' : oneLine(end.summary, 160) || end.status,
        outcome:
          end === undefined
            ? unreported
              ? 'No end reported'
              : ''
            : [exitOf(end.summary, end.status), TextKit.elapsed({ since: message.at, now: end.at })].filter(piece => piece !== '').join(' · '),
      })
    }
  return jobs.toSorted((a, b) => Number(b.mark === 'running') - Number(a.mark === 'running') || b.startedAt - a.startedAt)
}

/** How many of a thread's newest messages are looked through: a command older than them ended long ago or its thread moved on. */
const window = 300

/** Threads remembered at once, so a server that runs for weeks keeps a bounded list. */
const remembered = 256

/** The longest start of a command or summary kept: the card shows far less. */
const keptText = 2_000

/**
 * The same messages with only what `of` reads: the commands that run or ran in the background, those with no result yet
 * (the CLI may still move them), and the results that moved or ended one. The newest message stays, for its time.
 */
const reduced = (messages: ReadonlyArray<Message>): ReadonlyArray<Message> => {
  const answered = new Set<string>()
  const moved = new Set<string>()
  for (const message of messages)
    for (const part of message.parts) {
      if (part._tag !== 'ToolResult') continue
      answered.add(part.callId)
      if (wasMoved(decodePrinted(part.output))) moved.add(part.callId)
    }
  const kept = new Set<string>()
  const calls = messages.map(message =>
    message.parts.flatMap((part): ReadonlyArray<Message['parts'][number]> => {
      if (part._tag !== 'ToolCall') return []
      const launch = launchOf(part, moved.has(part.callId) || !answered.has(part.callId))
      if (launch === undefined) return []
      kept.add(part.callId)
      const asked = launchOf(part, false) !== undefined
      const input = {
        command: launch.command.slice(0, keptText),
        description: launch.description.slice(0, keptText),
        ...(asked ? { run_in_background: true } : {}),
      }

      return [{ _tag: 'ToolCall', callId: part.callId, tool: part.tool, input }]
    }),
  )
  const results = (message: Message) =>
    message.parts.flatMap((part): ReadonlyArray<Message['parts'][number]> => {
      if (part._tag !== 'ToolResult' || !kept.has(part.callId)) return []
      const { callId, isError } = part
      const ended = decodeEnded(part.output)
      if (Option.isSome(ended))
        return [{ _tag: 'ToolResult', callId, output: { status: ended.value.status, summary: (ended.value.summary ?? '').slice(0, keptText) }, isError }]

      // The one line `wasMoved` looks for, without the output before it.
      return moved.has(callId) ? [{ _tag: 'ToolResult', callId, output: { text: 'Command was moved to the background (ID: ' }, isError }] : []
    })

  return messages.flatMap((message, index) => {
    const parts = [...(calls[index] ?? []), ...results(message)]
    return parts.length === 0 && index < messages.length - 1 ? [] : [{ ...message, parts }]
  })
}

interface Page {
  readonly messages: ReadonlyArray<Message>
  readonly next: number | null
}
type ReadPage<E, R> = (page: {
  readonly thread: string
  readonly order: 'asc' | 'desc'
  readonly limit: number
  readonly cursor?: number
}) => Effect.Effect<Page, E, R>

/**
 * What the newest messages of a thread say about its background commands, oldest first, for `of`. The card asks at every
 * tool call that starts or ends, and stored messages never change: a thread already looked through is read from there on.
 */
const reader = () => {
  const known = new Map<string, ReadonlyArray<Message>>()
  const keep = (threadId: string, messages: ReadonlyArray<Message>) => {
    const newest = messages.at(-1)?.seq ?? 0
    const facts = reduced(messages.filter(message => message.seq > newest - window))
    // Two reads at once: the one that saw less does not replace the other's.
    if (newest < (known.get(threadId)?.at(-1)?.seq ?? 0)) return facts
    known.delete(threadId)
    known.set(threadId, facts)
    const oldest = known.size > remembered ? known.keys().next() : undefined
    if (oldest?.done === false) known.delete(oldest.value)

    return facts
  }

  return <E, R>(threadId: string, read: ReadPage<E, R>) =>
    Effect.gen(function* () {
      const before = known.get(threadId)
      const seen = before?.at(-1)?.seq
      if (before !== undefined && seen !== undefined) {
        const since = yield* read({ thread: threadId, order: 'asc', cursor: seen, limit: window })
        if (since.next === null) return since.messages.length === 0 ? before : keep(threadId, [...before, ...since.messages])
      }
      const page = yield* read({ thread: threadId, order: 'desc', limit: window })

      return page.messages.length === 0 ? [] : keep(threadId, page.messages.toReversed())
    })
}

export class BackgroundJobs {
  static readonly of = of
  static readonly reader = reader
}
