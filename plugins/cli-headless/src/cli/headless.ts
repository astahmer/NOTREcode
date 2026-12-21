import { agentsList } from '@notrecode/agent-loop/contracts'
import { type Placement, placement } from '@notrecode/agent-loop/cli/placement'
import { type Emitted, turns, type TurnOutcome } from '@notrecode/agent-loop/cli/turn'
import { turnRender } from '@notrecode/agent-loop/cli/turn-render'
import { Caller, type CallerShape, type CliFailure, CliKernel, CliSettings, defineCliCommand, failure, Output, projectPath } from '@notrecode/cli-plugin'
import { expandMentions } from '@notrecode/cli-repl/mentions'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { type RunSummary, runsGet } from '@notrecode/runs/contracts'
import { messagesList, threadsCreate, threadsGet, threadsList, ThreadTitles } from '@notrecode/threads/contracts'
import { Clock, Effect, FileSystem, Option, Schema, SchemaRepresentation, Scope, Stdio, Stream } from 'effect'

const outputFormats = ['text', 'json', 'stream-json'] as const
type OutputFormat = (typeof outputFormats)[number]

const permissionModes = ['ask', 'auto-edit', 'full-access', 'full-auto'] as const

interface HeadlessOptions {
  /** The positional prompt; `undefined` or `-` reads stdin. */
  readonly prompt: string | undefined
  readonly outputFormat: OutputFormat
  /** `-c`: the most recently updated thread of this project. */
  readonly continueLast: boolean
  /** `--resume <threadId>`; `''` continues the most recent one. */
  readonly resume: string | undefined
  readonly agent: string | undefined
  readonly model: string | undefined
  readonly yes: boolean
  /** Sets the thread's approval mode (`approvals.setMode`) before the turn. */
  readonly permissionMode: (typeof permissionModes)[number] | undefined
  readonly workspace: boolean
  /** A JSON Schema the final answer must match; the decoded value is `structured_output`. */
  readonly jsonSchema: string | undefined
  /** stream-json: also emit reasoning deltas and the run journal's activity events. */
  readonly includePartialMessages: boolean
  /** Where the turn runs: this home's `notre serve` when it takes it (so it outlives the command), or this process. */
  readonly placement: Placement
}

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

const readPrompt = Effect.fn('headless prompt read')(function* (prompt: string | undefined) {
  if (prompt !== undefined && prompt !== '-') return prompt
  const stdio = yield* Stdio.Stdio
  if (prompt === undefined && (yield* stdio.stdinIsTerminal))
    return yield* failure(
      'no prompt: -p needs the prompt as an argument or on stdin',
      'Run `notre -p "<prompt>"`, or pipe it: `printf "<prompt>" | notre -p`.',
      'missing_required',
    )
  const text = yield* Stream.mkString(Stream.decodeText(stdio.stdin)).pipe(
    Effect.mapError(error => failure(`stdin could not be read: ${error.message}`, 'Pass the prompt as an argument instead.')),
  )
  if (text.trim().length === 0) return yield* failure('the prompt on stdin is empty', 'Pipe a non-empty prompt, or pass it as an argument.', 'missing_required')

  return text
})

const readFile = Effect.fn('file read')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs
    .readFileString(file)
    .pipe(Effect.mapError(() => failure(`--json-schema file ${file} cannot be read`, 'Pass the schema inline or a readable path.', 'invalid_value')))
})

