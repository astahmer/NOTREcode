import type { Message } from '@notrecode/threads/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import type { ToolView } from '@notrecode/runtime-contracts/ui'
import { Option, Schema } from 'effect'
import type { SubagentStep, TurnChild } from './contracts.ts'
import { stepStampOf } from './step-stamp.ts'

/**
 * The external CLI's own subagents in one turn: each call its runtime posted a `Started` for, whatever the tool is called
 * (golden rule 16), paired with its end: an `Ended` when the runtime posts one, else the call's result (or the `task_notification` a background subagent ends with, which the runtime maps to that
 * same call's result). A subagent's own subagents follow it, one level deeper.
 */

const AgentInput = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(Schema.String),
  subagent_type: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
})
const decodeInput = Schema.decodeUnknownOption(AgentInput)

/** A background subagent's notification (`summary`), a plain answer (`text`) or the CLI's content blocks. */
const AgentOutput = Schema.Union([
  Schema.Struct({ summary: Schema.String }),
  Schema.Struct({ text: Schema.String }),
  Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })) }),
])
const decodeOutput = Schema.decodeUnknownOption(AgentOutput)

/** The first non-empty line, whitespace folded, clipped to `max`: a row says one line. */
export const oneLine = (text: string, max = 200): string => {
  const line = text
    .split('\n')
    .map(each => each.replaceAll(/\s+/gu, ' ').trim())
    .find(each => each !== '')
  if (line === undefined) return ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** A call's argument on one line: its lone string field, else the first of the fields a step is usually about. */
const argumentOf = (input: Schema.Json): string => {
  if (typeof input === 'string') return input
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return ''
  const strings = Object.entries(input).flatMap(([key, value]) => (typeof value === 'string' && value.trim() !== '' ? [{ key, value }] : []))
  const named = ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'description'].flatMap(key => strings.filter(each => each.key === key))
  return (named[0] ?? strings[0])?.value ?? ''
}

/**
 * A child's row in words: a failed one says how it ended, not its raw error (the error's tag, the `ModelError` of
 * `ModelError: …`, or the run's own end picks the verdict, and the opened row keeps the whole error); a running one says
 * the call it is on.
 */
export class ChildOutcome {
  static readonly verdict = (input: { readonly cancelled: boolean; readonly error: string | null }): string => {
    const tag = /^(\w+)(?::|$)/u.exec(input.error?.trim() ?? '')?.[1] ?? ''
    if (/time(d)?out/iu.test(tag)) return 'Timed out'
    if (input.cancelled && input.error?.startsWith('time limit of ') === true) return 'Stopped at its time limit'
    if (input.cancelled || /cancel|interrupt/iu.test(tag)) return 'Cancelled'
    if (tag === 'ModelError') return 'Failed · the model rejected the request'
    return 'Failed'
  }

  /**
   * What a running child does now: its newest tool call among `messages` (any order), read as the timeline reads that
   * call's row, through the tool's declared `ToolView` in `views` (`Run sleep 30`); a tool nobody describes gets the
   * generic label and its argument (`Fixture hold`). Null before its first call.
   */
  static readonly currentStep = (input: { readonly messages: ReadonlyArray<Message>; readonly views: ReadonlyMap<string, ToolView> }): string | null => {
    const newest = input.messages
      .toSorted((a, b) => b.seq - a.seq)
      .flatMap(message => message.parts.filter(part => part._tag === 'ToolCall').toReversed())
      .at(0)
    if (newest === undefined || newest._tag !== 'ToolCall') return null
    return ChildOutcome.callLine({ call: newest, views: input.views })
  }

  /** One call in words, as its timeline row reads: the declared label and summary, else the generic label and argument. */
  static readonly callLine = (input: {
    readonly call: { readonly tool: string; readonly input: Schema.Json }
    readonly views: ReadonlyMap<string, ToolView>
  }): string => {
    const view = input.views.get(input.call.tool)
    const summary = view === undefined ? argumentOf(input.call.input) : ToolViews.summary(view, input.call)
    return oneLine(`${ToolViews.label(view, input.call.tool)} ${oneLine(summary, 80)}`, 100)
  }
}

