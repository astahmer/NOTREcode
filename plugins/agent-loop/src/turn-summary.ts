import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { modelsInvoke } from '@notrecode/models/contracts'
import { runsList, runsTimeline, type RunSummary, type TimelineEntry, RunStates } from '@notrecode/runs/contracts'
import { type Migration, migrate } from '@notrecode/storage'
import { type Message, messagesList } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Effect, Option, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { partKinds } from './history.ts'
import {
  type ToolTiming,
  type TurnCounts,
  TurnsUnavailable,
  type TurnSummary,
  turnsSummary,
  TurnSummaryOptions,
  turnsTiming,
} from './turn-summary-contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { registered } from './registry.ts'
import { toolTimingMeta, turnFooter } from './ui-metadata.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-turn-summaries',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE turn_summaries (run_id TEXT PRIMARY KEY, model TEXT NOT NULL, line TEXT NOT NULL, created_at INTEGER NOT NULL)`),
    ),
  },
]

const StepStamp = Schema.Struct({ runId: Schema.String, step: Schema.Int })
const decodeStamp = Schema.decodeUnknownOption(StepStamp)
const PathInput = Schema.Struct({ path: Schema.String })
const decodePath = Schema.decodeUnknownOption(PathInput)
const PatchInput = Schema.Struct({ patch: Schema.String })
const decodePatch = Schema.decodeUnknownOption(PatchInput)
/** `step:<n>:tool:<i>:<activity>`: the step and the call's index address it, the activity (when recorded) is not compared. */
const toolActivity = /^step:(\d+):tool:(\d+)(?::[^:]+)?(:approved)?$/

interface Call {
  readonly callId: string
  readonly tool: string
  readonly step: number
  readonly index: number
  readonly input: unknown
  isError: boolean | null
}

/** The tool calls of each turn of a thread, in order, read from the step-stamped messages the agent loop posts. */
const callsByRun = (messages: ReadonlyArray<Message>) => {
  const runs = new Map<string, Array<Call>>()
  const byId = new Map<string, Call>()
  for (const message of messages) {
    const stamp = message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === partKinds.step ? Option.toArray(decodeStamp(part.data)) : []))[0]
    if (stamp === undefined) continue
    const calls = runs.get(stamp.runId) ?? []
    runs.set(stamp.runId, calls)
    for (const part of message.parts) {
      if (part._tag === 'ToolCall') {
        const call: Call = {
          callId: part.callId,
          tool: part.tool,
          step: stamp.step,
          index: calls.filter(each => each.step === stamp.step).length,
          input: part.input,
          isError: null,
        }
        calls.push(call)
        byId.set(part.callId, call)
      }
      if (part._tag === 'ToolResult') {
        const call = byId.get(part.callId)
        if (call !== undefined) call.isError = part.isError
      }
    }
  }
  return runs
}

const patchedFiles = (patch: string) => [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(match => (match[1] ?? '').trim())

/** The deterministic fold, ported from `@dshfiles/turn-summary` `src/turn-activity.ts`: what kind of work each call was. */
const countsOf = (calls: ReadonlyArray<Call>): TurnCounts => {
  const edited = new Set<string>()
  const read = new Set<string>()
  let commands = 0
  let failedCommands = 0
  let searches = 0
  let otherCalls = 0
  for (const call of calls) {
    const tool = call.tool.toLowerCase()
    // A change that failed or was refused left the file as it was.
    const changed = call.isError !== true
    const path = Option.getOrUndefined(Option.map(decodePath(call.input), input => input.path))
    if (tool === 'shell.run') {
      commands++
      if (call.isError === true) failedCommands++
    } else if (tool === 'fs.edit' || tool === 'fs.write') {
      if (changed && path !== undefined) edited.add(path)
    } else if (tool === 'fs.applypatch') {
      for (const file of Option.match(decodePatch(call.input), { onNone: () => [], onSome: input => patchedFiles(input.patch) })) if (changed) edited.add(file)
    } else if (tool === 'fs.read') {
      if (path !== undefined) read.add(path)
    } else if (tool === 'fs.grep' || tool === 'fs.glob' || tool === 'web.search' || tool === 'tools.search') searches++
    else otherCalls++
  }
  return {
    commands,
    failedCommands,
    edited: [...edited],
    read: [...read],
    searches,
    otherCalls,
    failedCalls: calls.filter(call => call.isError === true).length,
  }
}

const lineOf = (counts: TurnCounts, durationMs: number | null) => {
  const parts = [
    counts.commands === 0
      ? ''
      : `ran ${TextKit.plural({ count: counts.commands, one: 'command' })}${counts.failedCommands === 0 ? '' : ` (${counts.failedCommands} failed)`}`,
    counts.edited.length === 0 ? '' : `edited ${TextKit.plural({ count: counts.edited.length, one: 'file' })}`,
    counts.read.length === 0 ? '' : `read ${TextKit.plural({ count: counts.read.length, one: 'file' })}`,
    counts.searches === 0 ? '' : TextKit.plural({ count: counts.searches, one: 'search' }).replace('searchs', 'searches'),
    counts.otherCalls === 0 ? '' : TextKit.plural({ count: counts.otherCalls, one: 'other tool call' }),
    durationMs === null ? '' : TextKit.duration({ millis: durationMs }),
  ].filter(part => part !== '')
  return parts.length === 0 ? 'answered without tools' : parts.join(' · ')
}

/** Output tokens in thousands with one decimal (`18.6k`), below a thousand as they are. */
const tokensOf = (count: number) => (count < 1000 ? String(count) : `${(count / 1000).toFixed(1)}k`)

/**
 * `footerLine: 'time'`: how long the turn ran, after its mark (`✻ 2m 14s`); the mark alone while it runs. Whole seconds,
 * one at least: a turn under a second reads `1s`, never `734ms`. The tokens the model wrote follow when a usage plugin
 * recorded them (`✻ 2m 14s · ↓ 18.6k tokens`).
 */
const timeLineOf = (mark: string | undefined, durationMs: number | null, outputTokens = 0) => {
  const time = [mark ?? '', durationMs === null ? '' : TextKit.duration({ millis: Math.max(1, Math.round(durationMs / 1000)) * 1000 })]
    .filter(part => part !== '')
    .join(' ')
  return durationMs === null || outputTokens <= 0 ? time : `${time} · ↓ ${tokensOf(outputTokens)} tokens`
}

/** Start and end of each call from the journal: the first attempt's start, the approved attempt's end when there was one. */
const timingsOf = (runId: string, calls: ReadonlyArray<Call>, entries: ReadonlyArray<TimelineEntry>): ReadonlyArray<ToolTiming> => {
  const spans = new Map<string, { startedAt: number; endedAt: number | null }>()
  for (const entry of entries) {
    if (entry.kind !== 'activity') continue
    const match = toolActivity.exec(entry.name)
    if (match === null) continue
    const key = `${match[1]}:${match[2]}`
    const known = spans.get(key)
    spans.set(key, { startedAt: known?.startedAt ?? entry.startedAt, endedAt: match[3] === undefined && known !== undefined ? known.endedAt : entry.endedAt })
  }
  return calls.map(call => {
    const span = spans.get(`${call.step}:${call.index}`)
    const endedAt = span?.endedAt ?? null
    return {
      callId: call.callId,
      runId,
      tool: call.tool,
      step: call.step,
      startedAt: span?.startedAt ?? null,
      endedAt,
      durationMs: span === undefined || endedAt === null ? null : Math.max(0, endedAt - span.startedAt),
      isError: call.isError,
    }
  })
}

const exposures = exposeTools({
  name: 'turn-summary',
  entries: [
    {
      _tag: 'Tool',
      operation: turnsSummary.id,
      cli: { positional: ['threadId'] },
      render: { _tag: 'Text', lines: [{ each: 'turns', lines: ['{startedAt|time}\t{state}\t{line}'], empty: 'no agent turns in this thread yet.' }] },
    },
    {
      _tag: 'Tool',
      operation: turnsTiming.id,
      cli: { positional: ['threadId'] },
      render: {
        _tag: 'Text',
        lines: [
          { each: 'calls', lines: ['{startedAt|time}\t{durationMs|default:…}ms\t{tool}[[\t{isError|map:true=failed,false=}]]'], empty: 'no tool calls.' },
        ],
      },
    },
  ],
})

/**
 * `turns.summary` and `turns.timing` over the thread's messages and the run journal. Part of the agent loop
 * (`turnSummary` in its config): it reads the step stamps and journal names the loop writes. Needs the `SqlClient`; it
 * reads threads, runs and, with `model` set, models. Its web views are the `turnFooter` and `toolTimingMeta` islands,
 * each disabled by `footer: false` / `toolTiming: false`.
 */
export const turnSummaryContributions = Effect.fn('turn summary contributions')(function* (options: TurnSummaryOptions = {}) {
  const settings = yield* Schema.decodeUnknownEffect(TurnSummaryOptions)(options)
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'turn-summary', migrations })

  const unavailable = (cause: { readonly _tag: string; readonly message?: string }) =>
    new TurnsUnavailable({
      message: `the turns could not be read: ${cause.message === undefined || cause.message === '' ? cause._tag : cause.message}`,
      hint: 'Check that the threads and runs plugins are loaded (notre plugins list) and the thread id is right.',
    })

  const turnsOf = (input: {
    readonly threadId: string
    readonly runId?: string | undefined
    readonly runIds?: ReadonlyArray<string> | undefined
    readonly limit?: number | undefined
  }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const asked = input.runIds ?? (input.runId === undefined ? undefined : [input.runId])
      if (asked?.length === 0) return []
      const selected = yield* kernel.invoke(runsList, {
        kind: 'agent.turn',
        threadId: input.threadId,
        ...(asked === undefined ? { limit: input.limit ?? 20 } : { runIds: asked, limit: asked.length }),
      })
      if (selected.length === 0) return []
      // Only what these turns posted, however far back they are: the thread's other messages are never read.
      const messages = yield* MessagePages.whole(page => kernel.invoke(messagesList, page), {
        query: { thread: input.threadId, runIds: selected.map(run => run.runId) },
        why: "a turn's line counts everything that turn did",
      })
      const calls = callsByRun(messages)
      return yield* Effect.forEach(selected, run =>
        Effect.map(kernel.invoke(runsTimeline, { runId: run.runId }), timeline => ({
          run,
          calls: calls.get(run.runId) ?? [],
          entries: timeline.entries,
          activeMs: timeline.activeMs,
          waitingMs: timeline.waitingMs,
        })),
      )
    }).pipe(Effect.mapError(unavailable))

  const cached = (runId: string, model: string) =>
    sql<{ readonly line: string }>`SELECT line FROM turn_summaries WHERE run_id = ${runId} AND model = ${model}`.pipe(
      Effect.map(rows => Option.fromUndefinedOr(rows[0]?.line)),
      Effect.orElseSucceed(() => Option.none<string>()),
    )

  /** A configured model's one line for a finished turn, cached per run; any failure falls back to the counts. */
  const modelLine = (model: string, run: RunSummary, counts: TurnCounts, fallback: string) =>
    Effect.gen(function* () {
      const known = yield* cached(run.runId, model)
      if (Option.isSome(known)) return Option.some(known.value)
      const kernel = yield* Kernel
      const text = yield* kernel
        .stream(modelsInvoke, {
          model,
          system: 'Summarize an AI coding agent turn in one line of at most 12 words, past tense, no punctuation at the end.',
          messages: [{ role: 'user', content: JSON.stringify({ outcome: run.state, counts, fallback }) }],
          maxOutputTokens: 60,
          purpose: 'summary',
        })
        .pipe(
          Stream.runFold(
            () => '',
            (text, part) => (part._tag === 'TextDelta' ? text + part.delta : text),
          ),
        )
      const line = text.trim().split('\n')[0]?.slice(0, 160) ?? ''
      if (line === '') return Option.none<string>()
      yield* sql`INSERT OR REPLACE INTO turn_summaries (run_id, model, line, created_at) VALUES (${run.runId}, ${model}, ${line}, ${run.updatedAt})`

      return Option.some(line)
    }).pipe(
      Effect.withSpan('turn summarize', { attributes: { runId: run.runId } }),
      Effect.catchCause(cause =>
        Effect.as(Effect.logDebug(`turn ${run.runId}: the summary model failed; the counts line stands`, cause), Option.none<string>()),
      ),
    )

  /** The tokens each run's model calls wrote, from one usage report for the thread; none when no usage plugin records them. */
  const outputByRun = (threadId: string) =>
    Effect.gen(function* () {
      if (!(yield* registered(usageReport.id))) return new Map<string, number>()
      const kernel = yield* Kernel
      const report = yield* kernel.invoke(usageReport, { groupBy: 'run', thread: threadId })

      return new Map(report.groups.flatMap(group => (group.key === null ? [] : [[group.key, group.outputTokens] as const])))
    }).pipe(Effect.orElseSucceed(() => new Map<string, number>()))

  const summary = (input: typeof turnsSummary.input.Type) =>
    Effect.gen(function* () {
      const turns = yield* turnsOf(input)
      const timeOnly = settings.footerLine === 'time'
      const written = timeOnly && turns.length > 0 ? yield* outputByRun(input.threadId) : new Map<string, number>()

      return {
        turns: yield* Effect.forEach(turns, turn =>
          Effect.gen(function* () {
            const counts = countsOf(turn.calls)
            const done = RunStates.isTerminal(turn.run.state)
            const durationMs = done ? Math.max(0, turn.run.updatedAt - turn.run.createdAt) : null
            // A turn that waited on an approval or a question did not run then: the line says how long it walked.
            const activeMs = done ? turn.activeMs : null
            const waitingMs = done ? turn.waitingMs : null
            const fallback = timeOnly ? timeLineOf(settings.footerMark, activeMs, written.get(turn.run.runId)) : lineOf(counts, activeMs)
            const modelWords = settings.model !== undefined && done && !timeOnly ? yield* modelLine(settings.model, turn.run, counts, fallback) : Option.none<string>()

            return {
              runId: turn.run.runId,
              threadId: input.threadId,
              state: turn.run.state,
              startedAt: turn.run.createdAt,
              durationMs,
              activeMs,
              waitingMs,
              line: Option.match(modelWords, {
                onNone: () => fallback,
                onSome: line => (activeMs === null ? line : `${line} · ${TextKit.duration({ millis: activeMs })}`),
              }),
              source: Option.isSome(modelWords) ? 'model' : 'counts',
              counts,
            } satisfies TurnSummary
          }),
        ),
      }
    })

  const timing = (input: typeof turnsTiming.input.Type) =>
    Effect.map(turnsOf(input), turns => ({ calls: turns.flatMap(turn => timingsOf(turn.run.runId, turn.calls, turn.entries)) }))

  return [
    contribute(turnsSummary).impl({ name: 'messages', strength: 'default', run: summary }),
    contribute(turnsTiming).impl({ name: 'journal', strength: 'default', run: timing }),
    whenLoaded(exposures),
    contributeUi({
      plugin: 'agent-loop',
      part: 'turn-summary',
      entries: [...(settings.footer === false ? [] : [turnFooter]), ...(settings.toolTiming === false ? [] : [toolTimingMeta])],
    }),
  ]
})

export class TurnFold {
  static readonly countsOf = countsOf
  static readonly lineOf = lineOf
  static readonly timeLineOf = timeLineOf
}