/** `--json-schema` takes the schema inline; a value that is not JSON is read as a file path (`--json-schema schema.json`). */
const loadSchema = Effect.fn('schema load')(function* (value: string) {
  const text = value.trimStart().startsWith('{') ? value : yield* readFile(value)
  const parsed = yield* parseJson(text).pipe(
    Effect.mapError(error => failure(`--json-schema is not JSON: ${error.message}`, 'Pass a JSON Schema object or a path to one.', 'invalid_value')),
  )
  const JsonObject = Schema.Record(Schema.String, Schema.Unknown)
  const document = yield* Schema.decodeUnknownEffect(JsonObject)(parsed).pipe(
    Effect.mapError(() => failure('--json-schema must be a JSON Schema object', 'Pass e.g. \'{"type":"object","properties":{…}}\'.', 'invalid_value')),
  )
  const definitions = yield* Schema.decodeUnknownEffect(Schema.UndefinedOr(Schema.Record(Schema.String, JsonObject)))(document['$defs']).pipe(
    Effect.orElseSucceed(() => undefined),
  )

  const schema = SchemaRepresentation.fromJsonSchemaDocument({ dialect: 'draft-2020-12', schema: document, definitions: definitions ?? {} })
  return { text: JSON.stringify(document), schema }
})

/** The final answer as JSON: the whole text, or the first fenced block when the model wrapped it. */
const extractJson = (text: string): string => {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/u.exec(text)
  return (fenced?.[1] ?? text).trim()
}

const structuredOutput = Effect.fn('structured output')(function* (schema: Schema.Top, answer: string) {
  const parsed = yield* parseJson(extractJson(answer)).pipe(
    Effect.mapError(() =>
      failure('the final answer is not JSON, so it cannot match --json-schema', 'Retry, or make the prompt ask for JSON only; the text is in `result`.'),
    ),
  )
  if (!Schema.is(schema)(parsed))
    return yield* failure(
      'the final answer does not match --json-schema',
      'Retry, or loosen the schema; the raw answer is in `result` (`--output-format json`).',
    )

  return parsed
})

/** What `-p` reads of `usage.report`, called by id so a turn still answers with the observability plugin off (zero usage). */
const decodeUsage = Schema.decodeUnknownEffect(
  Schema.Struct({
    groups: Schema.Array(Schema.Struct({ inputTokens: Schema.Number, outputTokens: Schema.Number, cachedTokens: Schema.Number, costMicros: Schema.Number })),
  }),
)

const noUsage = { input_tokens: 0, output_tokens: 0, cached_tokens: 0, cost_micros: 0 }

/** Tokens and cost of this turn, from the usage ledger (every model call records one entry). */
const usageOf = (caller: CallerShape, threadId: string, since: number) =>
  caller.invokeEncoded('usage.report', { groupBy: 'thread', thread: threadId, from: since }).pipe(
    Effect.flatMap(decodeUsage),
    Effect.map(report =>
      report.groups.reduce(
        (total, group) => ({
          input_tokens: total.input_tokens + group.inputTokens,
          output_tokens: total.output_tokens + group.outputTokens,
          cached_tokens: total.cached_tokens + group.cachedTokens,
          cost_micros: total.cost_micros + group.costMicros,
        }),
        noUsage,
      ),
    ),
    Effect.orElseSucceed(() => noUsage),
  )

const subtypeOf = (state: string) => {
  switch (state) {
    case 'completed':
      return 'success'
    case 'cancelled':
      return 'error_cancelled'
    case 'waitingApproval':
      return 'error_waiting_approval'
    // An agent turn parks in `waiting` only when a review gate holds it: `notre review list` shows the decision to make.
    case 'waiting':
      return 'error_waiting_review'
    default:
      return 'error_during_execution'
  }
}

/** Runs whose kind says an external CLI agent: their answer lands in the thread, never in the agent event stream. */
const externalRunPrefix = 'agent.external.'

/**
 * What an external agent answered in this turn: the text parts of the messages it posted to the thread since the turn
 * started (`author.kind` agent, so the prompt and the run's journal stay out). `runs.watch` carries its lifecycle, and
 * agent-runtimes posts each CLI answer as a message, so the stream alone is empty for these runs.
 */
const answerFromThread = (caller: CallerShape, threadId: string, since: number) =>
  caller.invoke(messagesList, { thread: threadId, limit: 500 }).pipe(
    Effect.map(page =>
      page.messages
        .filter(message => message.author.kind === 'agent' && message.at >= since)
        .flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
        .join('\n')
        .trim(),
    ),
    Effect.orElseSucceed(() => ''),
  )

