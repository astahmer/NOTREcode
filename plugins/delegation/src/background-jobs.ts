import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { type Message, messagesList } from '@notrecode/threads/contracts'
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

/** A call that may be a background command: `asked` for as one, or a foreground one the CLI may still move. */
interface Launch {
  readonly callId: string
  readonly tool: string
  readonly command: string
  readonly description: string
  readonly asked: boolean
}

interface End {
  readonly callId: string
  readonly status: string
  readonly exit: string
  readonly result: string
}

/** What the card needs of one message, without its bodies. */
interface Facts {
  readonly id: string
  readonly seq: number
  readonly at: number
  readonly launches: ReadonlyArray<Launch>
  readonly moved: ReadonlyArray<string>
  readonly ends: ReadonlyArray<End>
}

const launchOf = (part: Extract<Message['parts'][number], { readonly _tag: 'ToolCall' }>): Launch | undefined => {
  if (part.tool !== 'Monitor' && part.tool !== 'Bash') return undefined
  const input = Option.getOrUndefined(decodeBash(part.input))
  if (input === undefined && part.tool === 'Bash') return undefined
  return {
    callId: part.callId,
    tool: part.tool,
    command: oneLine(input?.command ?? '', 120),
    description: oneLine(input?.description ?? '', 80),
    asked: part.tool === 'Monitor' || input?.run_in_background === true,
  }
}

const factsOf = (message: Message): Facts => {
  const launches: Array<Launch> = []
  const moved: Array<string> = []
  const ends: Array<End> = []
  for (const part of message.parts) {
    if (part._tag === 'ToolCall') {
      const launch = launchOf(part)
      if (launch !== undefined) launches.push(launch)
    }
    if (part._tag !== 'ToolResult') continue
    if (wasMoved(decodePrinted(part.output))) moved.push(part.callId)
    const ended = Option.getOrUndefined(decodeEnded(part.output))
    if (ended === undefined) continue
    const summary = ended.summary ?? ''
    ends.push({ callId: part.callId, status: ended.status, exit: exitOf(summary, ended.status), result: oneLine(summary, 160) || ended.status })
  }
  return { id: message.id, seq: message.seq, at: message.at, launches, moved, ends }
}

const rowsOf = (facts: ReadonlyArray<Facts>, now: number, followed: boolean): ReadonlyArray<BackgroundJob> => {
  // A job whose end can no longer be reported (no run of the thread is active to wake and post it) stops showing a
  // growing timer: it reads `No end reported` and leaves on the same linger as an ended one, counted from the thread's
  // last message.
  const lastAt = facts.at(-1)?.at ?? now
  const moved = new Set(facts.flatMap(message => message.moved))
  const ends = new Map(facts.flatMap(message => message.ends.map(end => [end.callId, { ...end, at: message.at }] as const)))
  const jobs: Array<BackgroundJob> = []
  for (const message of facts)
    for (const launch of message.launches) {
      if (!launch.asked && !moved.has(launch.callId)) continue
      const end = ends.get(launch.callId)
      if (end !== undefined && now - end.at > finishedLingerMs) continue
      const unreported = end === undefined && !followed
      if (unreported && now - lastAt > finishedLingerMs) continue
      jobs.push({
        callId: launch.callId,
        name: launch.description || launch.command || launch.tool,
        command: launch.description === '' ? '' : launch.command,
        mark: end === undefined ? (unreported ? 'unknown' : 'running') : end.status === 'completed' ? 'passed' : 'failed',
        startedAt: message.at,
        since: end === undefined && !unreported ? message.at : null,
        result: end?.result ?? '',
        outcome:
          end === undefined
            ? unreported
              ? 'No end reported'
              : ''
            : [end.exit, TextKit.elapsed({ since: message.at, now: end.at })].filter(piece => piece !== '').join(' · '),
      })
    }
  return jobs.toSorted((a, b) => Number(b.mark === 'running') - Number(a.mark === 'running') || b.startedAt - a.startedAt)
}

/** The thread's background commands, running first then newest first; ended ones only within `finishedLingerMs` of `now`. */
const of = (messages: ReadonlyArray<Message>, now: number, followed: boolean): ReadonlyArray<BackgroundJob> => rowsOf(messages.map(factsOf), now, followed)

/** The newest messages looked at: a command older than them either ended long ago or its thread moved on. */
const reach = 300
/** The most new messages taken as an addition; a reader further behind reads the newest `reach` again. */
const step = 100
/** Threads remembered at once, per reader: a few hundred short lines each. */
const remembered = 128

/**
 * Reads a thread's background commands for the cost of the messages that came since the last look. An open page asks
 * after every tool call, and each time the newest 300 messages were read whole, about 0.5 MB on a working thread
 * (2026-12-23). A thread only grows at its end, so what a message said is kept as its few facts. Every look still goes
 * through `messages.list`, which refuses a caller who may not read the thread, and starts at the last message known:
 * when that one is no longer there, the thread is read anew. Kept per caller, because an agent may see a redacted text.
 */
const make = () => {
  const known = new Map<string, ReadonlyArray<Facts>>()
  const remember = (key: string, facts: ReadonlyArray<Facts>) => {
    known.delete(key)
    known.set(key, facts)
    if (known.size <= remembered) return
    const oldest = known.keys().next()
    if (!oldest.done) known.delete(oldest.value)
  }

  const factsSince = (threadId: string, before: ReadonlyArray<Facts>) =>
    Effect.gen(function* () {
      const last = before.at(-1)
      if (last === undefined) return undefined
      const kernel = yield* Kernel
      const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'asc', cursor: Math.max(0, last.seq - 1), limit: step })
      if (page.next !== null || page.messages[0]?.id !== last.id) return undefined

      return page.messages.length === 1 ? before : [...before, ...page.messages.slice(1).map(factsOf)].slice(-reach)
    })

  const read = Effect.fn('background jobs read')(function* (threadId: string) {
    const kernel = yield* Kernel
    const { participant } = yield* CurrentInvocation
    const key = `${threadId}\u0000${JSON.stringify(participant)}`
    const added = yield* factsSince(threadId, known.get(key) ?? [])
    const facts = added ?? (yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: reach })).messages.toReversed().map(factsOf)
    remember(key, facts)

    return (now: number, followed: boolean) => rowsOf(facts, now, followed)
  })

  return { read }
}

export class BackgroundJobs {
  static readonly of = of
  static readonly make = make
}