/**
 * What a CLI subagent did, as the runtime posts it (`agent.subagent`, decoded here so delegation holds no contract of the
 * optional agent-runtimes plugin): `parent` is the call that started it.
 */
const SubagentPart = Schema.Struct({
  parent: Schema.String,
  activity: Schema.Union([
    Schema.TaggedStruct('Started', {
      background: Schema.Boolean,
      outlivesTurn: Schema.optionalKey(Schema.Boolean),
      name: Schema.NullOr(Schema.String),
      task: Schema.NullOr(Schema.String),
      model: Schema.NullOr(Schema.String),
    }),
    Schema.TaggedStruct('Ended', { state: Schema.Literals(['finished', 'failed', 'cancelled']), text: Schema.NullOr(Schema.String) }),
    Schema.TaggedStruct('Backgrounded', {}),
    Schema.TaggedStruct('Text', { text: Schema.String }),
    Schema.TaggedStruct('ToolCall', { callId: Schema.String, tool: Schema.String, input: Schema.Json }),
    Schema.TaggedStruct('ToolResult', { callId: Schema.String, output: Schema.Json, isError: Schema.Boolean }),
  ]),
})
const decodeSubagentPart = Schema.decodeUnknownOption(SubagentPart)
/** Claude Code's `SendMessage` input: the agent it resumes. */
const decodeResume = Schema.decodeUnknownOption(Schema.Struct({ to: Schema.String }))
const subagentPartKind = 'agent.subagent'
/** The thread a CLI subagent is mirrored into (`@notrecode/agent-runtime-contracts/ids` `subagentThreadPartKind`). */
const subagentThreadPartKind = 'agent.subagent-thread'
const decodeOwnThread = Schema.decodeUnknownOption(Schema.Struct({ parent: Schema.String, threadId: Schema.String }))

/** How deep a row draws: Claude Code's own default spawn ceiling; a deeper subagent draws at it. */
export const maxTurnChildDepth = 3

/** A subagent's transcript keeps its newest steps: a row opens to what it does, not its whole history. */
const transcriptSteps = 40

/**
 * How long a background subagent the CLI never reported back still counts as running after its last step: the Claude
 * runtime's own ceiling for a turn that waits on its background agents (4 h).
 */
const backgroundCeilingMs = 4 * 60 * 60 * 1000

/** The answer's whole text, as the CLI reported it; null when it reported none. */
const answerText = (output: Schema.Json): string | null => {
  const decoded = decodeOutput(output)
  if (Option.isNone(decoded)) return null
  const value = decoded.value
  const text = ('summary' in value ? value.summary : 'text' in value ? value.text : value.content.map(block => block.text ?? '').join('\n')).trim()
  return text === '' ? null : text
}

/** The call's label (its short description, else the subagent type) and its task (the prompt, else the description). */
const askedOf = (input: Schema.Json) => {
  const decoded = Option.getOrNull(decodeInput(input))
  const name = oneLine(decoded?.description ?? decoded?.subagent_type ?? '', 60) || 'Agent'
  return { name, task: oneLine(decoded?.prompt ?? decoded?.description ?? '') || name, model: decoded?.model ?? null }
}

type Activity = (typeof SubagentPart.Type)['activity'] & { readonly at: number }

/**
 * A CLI subagent's transcript, its newest steps last: what it wrote and each tool it called, with that call's state (its
 * answer came in its own `tool_result`, or in a `task_notification` the runtime posts as the agent's own result).
 */