/** What `--workspace` reads of `workspaces.get`/`workspaces.create`, called by id so `-p` runs with the workspace plugin off. */
const decodeWorkspace = Schema.decodeUnknownEffect(Schema.Struct({ path: Schema.String }))

/** The thread this turn posts to: `--resume`, `-c` (latest in the project), or a new one titled from the prompt. */
const threadFor = Effect.fn('thread for')(function* (caller: CallerShape, options: HeadlessOptions, project: string, prompt: string) {
  if (options.resume !== undefined && options.resume.length > 0) return yield* caller.invoke(threadsGet, { thread: options.resume })
  if (options.continueLast || options.resume === '') {
    const page = yield* caller.invoke(threadsList, { project, limit: 1 })
    const [latest] = page.threads
    if (latest === undefined)
      return yield* failure(
        `no thread in ${project} to continue`,
        'Drop -c to start a new thread, or pass --resume <threadId> (`notre threads list`).',
        'not_found',
      )
    return latest
  }
  const created = yield* caller.invoke(threadsCreate, { title: ThreadTitles.fromMessage(prompt), project })
  if (!options.workspace) return created
  // A thread the boot gave a workspace already has one; otherwise it is created here, in this project.
  yield* caller.invokeEncoded('workspaces.get', { thread: created.id }).pipe(
    Effect.catch(() => caller.invokeEncoded('workspaces.create', { thread: created.id, project })),
    Effect.flatMap(decodeWorkspace),
    Effect.catch(() =>
      failure(
        `thread ${created.id} was created without a JJ workspace`,
        `Enable the workspace plugin (\`notre plugins enable workspace\`) or create one with \`notre workspaces create ${created.id}\`.`,
      ),
    ),
  )

  return created
})

/**
 * The trigger supervisor, unless `triggers.supervise` turned it off: a delegated turn's subagents report through trigger
 * fires, so this process runs them while it waits, with the REPL's own supervisor (loaded only when a turn delegated).
 */
const superviseTriggers = Effect.fn('supervise triggers')(function* (kernel: KernelShape) {
  const setting = yield* kernel.invoke(configResolve, { key: 'triggers.supervise' }).pipe(Effect.option)
  if (Option.exists(setting, resolved => resolved.value === false)) return
  const loop = yield* Effect.promise(() => import('@notrecode/cli-repl/loop'))
  yield* loop.superviseTriggers(kernel)
})

/** What `-p` reads of `delegation.settled`, called by id so a turn ends at once with the delegation plugin off. */
const decodeSettled = Schema.decodeUnknownEffect(
  Schema.Union([Schema.TaggedStruct('Delegated', { children: Schema.Number }), Schema.TaggedStruct('Woken', { runId: Schema.String })]),
)

/**
 * A turn that delegated rests before its subagents finish; exiting then would strand them half-run in this process. This
 * follows every coordinator turn their reports wake (`delegation.settled`), supervising the triggers that fire those
 * reports meanwhile, and answers the last woken turn's run, or none when nothing woke the coordinator. A turn handed to
 * this home's `notre serve` has no kernel here (`kernel` absent): the serve supervises its own triggers, and this process
 * only follows the turns they wake.
 */
