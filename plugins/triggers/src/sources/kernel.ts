import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet, RunState, RunStates, runsWatch } from '@notrecode/runs/contracts'
import { type Message, messagesWatch, participantKinds } from '@notrecode/threads/contracts'
import { Clock, Duration, Effect, Option, Record, Ref, Schedule, Schema, Stream } from 'effect'
import { SourceFailed, type SourceEvent } from '../contracts.ts'
import { SourceEnd, type SourceContext, triggerSource } from '../source.ts'
import { type Json, Template } from '../template.ts'

const failed = (type: string, hint: string) => (error: { readonly _tag: string; readonly message?: string }) =>
  new SourceFailed({ type, message: `${error._tag}${error.message === undefined ? '' : `: ${error.message}`}`, hint })

const numberAt = (value: { readonly [key: string]: Json }, key: string): number | undefined => {
  const found = value[key]
  return typeof found === 'number' ? found : undefined
}

const RunConfig = Schema.Struct({
  runIds: Schema.optionalKey(Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(100))).annotate({ description: 'Watch these runs only.' }),
  kind: Schema.optionalKey(Schema.String).annotate({ description: 'Run kind, e.g. agent.turn.' }),
  threadId: Schema.optionalKey(Schema.String),
  states: Schema.optionalKey(Schema.Array(RunState)).annotate({ description: 'Default: completed, failed, cancelled.' }),
  all: Schema.optionalKey(Schema.Boolean).annotate({ description: 'With runIds: one event once every listed run reached a state (batched "all done").' }),
})
type RunConfig = typeof RunConfig.Type

const runData = Effect.fn('data run')(function* (runId: string) {
  const kernel = yield* Kernel
  const run = yield* kernel.invoke(runsGet, { runId })

  return {
    runId: run.runId,
    kind: run.kind,
    threadId: run.threadId,
    state: run.state,
    reason: run.reason,
    output: Template.bounded(run.output ?? null, 2_000),
  }
})

/** What a run event carries: one run, or every listed run of a batched "all done" event. */
const RunEventData = Schema.Struct({
  runId: Schema.String,
  kind: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  state: Schema.String,
  reason: Schema.NullOr(Schema.String),
  output: Schema.Json,
})

const overStates: ReadonlySet<string> = new Set(['completed', 'cancelled'])

/** Whether a run can no longer reach a state: it ended, it is gone, or it failed so long ago that nothing drives it again. */
const runIsOver = Effect.fn('triggers run over')(function* (input: { readonly runId: string; readonly context: SourceContext }) {
  const kernel = yield* Kernel
  const now = yield* Clock.currentTimeMillis
  return yield* kernel.invoke(runsGet, { runId: input.runId }).pipe(
    Effect.map(run => overStates.has(run.state) || (run.state === 'failed' && now - run.updatedAt >= input.context.quietMillis)),
    Effect.catchTag('RunNotFound', () => Effect.succeed(!SourceEnd.mayBeAhead({ createdAt: input.context.createdAt, now }))),
    Effect.orElseSucceed(() => false),
  )
})

/**
 * Ends the trigger once none of its runs can move: `runs.watch` waits for ever on a run that ended in a state nobody asked
 * for, or whose record is gone. Seen on two looks a minute apart, so a run's own last event always comes first.
 */
const runsOver = (input: { readonly runIds: ReadonlyArray<string>; readonly context: SourceContext }) =>
  Stream.fromEffectSchedule(
    Effect.map(
      Effect.forEach(input.runIds, runId => runIsOver({ runId, context: input.context }), { concurrency: 4 }),
      over => over.every(each => each),
    ).pipe(Effect.delay(Duration.minutes(1))),
    Schedule.forever,
  ).pipe(
    Stream.mapAccum(
      () => 0,
      (seen, over) => {
        const looks = over ? seen + 1 : 0
        return [
          looks,
          looks === 2 ? [SourceEnd.event(input.runIds.length === 1 ? 'the run it waits for is over' : 'the runs it waits for are over')] : [],
        ] as const
      },
    ),
  )