const stepsOf = (input: {
  readonly activity: ReadonlyArray<Activity>
  readonly results: ReadonlyMap<string, { readonly isError: boolean }>
  readonly views: ReadonlyMap<string, ToolView>
  /** Calls whose background command still runs: their launch answered at once, their end has not come yet. */
  readonly inBackground: ReadonlySet<string>
  /** Calls that started a subagent of its own: each is its row one level in, never a step of this transcript too. */
  readonly startsSubagent: (callId: string) => boolean
}): ReadonlyArray<SubagentStep> => {
  const answered = new Map<string, boolean>()
  for (const each of input.activity) if (each._tag === 'ToolResult') answered.set(each.callId, each.isError)
  return input.activity
    .flatMap((each): ReadonlyArray<SubagentStep> => {
      if (each._tag === 'Text')
        return each.text.trim() === '' ? [] : [{ kind: 'text', text: TextKit.clip({ text: each.text.trim(), max: 1_000 }), state: 'finished', at: each.at }]
      if (each._tag !== 'ToolCall' || input.startsSubagent(each.callId)) return []
      const failed = input.inBackground.has(each.callId) ? undefined : (input.results.get(each.callId)?.isError ?? answered.get(each.callId))
      return [
        {
          kind: 'tool',
          text: ChildOutcome.callLine({ call: each, views: input.views }),
          state: failed === undefined ? 'running' : failed ? 'failed' : 'finished',
          at: each.at,
        },
      ]
    })
    .slice(-transcriptSteps)
}

/**
 * A CLI subagent's state: no answer yet is running while it may still report and failed once it cannot; an answer is
 * its end, unless the subagent is still at work behind it (it reported for now).
 */
const stateOf = (input: {
  readonly answered: { readonly isError: boolean } | undefined
  readonly running: boolean
  readonly stillAtWork: boolean
}): TurnChild['state'] => {
  if (input.answered === undefined) return input.running ? 'running' : 'failed'
  if (input.answered.isError) return 'failed'
  return input.stillAtWork ? 'running' : 'finished'
}

type Recorded = { readonly output: Schema.Json; readonly isError: boolean; readonly at: number; readonly seq: number }

/** A call that started a subagent: the turn's own (`parent` null), or one a subagent made (its row's id). */
type SubagentCall = {
  readonly callId: string
  readonly input: Schema.Json
  readonly at: number
  readonly model: string | null
  readonly parent: string | null
  readonly depth: number
}

/**
 * The CLI subagents of `runId` among `messages` (any order, the turn's and every later run's), parents first, each
 * subagent's own right after it. A call with no answer is running while the turn (or the subagent that made it) runs,
 * and failed once that settled without one: the CLI never reported it back.
 */