const awaitDelegated = <R>(options: {
  readonly caller: CallerShape
  readonly kernel: KernelShape | undefined
  readonly threadId: string
  readonly firstRunId: string
  readonly follow: (runId: string) => Effect.Effect<void, never, R>
}) =>
  Effect.gen(function* () {
    let last = Option.none<string>()
    // Scoped to the wait: the trigger supervisors it forks stop once the delegation tree is quiet.
    yield* options.caller.streamEncoded('delegation.settled', { threadId: options.threadId, after: options.firstRunId }).pipe(
      Stream.mapEffect(answer => decodeSettled(answer)),
      Stream.runForEach((step): Effect.Effect<void, never, R | Scope.Scope> =>
        step._tag === 'Delegated'
          ? options.kernel === undefined
            ? Effect.void
            : Effect.asVoid(Effect.forkScoped(superviseTriggers(options.kernel)))
          : Effect.andThen(
              options.follow(step.runId),
              Effect.sync(() => {
                last = Option.some(step.runId)
              }),
            ),
      ),
      Effect.ignore,
      Effect.scoped,
    )
    if (Option.isNone(last)) return Option.none<RunSummary>()
    return yield* options.caller.invoke(runsGet, { runId: last.value }).pipe(Effect.option)
  }).pipe(Effect.scoped, Effect.withSpan('headless delegated wait', { attributes: { thread: options.threadId } }))

/** A run that did not complete is a failed command: `failed` exits 1, `cancelled` 130, each with how to look or retry. */
const stateFailure = (outcome: TurnOutcome) => {
  const run = outcome.run
  if (run.state === 'completed') return Effect.void
  if (run.state === 'cancelled')
    return Effect.fail(
      failure(`the turn was cancelled${run.reason === null ? '' : `: ${run.reason}`}`, `Continue the thread with \`notre -c -p "<prompt>"\`.`, 'cancelled'),
    )
  if (run.state === 'waiting')
    return Effect.fail(
      failure(
        'the turn is held for review',
        `Decide it with \`notre review list\`, then \`notre review accept|changes|reject <review>\`; the run continues or ends from there.`,
        'not_applied',
      ),
    )
  // One sentence, one next step: the run line above names the run. A reason can carry the recovery its provider
  // classified (`ModelError: sentence — hint`); the tag stays out of the sentence and that hint wins over the generic retry.
  const parts = (run.reason ?? '').split(' — ')
  const said = (parts[0] ?? '').replace(/^(?:[A-Z][a-z0-9]+){2,}:\s*/u, '').trim()
  const classified = parts.slice(1).join(' — ').trim()
  return Effect.fail(
    failure(
      said.length > 0 ? said : `the turn ended ${run.state}`,
      classified.length > 0 ? classified : `Run \`notre runs show ${run.runId}\` to see why, or \`notre runs retry ${run.runId}\` to try it again.`,
    ),
  )
}

/** The event's own fields for a stream-json line (its `type` is already on the line); every event names its own. */
const payloadOf = (emitted: Emitted) => {
  const event = emitted.event
  switch (event.type) {
    case 'step_start':
      return { step: event.step }
    case 'delta':
    case 'reasoning_delta':
      return { text: event.text }
    case 'tool_call':
      return { callId: event.callId, operationId: event.operationId, input: event.input }
    case 'tool_result':
      return { callId: event.callId, is_error: event.isError }
    case 'approval':
      return { callId: event.callId, reason: event.reason }
    case 'compacted':
      return { pruned: event.pruned, summarizedThrough: event.summarizedThrough }
    case 'step_finish':
      return { step: event.step, finishReason: event.finishReason }
    case 'turn_finish':
      return { stopReason: event.stopReason }
    case 'run':
      return { state: event.state, reason: event.reason }
    case 'run_activity':
      return { name: event.name, status: event.status, error: event.error }
    case 'run_compensation':
      return { state: event.state, steps: event.steps, error: event.error }
    case 'steer':
      return { messageId: event.messageId, mode: event.mode, state: event.state }
  }
}

/**
 * `notre -p`: one headless turn (Claude Code's `-p` contract). `text` streams the answer to stdout; `json` prints one
 * result object; `stream-json` prints one JSON line per event, then the result. The thread and run are durable:
 * `notre -c -p …` continues the same thread, `notre runs show <runId>` inspects the run.
 */
