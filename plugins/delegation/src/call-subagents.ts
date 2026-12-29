import type { Message } from '@notrecode/threads/contracts'
import { Option, Schema } from 'effect'
import type { CallSubagent } from './contracts.ts'
import { stepStampOf } from './step-stamp.ts'
import { cliTurnChildren } from './turn-children.ts'

/**
 * A thread's subagent calls as their timeline rows read them (dshfiles' rows, owner 2026-12-14): each launch is its turn's
 * subagent row (`cliTurnChildren`), and each `SendMessage` names the subagent it went to through the agent id that
 * subagent was started as, then says whether the message arrived.
 */

const Started = Schema.Struct({
  parent: Schema.String,
  activity: Schema.Struct({ _tag: Schema.Literal('Started'), agentId: Schema.optionalKey(Schema.String) }),
})
const decodeStarted = Schema.decodeUnknownOption(Started)

const decodeOwnThread = Schema.decodeUnknownOption(Schema.Struct({ parent: Schema.String, threadId: Schema.String }))

/** Claude Code's `SendMessage` input: the agent it writes to. */
const decodeSend = Schema.decodeUnknownOption(Schema.Struct({ to: Schema.String }))

const decodeLaunch = Schema.decodeUnknownOption(Schema.Struct({ description: Schema.String }))

/** The text of a tool's answer as the Claude runtime keeps it: `{ text }` or its content blocks. */
const decodeAnswerText = Schema.decodeUnknownOption(
  Schema.Union([Schema.Struct({ text: Schema.String }), Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })) })]),
)
const answerText = (output: Schema.Json): Option.Option<string> =>
  Option.map(decodeAnswerText(output), value => ('text' in value ? value.text : value.content.map(block => block.text ?? '').join('\n')))

/** Claude Code's `SendMessage` answer, the JSON its one text block holds. */
const decodeSendAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ success: Schema.Boolean, message: Schema.String })))

/** The tool Claude Code writes to a running subagent with. */
const sendTool = 'SendMessage'

/** Claude Code's own agent ids (`a37375830eac894ae`): one a person cannot read, unlike a teammate it names (`reviewer`). */
const agentIdPattern = /^a[0-9a-f]{12,}$/u

const deliveryOf = (
  result: { readonly output: Schema.Json; readonly isError: boolean } | undefined,
): Extract<CallSubagent, { readonly _tag: 'Message' }>['delivery'] => {
  if (result === undefined) return 'sending'
  if (result.isError) return 'failed'
  const answer = Option.flatMap(answerText(result.output), text => decodeSendAnswer(text))
  if (Option.isNone(answer)) return 'delivered'
  if (!answer.value.success) return 'failed'
  return answer.value.message.startsWith('Message queued') ? 'queued' : 'delivered'
}

const of = (input: {
  readonly messages: ReadonlyArray<Message>
  /** Whether the turn `runId` settled: a launch with no answer runs while its turn does. */
  readonly settled: (runId: string) => boolean
  /** Whether the turn `runId` settled without completing: its CLI stopped with it, so its background launches ended. */
  readonly stopped?: (runId: string) => boolean
  readonly now: number
}): ReadonlyArray<CallSubagent> => {
  const calls = new Map<string, { readonly tool: string; readonly input: Schema.Json; readonly runId: string | null; readonly order: number }>()
  const results = new Map<string, { readonly output: Schema.Json; readonly isError: boolean; readonly seq: number }>()
  const startedBy = new Map<string, string | undefined>()
  const ownThreads = new Map<string, string>()
  for (const message of input.messages) {
    const runId = Option.getOrNull(Option.map(stepStampOf(message), stamp => stamp.runId))
    for (const part of message.parts) {
      if (part._tag === 'ToolCall') calls.set(part.callId, { tool: part.tool, input: part.input, runId, order: message.seq })
      // Messages come in any order: a call answered twice (a subagent that reported for now, then again) keeps its newest.
      if (part._tag === 'ToolResult' && message.seq >= (results.get(part.callId)?.seq ?? -1))
        results.set(part.callId, { output: part.output, isError: part.isError, seq: message.seq })
      if (part._tag !== 'Extension') continue
      if (part.kind === 'agent.subagent-thread') Option.map(decodeOwnThread(part.data), own => ownThreads.set(own.parent, own.threadId))
      if (part.kind === 'agent.subagent')
        Option.map(decodeStarted(part.data), start => startedBy.set(start.parent, start.activity.agentId ?? startedBy.get(start.parent)))
    }
  }
  const isLaunch = (callId: string) => startedBy.has(callId) && calls.get(callId)?.tool !== sendTool
  // The agent id each launch was started as (Claude's `task_started`), else the one a foreground launch's answer names.
  const launchOfAgent = new Map<string, string>()
  for (const [callId, agentId] of startedBy) if (agentId !== undefined && isLaunch(callId)) launchOfAgent.set(agentId, callId)
  for (const [callId, result] of results) {
    const agentId = /agentId: ([\w-]+)/u.exec(JSON.stringify(result.output))?.[1]
    if (agentId !== undefined && isLaunch(callId) && !launchOfAgent.has(agentId)) launchOfAgent.set(agentId, callId)
  }
  const runs = new Set([...calls.entries()].flatMap(([callId, call]) => (call.runId !== null && isLaunch(callId) ? [call.runId] : [])))
  const launches = [...runs].flatMap(runId =>
    cliTurnChildren({ messages: input.messages, runId, turnSettled: input.settled(runId), turnStopped: input.stopped?.(runId) === true, now: input.now })
      .filter(child => child.parent === null && child.callId !== null)
      .map((child): Extract<CallSubagent, { readonly _tag: 'Launch' }> => ({
        _tag: 'Launch',
        callId: child.id,
        name: child.name,
        threadId: child.threadId,
        model: child.model,
        state: child.state,
        startedAt: child.startedAt,
        finishedAt: child.finishedAt,
      })),
  )
  const launchById = new Map(launches.map(launch => [launch.callId, launch] as const))
  const sent = [...calls.entries()]
    .filter(([, call]) => call.tool === sendTool)
    .toSorted(([, a], [, b]) => a.order - b.order)
    .flatMap(([callId, call]): ReadonlyArray<CallSubagent> => {
      const to = Option.getOrUndefined(Option.map(decodeSend(call.input), value => value.to))
      if (to === undefined) return []
      const launch = launchOfAgent.get(to)
      const launchName =
        launch === undefined
          ? undefined
          : (launchById.get(launch)?.name ?? Option.getOrUndefined(Option.map(decodeLaunch(calls.get(launch)?.input), value => value.description)))
      const recipient = launchName ?? (agentIdPattern.test(to) ? null : to)
      const threadId = launch === undefined ? null : (launchById.get(launch)?.threadId ?? ownThreads.get(launch) ?? null)
      return [{ _tag: 'Message', callId, recipient, threadId, delivery: deliveryOf(results.get(callId)) }]
    })
  return [...launches, ...sent]
}

/** The turns whose steps started a subagent: the ones `of` asks `settled` about. */
const launchingRuns = (messages: ReadonlyArray<Message>): ReadonlyArray<string> => [
  ...new Set(
    messages.flatMap(message =>
      message.parts.some(part => part._tag === 'Extension' && part.kind === 'agent.subagent')
        ? Option.toArray(Option.map(stepStampOf(message), stamp => stamp.runId))
        : [],
    ),
  ),
]

export class CallSubagents {
  static readonly of = of
  static readonly launchingRuns = launchingRuns
}