export const cliTurnChildren = (input: {
  readonly messages: ReadonlyArray<Message>
  readonly runId: string
  readonly turnSettled: boolean
  /**
   * The turn settled without completing (cancelled or failed): leaving it stopped its CLI, so a background subagent it
   * started never reports and is no longer running.
   */
  readonly turnStopped?: boolean
  /** Tool views by tool id, so a step reads as its timeline row (`Run sleep 30`); empty reads every tool generically. */
  readonly views?: ReadonlyMap<string, ToolView>
  /** Now, in epoch milliseconds: a background subagent silent past the ceiling is no longer running. */
  readonly now?: number
}): ReadonlyArray<TurnChild> => {
  const views = input.views ?? new Map<string, ToolView>()
  const results = new Map<string, Recorded>()
  /** Results a subagent got for its own calls: a nested subagent's answer comes back on its parent's transcript. */
  const answers = new Map<string, Recorded>()
  const turnCalls: Array<{ readonly callId: string; readonly input: Schema.Json; readonly at: number; readonly model: string | null }> = []
  const activity = new Map<string, Array<{ readonly part: typeof SubagentPart.Type; readonly at: number; readonly seq: number }>>()
  /** The thread each CLI subagent is mirrored into (`agent.subagent-thread`), by the call that launched it. */
  const ownThreads = new Map<string, string>()
  const keep = (into: Map<string, Recorded>, callId: string, recorded: Recorded) => {
    // Messages come in any order: a call answered twice (a subagent that reported for now, then again) keeps its newest.
    if (recorded.seq >= (into.get(callId)?.seq ?? -1)) into.set(callId, recorded)
  }
  const resumes: Array<{ readonly callId: string; readonly to: string }> = []
  for (const message of input.messages) {
    const stamp = stepStampOf(message)
    if (Option.isNone(stamp)) continue
    const own = stamp.value.runId === input.runId
    for (const part of message.parts) {
      if (part._tag === 'ToolCall' && part.tool === 'SendMessage')
        Option.map(decodeResume(part.input), resume => resumes.push({ callId: part.callId, to: resume.to }))
      if (own && part._tag === 'ToolCall') {
        const model = stamp.value.model === undefined ? null : `${stamp.value.model.provider}/${stamp.value.model.model}`
        turnCalls.push({ callId: part.callId, input: part.input, at: message.at, model })
      }
      // Any run's: a warm session's background subagent reports in the wake run that its `task_notification` started.
      if (part._tag === 'ToolResult') keep(results, part.callId, { output: part.output, isError: part.isError, at: message.at, seq: message.seq })
      if (part._tag === 'Extension' && part.kind === subagentThreadPartKind)
        Option.map(decodeOwnThread(part.data), own => ownThreads.set(own.parent, own.threadId))
      if (part._tag !== 'Extension' || part.kind !== subagentPartKind) continue
      const decoded = decodeSubagentPart(part.data)
      if (Option.isNone(decoded)) continue
      const step = decoded.value.activity
      if (step._tag === 'ToolResult') keep(answers, step.callId, { output: step.output, isError: step.isError, at: message.at, seq: message.seq })
      activity.set(decoded.value.parent, [...(activity.get(decoded.value.parent) ?? []), { part: decoded.value, at: message.at, seq: message.seq }])
    }
  }
  // Claude Code resumes a background agent with `SendMessage { to: <agentId> }` and reports the resumed work as a subagent
  // of that call: it is the launched agent at work again, never a new one (owner 2026-12-12: a resume read as a
  // subagent named "Agent", its JSON result as its line). The launch's answer names its agent id.
  const launchedAs = new Map<string, string>()
  for (const [callId, recorded] of results) {
    const id = /agentId: ([\w-]+)/u.exec(JSON.stringify(recorded.output))?.[1]
    if (id !== undefined) launchedAs.set(id, callId)
  }
  for (const resume of resumes) {
    const resumed = activity.get(resume.callId)
    if (resumed === undefined) continue
    activity.delete(resume.callId)
    const launch = launchedAs.get(resume.to)
    if (launch !== undefined) activity.set(launch, [...(activity.get(launch) ?? []), ...resumed])
  }
  const startsSubagent = (callId: string) => (activity.get(callId) ?? []).some(each => each.part.activity._tag === 'Started')
  // Commands a subagent left running in the background: each answers its call only with its own `task_notification`.
  const inBackground = new Set(
    [...activity.entries()]
      .filter(([callId, steps]) => !results.has(callId) && steps.some(step => step.part.activity._tag === 'Backgrounded'))
      .map(([callId]) => callId),
  )
  const rowOf = (call: SubagentCall, parentRunning: boolean): TurnChild => {
    const result = results.get(call.callId) ?? answers.get(call.callId)
    const asked = askedOf(call.input)
    const own = (activity.get(call.callId) ?? []).toSorted((a, b) => a.seq - b.seq)
    const start = own.findLast(each => each.part.activity._tag === 'Started')?.part.activity
    const started = start?._tag === 'Started' ? start : undefined
    const endedEntry = own.findLast(each => each.part.activity._tag === 'Ended')
    // A runtime that starts it again after it ended (a Codex agent sent more input) has it at work again.
    const ended =
      endedEntry?.part.activity._tag === 'Ended' && !own.some(each => each.part.activity._tag === 'Started' && each.seq > endedEntry.seq)
        ? { ...endedEntry.part.activity, at: endedEntry.at }
        : undefined
    const answer = ended === undefined ? (result === undefined ? null : answerText(result.output)) : ended.text
    const background = started?.background === true
    const lastAt = own.at(-1)?.at ?? call.at
    // A background subagent outlives its turn: it reports later, in a wake run, unless it went silent past the ceiling
    // or its turn stopped with its CLI.
    const turnBound = background && started.outlivesTurn === false
    const stoppedWithTurn = background && !turnBound && input.turnStopped === true && ended === undefined && result === undefined
    const outlives = background && !turnBound && !stoppedWithTurn && (input.now ?? lastAt) - lastAt < backgroundCeilingMs
    const ranInBackground = turnBound && input.turnSettled && !parentRunning && ended === undefined && result === undefined
    // Claude Code reports a background subagent `completed` each time it stops for now: one still waiting on its own
    // background command, or started again after it reported, is still at work (owner 2026-12-11: four live forks read
    // "succeeded" while they waited on their checks).
    const restarted = result !== undefined && own.some(each => each.part.activity._tag === 'Started' && each.seq > result.seq)
    const waiting = own.some(each => each.part.activity._tag === 'ToolCall' && inBackground.has(each.part.activity.callId))
    const settled = ranInBackground ? 'finished' : ended?.state
    const state =
      settled === undefined
        ? stateOf({ answered: result, running: !input.turnSettled || outlives || parentRunning, stillAtWork: (restarted || waiting) && outlives })
        : settled === 'finished'
          ? 'finished'
          : 'failed'
    const written = stepsOf({ activity: own.map(each => ({ ...each.part.activity, at: each.at })), results, views, inBackground, startsSubagent })
    // Its closing words are its answer, which the opened row reads once, under its steps.
    const closing = written.at(-1)
    const steps = closing?.kind === 'text' && answer !== null && closing.text === answer.trim() ? written.slice(0, -1) : written
    // A CLI's failed subagent reports in words (`lychee is not installed…`), not an error tag: its row says them.
    const verdict = ChildOutcome.verdict({ cancelled: ended?.state === 'cancelled' || stoppedWithTurn, error: answer })
    const failure = verdict === 'Failed' && answer !== null ? `Failed · ${oneLine(answer)}` : verdict
    const summary = ranInBackground ? 'Ran in the background' : answer
    const name = started?.name == null ? asked.name : oneLine(started.name, 60) || asked.name
    return {
      source: 'cli',
      id: call.callId,
      name,
      task: started?.task == null ? asked.task : oneLine(started.task) || asked.task,
      state,
      result: state === 'failed' ? failure : summary === null ? null : oneLine(summary) || null,
      detail: answer === null ? null : TextKit.clip({ text: answer, max: 4_000 }),
      startedAt: call.at,
      finishedAt: ended?.at ?? result?.at ?? null,
      // What it does now: its newest call, or the words it reported with for now when those came after it.
      current:
        state !== 'running'
          ? null
          : result !== undefined && answer !== null && result.at >= (steps.findLast(step => step.kind === 'tool')?.at ?? 0)
            ? oneLine(answer)
            : (steps.findLast(step => step.kind === 'tool')?.text ?? null),
      steps,
      // A call that names no model runs its subagent on the model of whoever made it (owner 2026-12-11: rows showed no model at all).
      model: started?.model ?? asked.model ?? call.model,
      threadId: ownThreads.get(call.callId) ?? null,
      callId: call.callId,
      retryBlockedBy: state === 'failed' ? 'The CLI ran this subagent inside its turn: ask the turn again to retry it.' : null,
      parent: call.parent,
      depth: Math.min(call.depth, maxTurnChildDepth),
    }
  }
  /** Each call already drawn: a malformed part naming its own descendant as parent cannot loop the walk. */
  const drawn = new Set<string>()
  const rowsUnder = (call: SubagentCall, parentRunning: boolean): ReadonlyArray<TurnChild> => {
    if (drawn.has(call.callId)) return []
    drawn.add(call.callId)
    const row = rowOf(call, parentRunning)
    const children = (activity.get(call.callId) ?? [])
      .toSorted((a, b) => a.seq - b.seq)
      .flatMap(({ part, at }): ReadonlyArray<SubagentCall> =>
        part.activity._tag === 'ToolCall' && startsSubagent(part.activity.callId)
          ? [{ callId: part.activity.callId, input: part.activity.input, at, model: row.model, parent: call.callId, depth: call.depth + 1 }]
          : [],
      )
    return [row, ...children.flatMap(child => rowsUnder(child, row.state === 'running'))]
  }
  return turnCalls
    .filter(call => startsSubagent(call.callId))
    .toSorted((a, b) => a.at - b.at)
    .flatMap(call => rowsUnder({ callId: call.callId, input: call.input, at: call.at, model: call.model, parent: null, depth: 0 }, false))
}