const runHeadless = Effect.fn('headless run')(function* (options: HeadlessOptions) {
  if (options.continueLast && options.resume !== undefined)
    return yield* failure('-c and --resume both pick a thread', 'Use one: -c for the latest thread here, --resume [<id>] for a given thread.', 'invalid_value')
  if (options.workspace && (options.continueLast || options.resume !== undefined))
    return yield* failure('--workspace creates a workspace with a new thread', 'Drop -c/--resume, or drop --workspace.', 'invalid_value')
  const prompt = yield* readPrompt(options.prompt)
  const schema = options.jsonSchema === undefined ? undefined : yield* loadSchema(options.jsonSchema)
  const caller = yield* Caller
  // A turn handed to this home's serve boots no kernel here; the thread still records this folder, as a local turn's does.
  const here = yield* CliKernel
  const project = here?.project ?? (yield* projectPath)
  const served = placement.servedOf(options.placement, caller.remote)
  const out = yield* Output
  const settings = yield* CliSettings
  const startedAt = yield* Clock.currentTimeMillis
  const thread = yield* threadFor(caller, options, project, prompt)
  // `--json` is the global "print the document" flag; a `-p` run honors it by answering with the result object,
  // instead of a mode that suppresses the transcript with no document to replace it and printed nothing at all.
  const format = options.outputFormat === 'text' && settings.json ? 'json' : options.outputFormat
  if (format !== options.outputFormat)
    yield* out.status('[--json: printing the result document · `--output-format json|stream-json` picks the mode explicitly]')
  if (options.resume === '') yield* out.status(`[--resume with no thread: continuing the most recent thread ${thread.id}]`)
  // A scripted `-p` reads its own output: a turn placed where it always ran (no serve) says nothing, while a serve that
  // took it, or one it was kept from, is news the reader needs before closing the terminal.
  const placed =
    options.placement._tag === 'Here' && options.placement.why === 'alone' ? undefined : placement.line(options.placement, caller.remote, { thread: thread.id })
  if (placed !== undefined) yield* out.status(placed)
  if (options.permissionMode !== undefined)
    // By id: the approvals policy is another plugin's (A1), and a runtime without it refuses the call by name.
    yield* caller.invokeEncoded('approvals.setMode', { level: 'thread', id: thread.id, mode: options.permissionMode })
  const expanded = yield* expandMentions({ text: prompt, project })
  const parts =
    schema === undefined
      ? expanded.parts
      : [...expanded.parts, { _tag: 'Text' as const, text: `Answer with only one JSON value, no prose, matching this JSON Schema:\n${schema.text}` }]
  const agents = yield* caller.invoke(agentsList, {})
  const agent = agents.find(candidate => (options.agent === undefined ? candidate.isDefault : candidate.id === options.agent))
  const model = options.model ?? agent?.model ?? null

  const transcript = turns.transcript()
  const phase = yield* turnRender.progress
  let runId: string | undefined
  /** Ctrl-C on a handed turn leaves it running on the serve and says how to follow it; a turn run here is interrupted. */
  const detachable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    served === undefined ? effect : effect.pipe(Effect.onInterrupt(() => out.status(placement.detached(served.url, thread.id, runId))))
  const streamLine = (emitted: Emitted, seq: number, at: number) =>
    out.line(JSON.stringify({ type: emitted.event.type, seq, at, session_id: thread.id, threadId: thread.id, runId: emitted.runId, ...payloadOf(emitted) }))
  const emitter = yield* turns.sequencedEmitter((emitted: Emitted, seq: number) =>
    Effect.gen(function* () {
      if (format === 'text') return yield* turnRender.textRenderer(transcript.push, phase)(emitted)
      transcript.push(emitted.event)
      if (format !== 'stream-json') return
      const partial = emitted.event.type === 'reasoning_delta' || emitted.event.type === 'run_activity'
      if (partial && !options.includePartialMessages) return
      yield* streamLine(emitted, seq, yield* Clock.currentTimeMillis)
    }),
  )
  if (format === 'stream-json')
    yield* out.line(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        seq: 0,
        at: startedAt,
        session_id: thread.id,
        threadId: thread.id,
        runId: null,
        agent: agent?.id ?? options.agent ?? null,
        model,
        cwd: project,
        attached: expanded.attached,
      }),
    )
  if (expanded.attached.length > 0 && format === 'text') yield* out.status(`[attached ${expanded.attached.join(', ')}]`)

  const result = <S>(outcome: TurnOutcome | undefined, failed: CliFailure | undefined, structured: S, answer: string) =>
    Effect.gen(function* () {
      const usage = yield* usageOf(caller, thread.id, startedAt)
      const state = outcome?.run.state ?? 'failed'
      const finishedAt = yield* Clock.currentTimeMillis

      // An external agent's one CLI turn is one turn, even though no step event announced it.
      const counted = outcome?.steps ?? 0
      const external = outcome !== undefined && outcome.run.kind.startsWith(externalRunPrefix)
      return {
        type: 'result',
        subtype: failed === undefined ? subtypeOf(state) : 'error',
        is_error: failed !== undefined || state !== 'completed',
        result: answer,
        ...(structured === undefined ? {} : { structured_output: structured }),
        session_id: thread.id,
        threadId: thread.id,
        runId: outcome?.run.runId ?? null,
        state,
        reason: outcome?.run.reason ?? null,
        num_turns: external && state === 'completed' ? Math.max(1, counted) : counted,
        duration_ms: finishedAt - startedAt,
        usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cached_tokens: usage.cached_tokens },
        total_cost_usd: usage.cost_micros / 1_000_000,
        ...(failed === undefined ? {} : { error: { code: failed.code, message: failed.message, hint: failed.hint } }),
      }
    })

  const turn = yield* turnRender
    .withProgress(
      phase,
      turns.run({
        kernel: caller,
        threadId: thread.id,
        start: { _tag: 'message', parts, attachments: expanded.attachments },
        agent: options.agent,
        model: options.model,
        decide: turnRender.oneShotDecide({ yes: options.yes, interactive: format === 'text' }),
        emit: emitter.emit,
        onRun: id =>
          Effect.sync(() => {
            runId = id
          }),
        onInterrupt: served === undefined ? 'interrupt' : 'detach',
      }),
    )
    .pipe(detachable, Effect.result)

  if (turn._tag === 'Failure') {
    // A failed turn can still have answered before it failed: the thread holds it.
    const partial = yield* answerFromThread(caller, thread.id, startedAt)
    if (format === 'json') yield* out.line(JSON.stringify(yield* result(undefined, turn.failure, undefined, partial)))
    if (format === 'stream-json')
      yield* out.line(
        JSON.stringify({ ...(yield* result(undefined, turn.failure, undefined, partial)), seq: yield* emitter.next, at: yield* Clock.currentTimeMillis }),
      )
    return yield* turn.failure
  }
  // A turn that delegated rests before its subagents finish: wait for them and for the turns their reports wake.
  const woken =
    turn.success.run.state === 'completed'
      ? yield* detachable(
          awaitDelegated({
            caller,
            kernel: here?.kernel,
            threadId: thread.id,
            firstRunId: turn.success.run.runId,
            follow: woken =>
              Effect.sync(() => {
                runId = woken
              }).pipe(Effect.andThen(Effect.ignore(turns.attach({ kernel: caller, threadId: thread.id, runId: woken, after: undefined, emit: emitter.emit })))),
          }),
        )
      : Option.none<RunSummary>()
  const outcome = Option.match(woken, { onNone: () => turn.success, onSome: run => ({ ...turn.success, run }) })
  // The event transcript holds the streamed answer. A turn whose deltas never reached this process (an event fiber
  // cut before delivery) still posted its answer as thread messages, so the printer reads it back there; a woken
  // coordinator's answer is the thread's last word, whatever part of its stream the follow caught.
  const answer = Option.isSome(woken)
    ? yield* answerFromThread(caller, thread.id, woken.value.createdAt)
    : transcript.text() === '' && outcome.run.kind.startsWith(externalRunPrefix)
      ? yield* answerFromThread(caller, thread.id, startedAt)
      : transcript.text()
  const structured =
    schema !== undefined && outcome.run.state === 'completed'
      ? yield* structuredOutput(schema.schema, transcript.finalAnswer() === '' ? answer : transcript.finalAnswer()).pipe(Effect.result)
      : undefined
  const structuredFailure = structured?._tag === 'Failure' ? structured.failure : undefined
  const summary = yield* result(outcome, structuredFailure, structured?._tag === 'Success' ? structured.success : undefined, answer)
  if (format === 'json') yield* out.line(JSON.stringify(summary))
  if (format === 'stream-json') yield* out.line(JSON.stringify({ ...summary, seq: yield* emitter.next, at: yield* Clock.currentTimeMillis }))
  if (format === 'text') {
    // Nothing streamed the answer, so print the one read back from the thread before the run line.
    if (transcript.text() === '' && answer !== '') yield* out.line(answer)
    yield* out.status(`run ${outcome.run.runId}: ${outcome.run.state}`)
  }
  if (structuredFailure !== undefined) return yield* structuredFailure
  return yield* stateFailure(outcome)
})