/** `run:<id>` events: one per run reaching a watched state, or one batched event once all listed runs did. */
export const runSource = triggerSource({
  type: 'run',
  description:
    'A run reached a state (completed, failed, cancelled, waiting, waitingApproval): one run, a list (each or all done), or any run of a kind or thread.',
  config: RunConfig,
  eventData: Schema.Union([RunEventData, Schema.Struct({ runs: Schema.Array(RunEventData) })]),
  validate: (config: RunConfig) =>
    config.all === true && (config.runIds === undefined || config.runIds.length === 0)
      ? 'all needs runIds'
      : config.runIds === undefined && config.kind === undefined && config.threadId === undefined
        ? 'set runIds, kind or threadId'
        : null,
  describe: config => ({
    summary:
      config.runIds !== undefined
        ? `${config.all === true ? 'all of ' : ''}run${config.runIds.length === 1 ? '' : 's'} ${config.runIds.join(', ')} ${(config.states ?? RunStates.terminal).join('/')}`
        : `runs${config.kind === undefined ? '' : ` of kind ${config.kind}`}${config.threadId === undefined ? '' : ` in thread ${config.threadId}`} ${(config.states ?? RunStates.terminal).join('/')}`,
    once: config.all === true,
  }),
  events: (config, context) => {
    const states: ReadonlyArray<string> = config.states ?? RunStates.terminal
    const watched = (state: string) => states.includes(state)
    const hint = 'The run source reads runs.watch and runs.get; check that the runs plugin is loaded.'
    const previous = Template.objectOf(context.cursor)
    if (config.runIds !== undefined) {
      const runIds = config.runIds
      const all = config.all === true
      return Stream.unwrap(
        Effect.gen(function* () {
          const after = Template.objectOf(previous['after'] ?? null)
          const settledBefore = Template.objectOf(previous['settled'] ?? null)
          const state = yield* Ref.make({
            after: Object.fromEntries(runIds.map(runId => [runId, numberAt(after, runId) ?? 0])),
            settled: Record.filter(settledBefore, value => typeof value === 'string'),
            emitted: previous['emitted'] === true,
          })

          const cursorOf = Effect.map(Ref.get(state), current => ({ after: current.after, settled: current.settled, emitted: current.emitted }) satisfies Json)
          const perRun = (runId: string) =>
            Stream.unwrap(
              Effect.map(Effect.service(Kernel), kernel =>
                kernel.stream(runsWatch, { runId, after: numberAt(after, runId) ?? 0 }).pipe(
                  Stream.mapEffect(event =>
                    Effect.gen(function* () {
                      yield* Ref.update(state, current => ({ ...current, after: { ...current.after, [runId]: event.cursor } }))
                      if (event.event._tag !== 'Lifecycle' || !watched(event.event.state)) return Option.none<SourceEvent>()
                      const data = yield* runData(runId)
                      // The journal is read from the run's start. A state it left before anyone waited is not what the wait is
                      // for; one it still stands in, an ended run's included, answers at once.
                      if (event.at < context.createdAt && data.state !== event.event.state) return Option.none<SourceEvent>()
                      if (!all)
                        return Option.some<SourceEvent>({
                          key: `run:${runId}:${event.event.state}`,
                          subject: `run:${runId}`,
                          summary: `run ${runId} (${data.kind}) ${event.event.state}${data.reason === null ? '' : `: ${data.reason}`}`,
                          data,
                          cursor: yield* cursorOf,
                        })
                      const settled = yield* Ref.updateAndGet(state, current => ({
                        ...current,
                        settled: { ...current.settled, [runId]: event.event._tag === 'Lifecycle' ? event.event.state : '' },
                      }))
                      if (settled.emitted || runIds.some(id => settled.settled[id] === undefined))
                        return Option.some<SourceEvent>({ key: null, subject: null, summary: '', data: null, cursor: yield* cursorOf, checkpoint: true })
                      yield* Ref.update(state, current => ({ ...current, emitted: true }))
                      const runs = yield* Effect.forEach(runIds, runData)

                      const counts = runs.reduce<Record.ReadonlyRecord<string, number>>(
                        (tally, run) => ({ ...tally, [run.state]: (tally[run.state] ?? 0) + 1 }),
                        {},
                      )
                      return Option.some<SourceEvent>({
                        key: `runs:all:${runIds.toSorted().join(',')}`,
                        subject: null,
                        summary: `all ${runIds.length} runs finished (${Object.entries(counts)
                          .map(([name, count]) => `${count} ${name}`)
                          .join(', ')})`,
                        data: { runs },
                        cursor: yield* cursorOf,
                      })
                    }),
                  ),
                  Stream.filter(Option.isSome),
                  Stream.map(event => event.value),
                ),
              ),
            )
          return Stream.mergeAll([...runIds.map(perRun), runsOver({ runIds, context })], { concurrency: 'unbounded' })
        }),
      ).pipe(Stream.mapError(failed('run', hint)))
    }
    const start = numberAt(previous, 'after')
    return Stream.unwrap(
      Effect.map(Effect.service(Kernel), kernel => kernel.stream(runsWatch, start === undefined ? { fromNow: true } : { after: start })),
    ).pipe(
      Stream.mapEffect(event =>
        Effect.gen(function* () {
          const cursor = { after: event.cursor }
          if (event.event._tag !== 'Lifecycle' || !watched(event.event.state)) return Option.none<SourceEvent>()
          const data = yield* runData(event.runId)

          if ((config.kind !== undefined && data.kind !== config.kind) || (config.threadId !== undefined && data.threadId !== config.threadId))
            return Option.some<SourceEvent>({ key: null, subject: null, summary: '', data: null, cursor, checkpoint: true })
          return Option.some<SourceEvent>({
            key: `run:${event.runId}:${event.event.state}`,
            subject: `run:${event.runId}`,
            summary: `run ${event.runId} (${data.kind}) ${event.event.state}${data.reason === null ? '' : `: ${data.reason}`}`,
            data,
            cursor,
          })
        }),
      ),
      Stream.filter(Option.isSome),
      Stream.map(event => event.value),
      Stream.mapError(failed('run', hint)),
    )
  },
})