export const headless = defineCliCommand({
  args: Schema.Struct({
    prompt: Schema.optionalKey(Schema.String.annotate({ description: 'The prompt (- or omitted: read stdin).' })),
  }),
  flags: Schema.Struct({
    outputFormat: Schema.optionalKey(Schema.Literals(outputFormats).annotate({ description: 'Output: text | json | stream-json.' })),
    continue: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Continue the most recent thread of this project.' })),
    resume: Schema.optionalKey(
      Schema.String.annotate({ description: 'Continue this thread id (a unique prefix is enough); empty: the most recent thread of this project.' }),
    ),
    agent: Schema.optionalKey(Schema.String.annotate({ description: 'Agent id (default: the configured default agent).' })),
    model: Schema.optionalKey(Schema.String.annotate({ description: 'Model id, e.g. anthropic/claude-sonnet-4-5 (`notre models list` shows the ids).' })),
    yes: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Approve every parked tool call without asking.' })),
    permissionMode: Schema.optionalKey(
      Schema.Literals(permissionModes).annotate({
        description: "Set the thread's approval mode first (approvals.setMode): ask | auto-edit | full-access (full-auto is its old name).",
      }),
    ),
    workspace: Schema.optionalKey(Schema.Boolean.annotate({ description: "Create the new thread's JJ workspace together with it." })),
    jsonSchema: Schema.optionalKey(Schema.String.annotate({ description: 'JSON Schema (inline or a file) the final answer must match: structured_output.' })),
    includePartialMessages: Schema.optionalKey(Schema.Boolean.annotate({ description: 'stream-json: also emit reasoning deltas and run activity events.' })),
    local: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Run the turn in this process even when this home's `notre serve` runs; it then stops with this command.",
      }),
    ),
  }),
  flagAliases: { continue: ['c'], resume: ['r'] },
  // The turn goes to this home's live `notre serve` under the rule `notre chat` follows, so it outlives this command;
  // otherwise (or with `--local`) the profile boots here and the turn stops with the process, as it always did.
  prepare: ({ flags }) => placement.decide({ local: flags.local === true }),
  run: ({ args, flags, prepared }) =>
    runHeadless({
      prompt: args.prompt,
      outputFormat: flags.outputFormat ?? 'text',
      continueLast: flags.continue === true,
      resume: flags.resume,
      agent: flags.agent,
      model: flags.model,
      yes: flags.yes === true,
      permissionMode: flags.permissionMode,
      workspace: flags.workspace === true,
      jsonSchema: flags.jsonSchema,
      includePartialMessages: flags.includePartialMessages === true,
      placement: prepared,
    }),
})