const ThreadConfig = Schema.Struct({
  threadId: Schema.NonEmptyString,
  authors: Schema.optionalKey(Schema.Array(Schema.Literals([...participantKinds, 'mail']))).annotate({
    description:
      "Author kinds that count; mail is another agent's mail. Default: human and mail (an agent replying to its own wake would otherwise wake it again).",
  }),
  match: Schema.optionalKey(Schema.String).annotate({ description: 'A regular expression the message text must match.' }),
  mention: Schema.optionalKey(Schema.String).annotate({ description: 'Only messages mentioning @<mention>.' }),
})

const textOf = (message: Message) =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

/** A message posted in a thread, by the listed author kinds, optionally matching a pattern or a mention. */
export const threadSource = triggerSource({
  type: 'thread',
  description: 'A message was posted in a thread (by default by a human or as agent mail), optionally matching text or an @mention.',
  config: ThreadConfig,
  eventData: Schema.Struct({
    messageId: Schema.String,
    threadId: Schema.String,
    seq: Schema.Number,
    author: Schema.Struct({ id: Schema.String, kind: Schema.String }),
    text: Schema.String,
  }),
  validate: config =>
    config.match !== undefined && Template.safeRegExp(config.match) === null ? `match: /${config.match}/ is not a valid regular expression` : null,
  describe: config => ({
    summary: `message in thread ${config.threadId}${config.mention === undefined ? '' : ` mentioning @${config.mention}`}${config.match === undefined ? '' : ` matching /${config.match}/`}`,
  }),
  events: (config, context) => {
    const authors: ReadonlyArray<string> = config.authors ?? ['human', 'mail']
    const pattern = config.match === undefined ? null : Template.safeRegExp(config.match)
    const since = numberAt(Template.objectOf(context.cursor), 'seq')
    const ownAuthor = `trigger:${context.triggerId}`
    const accept = (message: Message): Option.Option<SourceEvent> => {
      const text = textOf(message)
      const cursor = { seq: message.seq }
      const counts =
        (authors.includes(message.author.kind) || (authors.includes('mail') && message.author.id.startsWith('mail:'))) &&
        message.author.id !== ownAuthor &&
        (pattern === null || pattern.test(text)) &&
        (config.mention === undefined || new RegExp(`(^|\\s)@${config.mention.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'iu').test(text))
      if (!counts) return Option.some({ key: null, subject: null, summary: '', data: null, cursor, checkpoint: true })
      return Option.some({
        key: `message:${message.id}`,
        subject: `message:${message.id}`,
        summary: `${message.author.id} in ${message.thread}: ${text.slice(0, 160)}`,
        data: {
          messageId: message.id,
          threadId: message.thread,
          seq: message.seq,
          author: { id: message.author.id, kind: message.author.kind },
          text: text.slice(0, 4_000),
        },
        cursor,
      })
    }
    return Stream.unwrap(
      Effect.map(Effect.service(Kernel), kernel =>
        // A first start only needs the thread's last seq: the newest message carries it without reading the whole history.
        kernel.stream(messagesWatch, since === undefined ? { thread: config.threadId, tail: 1 } : { thread: config.threadId, cursor: since }),
      ),
    ).pipe(
      Stream.flatMap(event => {
        // The first start only records where the thread is: messages posted before the trigger existed never fire it.
        if (event._tag === 'Snapshot' && since === undefined) {
          const checkpoint: SourceEvent = { key: null, subject: null, summary: '', data: null, cursor: { seq: event.cursor }, checkpoint: true }
          return Stream.succeed(checkpoint)
        }
        const messages = event._tag === 'Snapshot' ? event.messages : [event.message]
        return Stream.fromIterable(messages.flatMap(message => Option.toArray(accept(message))))
      }),
      Stream.mapError(failed('thread', 'The thread source reads messages.watch; check the thread id with threads.get.')),
    )
  },
})

const HarnessEvent = Schema.Struct({
  seq: Schema.Number,
  at: Schema.Number,
  source: Schema.String,
  type: Schema.String,
  subject: Schema.NullOr(Schema.String),
  data: Schema.Json,
})
const decodeHarnessEvent = Schema.decodeUnknownEffect(HarnessEvent)

const EventConfig = Schema.Struct({
  sources: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: 'Event sources; `mcp:*` matches every MCP server, `mcp:github` one.' }),
  types: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: 'Event types, e.g. notifications/resources/updated.' }),
})

/** Any `events.watch` event: MCP server notifications (`mcp:<server>`) and whatever a plugin publishes. */
export const eventSource = triggerSource({
  type: 'event',
  description: 'An event on events.watch: MCP server notifications (source mcp:<server>) or anything a plugin publishes with events.publish.',
  config: EventConfig,
  eventData: Schema.Struct({
    source: Schema.String,
    type: Schema.String,
    subject: Schema.NullOr(Schema.String),
    data: Schema.Json,
    seq: Schema.Number,
    at: Schema.Number,
  }),
  describe: config => ({ summary: `event ${(config.sources ?? ['*']).join(',')}${config.types === undefined ? '' : ` ${config.types.join(',')}`}` }),
  // The hub's sequence restarts with the process, so the watch is live only: no persisted cursor to replay from.
  events: config =>
    Stream.unwrap(
      Effect.map(Effect.service(Kernel), kernel => kernel.streamEncoded('events.watch', Template.present({ sources: config.sources, types: config.types }))),
    ).pipe(
      Stream.mapEffect(event => decodeHarnessEvent(event)),
      Stream.map((event): SourceEvent => ({
        key: `event:${event.source}:${event.at}:${event.seq}`,
        subject: `event:${event.at}:${event.seq}`,
        summary: `${event.source} ${event.type}${event.subject === null ? '' : ` ${event.subject}`}`,
        data: { source: event.source, type: event.type, subject: event.subject, data: Template.bounded(event.data, 2_000), seq: event.seq, at: event.at },
      })),
      Stream.mapError(failed('event', 'The event source reads events.watch from the mcp plugin; enable plugins.builtin.mcp.')),
    ),
})

const ProcessRecord = Schema.Struct({ name: Schema.String, status: Schema.String, exitCode: Schema.NullOr(Schema.Number), startedAt: Schema.Number })
const FollowEvent = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal('Snapshot'), process: ProcessRecord }),
  Schema.Struct({ _tag: Schema.Literal('Append'), process: ProcessRecord, text: Schema.String, cursor: Schema.Number }),
  Schema.Struct({ _tag: Schema.Literal('Status'), process: ProcessRecord }),
])
const decodeFollow = Schema.decodeUnknownEffect(FollowEvent)

const ProcessConfig = Schema.Struct({
  name: Schema.NonEmptyString,
  on: Schema.optionalKey(Schema.Literals(['exit', 'output'])).annotate({ description: 'exit (default): the process stopped; output: a line matched `match`.' }),
  match: Schema.optionalKey(Schema.String),
})

const ended = new Set(['exited', 'failed', 'stopped'])

/** A managed process (`processes.*`) exited, or printed a line matching a pattern. */
export const processSource = triggerSource({
  type: 'process',
  description: 'A managed process (processes.start) exited, or printed a line matching `match`.',
  config: ProcessConfig,
  eventData: Schema.Union([
    Schema.Struct({ name: Schema.String, line: Schema.String }),
    Schema.Struct({ name: Schema.String, status: Schema.String, exitCode: Schema.NullOr(Schema.Number) }),
  ]),
  validate: config =>
    config.on === 'output' && (config.match === undefined || Template.safeRegExp(config.match) === null)
      ? 'on: output needs a valid `match` regular expression'
      : null,
  describe: config => ({ summary: config.on === 'output' ? `process ${config.name} prints /${config.match ?? ''}/` : `process ${config.name} exits` }),
  events: (config, context) => {
    const from = numberAt(Template.objectOf(context.cursor), 'from')
    const pattern = config.match === undefined ? null : Template.safeRegExp(config.match)
    return Stream.unwrap(
      Effect.map(Effect.service(Kernel), kernel =>
        kernel.streamEncoded('processes.follow', from === undefined ? { name: config.name, tail: 0 } : { name: config.name, tail: 0, from }),
      ),
    ).pipe(
      Stream.mapEffect(event => decodeFollow(event)),
      Stream.flatMap(event => {
        if (config.on === 'output') {
          if (event._tag !== 'Append' || pattern === null) return Stream.empty
          const lines = event.text.split('\n').filter(line => pattern.test(line))
          return Stream.fromIterable(
            lines.map((line, index): SourceEvent => ({
              key: `process:${config.name}:${event.cursor}:${index}`,
              subject: null,
              summary: `${config.name}: ${line.slice(0, 160)}`,
              data: { name: config.name, line },
              cursor: { from: event.cursor },
            })),
          )
        }
        if (event._tag === 'Append' || !ended.has(event.process.status)) return Stream.empty
        const exited: SourceEvent = {
          key: `process:${config.name}:${event.process.startedAt}:${event.process.status}`,
          subject: null,
          summary: `process ${config.name} ${event.process.status}${event.process.exitCode === null ? '' : ` (exit ${event.process.exitCode})`}`,
          data: { name: config.name, status: event.process.status, exitCode: event.process.exitCode },
        }
        return Stream.succeed(exited)
      }),
      Stream.mapError(failed('process', 'The process source follows `notre processes logs -f`; check the name with `notre processes list`.')),
    )
  },
})

/**
 * `plugins.outcomes` and `plugins.history` in `@notrecode/plugin-host`'s shape. The triggers plugin does not depend on
 * plugin-host, so the fields this source reads are decoded locally; the host owns the meaning of each.
 */
const ReloadOutcome = Schema.Struct({
  _tag: Schema.Literals(['Reloaded', 'Unchanged', 'Kept', 'Reverted']),
  entry: Schema.optionalKey(Schema.Number),
  generation: Schema.optionalKey(Schema.Number),
  millis: Schema.optionalKey(Schema.Number),
  reason: Schema.optionalKey(Schema.String),
  /** `Reverted`: which plugin versions the revert changed. */
  plugins: Schema.optionalKey(Schema.Array(Schema.String)),
  /** `Reloaded`: plugin ids added, removed or changed relative to the previous generation. */
  changes: Schema.optionalKey(
    Schema.Struct({ added: Schema.Array(Schema.String), removed: Schema.Array(Schema.String), changed: Schema.Array(Schema.String) }),
  ),
  imported: Schema.optionalKey(Schema.Array(Schema.String)),
  from: Schema.optionalKey(Schema.Number),
  target: Schema.optionalKey(Schema.Number),
})
type ReloadOutcome = typeof ReloadOutcome.Type
const PluginEvent = Schema.Struct({ seq: Schema.Number, outcome: ReloadOutcome })
type PluginEvent = typeof PluginEvent.Type

const decodedPluginEvent = Schema.decodeUnknownEffect(PluginEvent)

const PluginHistoryEntry = Schema.Struct({ id: Schema.Number, at: Schema.Number })
const decodedHistory = Schema.decodeUnknownEffect(Schema.Array(PluginHistoryEntry))

const PluginConfig = Schema.Struct({
  on: Schema.Array(Schema.Literals(['Reloaded', 'Kept', 'Reverted']))
    .check(Schema.isNonEmpty(), Schema.isMaxLength(3))
    .annotate({
      description:
        'Reload outcomes that count: Reloaded (a new version serves), Kept (it did not load, the previous one keeps serving), Reverted (a previous version serves again).',
    }),
  plugin: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'Only outcomes that name this plugin id (a Reloaded change, a Reverted plugin). A Kept outcome names none.',
  }),
})
type PluginConfig = typeof PluginConfig.Type

/** The plugin ids an outcome is about: the changed ones of a reload, the ones a revert moved. */
const outcomePlugins = (outcome: ReloadOutcome): ReadonlyArray<string> => [
  ...new Set([
    ...(outcome.plugins ?? []),
    ...(outcome.changes === undefined ? [] : [outcome.changes.added, outcome.changes.removed, outcome.changes.changed].flat()),
  ]),
]

/**
 * Which history entries existed before the trigger did, and whether any plugin activity is newer than it.
 *
 * `plugins.outcomes` starts every subscription with its recent outcomes, so a first run would otherwise fire a trigger
 * for a reload that happened before it was created. `plugins.history` (whose entries carry `at`) is the only timestamp
 * available: an outcome naming an old entry, or naming none while nothing at all happened since, is history.
 */
const historyBefore = Effect.fn('history before')(function* (createdAt: number) {
  const kernel = yield* Kernel
  const entries = yield* kernel.invokeEncoded('plugins.history', {}).pipe(
    Effect.flatMap(encoded => decodedHistory(encoded)),
    // A kernel without the plugin host has no outcomes either: the stream below is where that shows.
    Effect.orElseSucceed((): ReadonlyArray<{ readonly id: number; readonly at: number }> => []),
  )

  return {
    old: new Set(entries.filter(entry => entry.at < createdAt).map(entry => entry.id)),
    quiet: entries.every(entry => entry.at < createdAt),
  }
})

const pluginSummary = (outcome: ReloadOutcome) => {
  const named = outcomePlugins(outcome)
  const reason = outcome.reason === undefined ? '' : `: ${outcome.reason.slice(0, 160)}`
  return `plugin ${outcome._tag}${named.length === 0 ? '' : ` ${named.join(',')}`}${reason}`
}

/** A plugin lifecycle outcome: a version started serving, was kept back, or was reverted. */
export const pluginSource = triggerSource({
  type: 'plugin',
  description:
    'A plugin lifecycle outcome (plugins.outcomes): Reloaded (a new version serves), Kept (it did not load, the previous one keeps serving) or Reverted (a previous version serves again), optionally for one plugin.',
  config: PluginConfig,
  eventData: Schema.Struct({
    seq: Schema.Number,
    outcome: Schema.Struct({
      _tag: Schema.String,
      entry: Schema.NullOr(Schema.Number),
      generation: Schema.NullOr(Schema.Number),
      reason: Schema.NullOr(Schema.String),
      plugins: Schema.Array(Schema.String),
    }),
  }),
  validate: config =>
    config.plugin !== undefined && config.on.every(tag => tag === 'Kept')
      ? 'a Kept outcome names no plugin, so `plugin` can never match it; watch Reloaded or Reverted too, or drop `plugin`'
      : null,
  describe: config => ({ summary: `plugin ${config.on.join(',')}${config.plugin === undefined ? '' : ` of ${config.plugin}`}` }),
  events: (config, context) => {
    const watched = new Set<string>(config.on)
    const previous = Template.objectOf(context.cursor)
    const handledSeq = numberAt(previous, 'seq')
    const handledEntry = numberAt(previous, 'entry')
    const handled = (event: PluginEvent) =>
      handledSeq !== undefined &&
      event.seq <= handledSeq &&
      // A process numbers its outcomes from 0 again: a newer history entry proves the outcome is not the one handled.
      (event.outcome.entry === undefined || event.outcome.entry <= (handledEntry ?? 0))
    return Stream.unwrap(
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const history = yield* historyBefore(context.createdAt)

        const old = (outcome: ReloadOutcome) => (outcome.entry === undefined ? history.quiet : history.old.has(outcome.entry))
        return kernel.streamEncoded('plugins.outcomes', {}).pipe(
          Stream.mapEffect(encoded =>
            Effect.mapError(
              decodedPluginEvent(encoded),
              failed('plugin', 'The plugin source reads plugins.outcomes from the plugin host; check the plugin versions with `notre plugins history`.'),
            ),
          ),
          Stream.filter(event => {
            if (!watched.has(event.outcome._tag) || old(event.outcome)) return false
            if (config.plugin === undefined) return true
            return outcomePlugins(event.outcome).includes(config.plugin)
          }),
          Stream.filter(event => !handled(event)),
          Stream.map((event): SourceEvent => {
            const named = outcomePlugins(event.outcome)
            return {
              // A process numbers its outcomes from 0 again, so the sequence alone names nothing across a restart: the
              // history entry and generation it names are what stay unique.
              key: `plugin:${event.outcome.entry ?? '-'}:${event.outcome.generation ?? '-'}:${event.seq}`,
              subject: named.length === 1 ? `plugin:${named[0]}` : null,
              summary: pluginSummary(event.outcome),
              data: {
                seq: event.seq,
                outcome: {
                  _tag: event.outcome._tag,
                  entry: event.outcome.entry ?? null,
                  generation: event.outcome.generation ?? null,
                  reason: event.outcome.reason ?? null,
                  plugins: named,
                },
              },
              // An outcome that names no history entry (a reload that threw) keeps the last entry handled.
              cursor: { seq: event.seq, entry: event.outcome.entry ?? handledEntry ?? 0 },
            }
          }),
        )
      }),
    ).pipe(
      Stream.mapError(error =>
        error._tag === 'SourceFailed' ? error : failed('plugin', 'The plugin source reads plugins.outcomes; load the plugin host.')(error),
      ),
    )
  },
})
