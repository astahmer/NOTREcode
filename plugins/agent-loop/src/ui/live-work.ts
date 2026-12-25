import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { runsGet, runsWatch } from '@notrecode/runs/contracts'
import { messagesList } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, srOnly } from '@notrecode/web-plugin/design'
import { CommandLines } from '@notrecode/web-plugin/command-line'
import { Format } from '@notrecode/web-plugin/format'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { stackBanner, stackCard, stackIcons, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { statusDot } from '@notrecode/web-plugin/status-dot'
import { threadStarts } from '@notrecode/web-plugin/thread-starts'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { Clock, Duration, Effect, Option, Schema, Stream } from 'effect'
import { agentEvents, agentInterrupt, isAgentProgress } from '../contracts.ts'
import { RunningWork } from './running-work.ts'

/**
 * DSH's Working row above the composer, the top of its stack: while a turn runs, what it waits for now (the running tool call
 * or command, from `agent.events`, or the model), how long that has lasted, and Open in Runs; it unfolds into the steps
 * so far, the running ones first. The first
 * item of the Working line (`thread.composer.working`), which the thread panel draws only while the turn works (not
 * parked on a person), with the turn as its `runId` param; the line's other items (subagents) follow it. Drawn only
 * once the turn has made a tool call: before the first one the card holds no row, and the composer's running tool and
 * Stop already say the turn runs.
 *
 * The same island draws the turn's live view (`timeline.turn.live`): under the thread's Working row (or a thread
 * mirroring a CLI subagent, which runs no turn of its own), the long-running things it waits on that have no place of
 * their own — a host-attributed test runner, background commands and remote test runs — each named with its clock and
 * opening its own place (Host, the call, Runs); a running subagent is the delegation plugin's banner, never a row here. That live view is the
 * one place they show (owner 2026-12-17): the composer's Working card keeps to the turn's current step. Every fact is
 * an operation's answer (`processes.list`, `host.processes`,
 * `delegation.threadBackgroundJobs`, `runs.list`), read on mount and every 2 s while the row works.
 */

const StepStatus = Schema.Literals(['running', 'approval', 'done', 'failed', 'interrupted'])

/** One tool call of the running turn, timed by this page's clock when its event arrived. */
const Step = Schema.Struct({
  callId: Schema.String,
  tool: Schema.String,
  detail: Schema.String,
  input: Schema.optionalKey(Schema.Json),
  /** A shell call's command line, drawn as a command (`CommandLines`). */
  command: Schema.optionalKey(Schema.String),
  startedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
  status: StepStatus,
})
type Step = typeof Step.Type

/** A call whose end arrived before the call itself did (the page opened between the two), kept so it never reads as running. */
const Ended = Schema.Struct({ callId: Schema.String, at: Schema.Number, status: StepStatus })

export const LiveWorkMessage = UiSchema.TaggedEnum({
  /** The slot item's params: the thread and the turn that works now. */
  Placed: {
    threadId: Schema.String,
    runId: Schema.String,
    panel: Schema.String,
    mode: Schema.optionalKey(Schema.Literals(['composer', 'live'])),
    workingSince: Schema.optionalKey(Schema.Number),
  },
  /** The running turn's start (`runs.get`), the clock its duration is measured from. */
  TurnStarted: { runId: Schema.String, startedAt: Schema.Number },
  Called: {
    runId: Schema.String,
    callId: Schema.String,
    tool: Schema.String,
    detail: Schema.String,
    input: Schema.optionalKey(Schema.Json),
    command: Schema.optionalKey(Schema.String),
    at: Schema.Number,
  },
  Finished: {
    runId: Schema.String,
    callId: Schema.String,
    failed: Schema.Boolean,
    interrupted: Schema.optionalKey(Schema.Boolean),
    at: Schema.Number,
  },
  Parked: { runId: Schema.String, callId: Schema.String },
  /** Once a second while the turn runs: the durations move. */
  Ticked: { now: Schema.Number },
  /** What the thread waits on, read again on the poll: names and starts stay, the clocks read the page's tick. */
  WorkLoaded: { items: Schema.Array(RunningWork.Item), now: Schema.Number },
  ToggledWorking: {},
  PressedStop: {},
  /** The kernel's answer to Stop: `ok` ends the turn at its next step, else the row takes the press again and says so. */
  StopAnswered: { runId: Schema.String, ok: Schema.Boolean },
  PressedRuns: {},
  PressedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
  PressedCommand: { command: Schema.String, input: Schema.Record(Schema.String, Schema.String) },
})

const LiveWorkModel = Schema.Struct({
  threadId: Schema.String,
  /** The turn the panel placed this row for; `''` until the params are read. */
  runId: Schema.String,
  /** The tab that draws the row: two tabs on one thread unfold apart. */
  panel: Schema.String,
  /** `live` is the timeline's turn live view under a Working line; `composer` is the Working card above the composer. */
  mode: Schema.Literals(['composer', 'live']),
  /** When the thread's current work started, the fallback start for a process with no recorded start of its own. */
  workingSince: Schema.Number,
  /** The page's last tick: the durations are measured from it, so the view reads no clock. */
  now: Schema.Number,
  /** The running turn as this page saw it: its start and the tool calls so far. */
  turn: Schema.Struct({ runId: Schema.String, startedAt: Schema.Number, steps: Schema.Array(Step), ended: Schema.Array(Ended) }),
  /** The long-running things the thread waits on, as its last read answered them. */
  work: Schema.Array(RunningWork.Item),
  /** The Working row is unfolded into its steps. */
  working: Schema.Boolean,
  /** The turn a person pressed Stop for, and whether the kernel took it. */
  stop: Schema.NullOr(Schema.Struct({ runId: Schema.String, failed: Schema.Boolean })),
})
type LiveWorkModel = typeof LiveWorkModel.Type

/** The item's params as the panel hands them over. */
export class ReadPlace extends Command.Service<ReadPlace>()('agent-loop/live-work/ReadPlace', { args: {}, success: LiveWorkMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const workingSince = Number(params.since ?? '')

      return () =>
        Effect.succeed(
          LiveWorkMessage.Placed({
            threadId: params.threadId ?? '',
            runId: params.runId ?? '',
            panel: params['panel'] ?? '',
            mode: params['turn'] === 'running' ? 'live' : 'composer',
            workingSince: Number.isFinite(workingSince) ? workingSince : 0,
          }),
        )
    }),
  )
}

/** Stops the turn as the composer's Stop does (`agent.interrupt`): it ends at its next step boundary. */
export class StopTurn extends Command.Service<StopTurn>()('agent-loop/live-work/StopTurn', {
  args: { runId: Schema.String },
  success: LiveWorkMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runId }) =>
        client.invoke(agentInterrupt, { runId }).pipe(
          Effect.as(LiveWorkMessage.StopAnswered({ runId, ok: true })),
          Effect.catch(() => Effect.succeed(LiveWorkMessage.StopAnswered({ runId, ok: false }))),
        )
    }),
  )
}

/** A shell call's input: its command line is what DSH shows. */
const ShellInput = Schema.Union([Schema.Struct({ command: Schema.NonEmptyString }), Schema.Struct({ cmd: Schema.NonEmptyString })])
const decodeShell = Schema.decodeUnknownOption(ShellInput)

const viewOf = (tool: string) => pageRegistry.of().toolView(tool)

const toolLabel = (operationId: string) => ToolViews.label(viewOf(operationId), operationId)

const commandOf = (input: Schema.Json): string | undefined =>
  Option.getOrUndefined(Option.map(decodeShell(input), shell => ('command' in shell ? shell.command : shell.cmd)))

/** A tool call's short human summary: its declared view, else its readable input fields, never raw JSON. */
const summaryOf = (step: { readonly tool: string; readonly detail: string; readonly input?: Schema.Json | undefined }): string => {
  if (step.input !== undefined) {
    const view = viewOf(step.tool)
    if (view !== undefined) {
      const summary = ToolViews.summary(view, { input: step.input })
      if (summary !== '') return summary
    }
    const human = Format.humanSummary(step.input)
    if (human !== '') return human
  }
  return step.detail
}

const lineOf = (tool: string, summary: string): string => {
  const label = toolLabel(tool)
  return summary === '' || summary === label ? label : `${label} ${summary}`
}

/**
 * The running turn's start (`runs.get`; the page's clock when the run cannot be read): its duration is measured from it,
 * also after a reload.
 */
const readTurn = ([runId]: readonly [string]) =>
  Stream.fromEffect(
    KernelClient.use(client => client.invoke(runsGet, { runId })).pipe(
      Effect.map(run => run.createdAt),
      Effect.catch(() => Clock.currentTimeMillis),
      Effect.map(startedAt => LiveWorkMessage.TurnStarted({ runId, startedAt })),
    ),
  )

/** The thread's tool calls as `agent.events` reports them, each stamped with this page's clock. */
const watchCalls = ([threadId]: readonly [string]) =>
  Stream.unwrap(KernelClient.use(client => Effect.map(threadStarts.reading(threadId), options => client.stream(agentEvents, { threadId }, options)))).pipe(
    Stream.filter(isAgentProgress),
    Stream.mapEffect(delivery =>
      Effect.map(Clock.currentTimeMillis, at => {
        const event = delivery.event
        const runId = event.runId
        if (event._tag === 'ToolCalled') {
          const command = commandOf(event.input)
          return LiveWorkMessage.Called({
            runId,
            callId: event.callId,
            tool: event.operationId,
            detail: toolLabel(event.operationId),
            input: event.input,
            ...(command === undefined ? {} : { command }),
            at,
          })
        }
        if (event._tag === 'ToolFinished')
          return LiveWorkMessage.Finished({
            runId,
            callId: event.callId,
            failed: event.isError,
            ...(event.interrupted === true ? { interrupted: true } : {}),
            at,
          })
        if (event._tag === 'ApprovalNeeded') return LiveWorkMessage.Parked({ runId, callId: event.callId })
        return null
      }),
    ),
    Stream.filter(message => message !== null),
    Stream.catch(() => Stream.empty),
  )

/** The run's journal (`runs.watch`, oldest first, then live), from the calls that started at `since` or later. */
const journalFrom = (client: KernelClient['Service'], runId: string, since: number) =>
  client.stream(runsWatch, { runId }).pipe(
    Stream.map(entry => {
      const event = entry.event
      if (event._tag !== 'Progress' || entry.at < since) return null
      if (event.phase === 'started')
        return LiveWorkMessage.Called({ runId, callId: event.key, tool: event.label ?? '', detail: toolLabel(event.label ?? ''), at: entry.at })
      return LiveWorkMessage.Finished({ runId, callId: event.key, failed: event.phase === 'failed', at: entry.at })
    }),
    Stream.filter(message => message !== null),
  )

/** The part that stamps every message of a turn with its run (`partKinds.step`, whose module the page does not load). */
const stepKind = 'agent.step'
const ofRun = Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.String }))

/** How many of the thread's last messages name the calls that still run: a call is stored as it starts, its result as it ends. */
const storedPage = 40

/**
 * The calls the turn has stored in its thread, each whole, its command included, and the time of the newest message read.
 * The ends come first, so a call that is over is never drawn as running.
 */
const storedCalls = (client: KernelClient['Service'], threadId: string, runId: string) =>
  client.invoke(messagesList, { thread: threadId, order: 'desc', limit: storedPage, view: 'page' }).pipe(
    Effect.map(({ messages }) => {
      const ofTurn = messages.toReversed()
      const calls = ofTurn
        .filter(({ parts }) =>
          parts.some(part => part._tag === 'Extension' && part.kind === stepKind && Option.getOrUndefined(ofRun(part.data))?.runId === runId),
        )
        .flatMap(({ at, parts }) => parts.flatMap(part => (part._tag === 'ToolCall' ? [{ at, part }] : [])))
      const known = new Set(calls.map(({ part }) => part.callId))
      const called = calls.map(({ at, part }) => {
        const command = commandOf(part.input)
        return LiveWorkMessage.Called({
          runId,
          callId: part.callId,
          tool: part.tool,
          detail: toolLabel(part.tool),
          input: part.input,
          ...(command === undefined ? {} : { command }),
          at,
        })
      })
      const finished = ofTurn.flatMap(({ at, parts }) =>
        parts.flatMap(part =>
          part._tag === 'ToolResult' && known.has(part.callId) ? [LiveWorkMessage.Finished({ runId, callId: part.callId, failed: part.isError, at })] : [],
        ),
      )
      return { known, found: [...finished, ...called], newest: called.length === 0 ? 0 : (messages[0]?.at ?? 0) }
    }),
  )

/** A call is journaled and stored one after the other: the journal is read from this much before the newest stored message. */
const journalOverlap = 1_000

/**
 * The calls the running turn made before this card was there to hear them: a page opened, reloaded or reconnected
 * mid-call showed "Thinking" for as long as that call ran (owner 2026-12-11: minutes of a long shell command). The
 * thread's stored messages say them all at once; the run journal then adds only what came later, since its replay from
 * the start drew every earlier call as the one waited for (2026-12-24: "Run" and "the model" in turn for 3.5 s). With no
 * stored call to go by, the whole journal is read.
 */
const readHistory = ([threadId, runId]: readonly [string, string]) =>
  Stream.unwrap(
    KernelClient.use(client =>
      storedCalls(client, threadId, runId).pipe(
        Effect.catch(() => Effect.succeed({ found: [], newest: 0 })),
        Effect.map(({ found, newest }) => Stream.concat(Stream.fromIterable(found), journalFrom(client, runId, newest - journalOverlap))),
      ),
    ),
  ).pipe(Stream.catch(() => Stream.empty))

/** When a call the journal named is looked for in the thread: once its live event had time to come, then while it is not stored. */
const nameTries = [Duration.millis(200), Duration.seconds(1), Duration.seconds(3), Duration.seconds(10)]

/**
 * The whole call behind one the journal named by its tool only ("Bash", drawn as "Run"): `agent.events` tells the calls
 * of turns this server drives, so the command of a turn another server drives is read from the thread.
 */
export const readNamed = ([threadId, runId, callId]: readonly [string, string, string]) =>
  Stream.fromIterable(nameTries).pipe(
    Stream.mapEffect(wait =>
      Effect.sleep(wait).pipe(
        Effect.andThen(KernelClient.use(client => storedCalls(client, threadId, runId))),
        Effect.catch(() => Effect.succeed({ known: new Set<string>(), found: [] })),
      ),
    ),
    Stream.takeUntil(({ known }) => known.has(callId)),
    Stream.filter(({ known }) => known.has(callId)),
    Stream.flatMap(({ found }) => Stream.fromIterable(found)),
  )

const ticks = wallSeconds.pipe(Stream.map(now => LiveWorkMessage.Ticked({ now })))

const activeRunStates = ['queued', 'running', 'waiting', 'waitingApproval', 'paused']

interface WorkRead {
  readonly threadId: string
  readonly runId: string
  readonly since: number
}

/** One thread's running things from the operations that own them; a plugin that is off answers nothing, never an error. */
const readWork = Effect.fn('running work read')(function* (client: KernelClient['Service'], input: WorkRead) {
  if (input.threadId === '') return { items: [], now: 0 }
  const now = yield* Clock.currentTimeMillis
  const call = <A>(operation: string, payload: Schema.Json, decode: (value: Schema.Json) => Option.Option<A>) =>
    client.invokeById(operation, payload, { readOnly: true }).pipe(
      Effect.map(raw => RunningWork.decoded(decode(raw))),
      Effect.orElseSucceed(() => null),
    )
  const [processes, host, background, runs] = yield* Effect.all(
    [
      call('processes.list', { thread: input.threadId }, RunningWork.decodeProcesses).pipe(Effect.map(value => value ?? [])),
      call('host.processes', { scope: 'notrecode', query: input.threadId, limit: 200 }, RunningWork.decodeHostProcesses).pipe(
        Effect.map(value => value?.processes ?? []),
      ),
      call('delegation.threadBackgroundJobs', { threadId: input.threadId }, RunningWork.decodeBackgroundJobs).pipe(Effect.map(value => value?.rows ?? [])),
      call('runs.list', { threadId: input.threadId, states: activeRunStates, limit: 50 }, RunningWork.decodeRuns).pipe(Effect.map(value => value ?? [])),
    ],
    { concurrency: 'unbounded' },
  )

  return {
    items: RunningWork.of({
      threadId: input.threadId,
      runId: input.runId,
      since: input.since,
      now,
      processes,
      hostProcesses: host,
      backgroundJobs: background,
      runs,
    }),
    now,
  }
})

const hostProcessesEvery = Duration.seconds(15)

/**
 * What can change a thread's running work: a run of it or of its subagents changing state, and a tool call starting or
 * ending (the processes it spawns). Host processes announce nothing, so a slow tick still reads them.
 */
const workChanges = (client: KernelClient['Service'], threadId: string) =>
  Stream.mergeAll(
    [
      client.stream(runsWatch, { threadId, fromNow: true }).pipe(
        Stream.filter(entry => entry.event._tag === 'Lifecycle'),
        Stream.as(undefined),
        Stream.catch(() => Stream.empty),
      ),
      Stream.unwrap(Effect.map(threadStarts.reading(threadId), options => client.stream(agentEvents, { threadId }, options))).pipe(
        Stream.filter(isAgentProgress),
        Stream.filter(delivery => delivery.event._tag === 'ToolCalled' || delivery.event._tag === 'ToolFinished'),
        Stream.as(undefined),
        Stream.catch(() => Stream.empty),
      ),
      Stream.tick(hostProcessesEvery).pipe(Stream.drop(1)),
    ],
    { concurrency: 'unbounded' },
  )

export const workWatch = ([threadId, runId, since]: readonly [string, string, string]) => {
  const parsed = Number(since)
  const input: WorkRead = { threadId, runId, since: Number.isFinite(parsed) ? parsed : 0 }
  return Stream.unwrap(
    KernelClient.use(client => {
      const load = readWork(client, input).pipe(Effect.map(({ items, now }) => LiveWorkMessage.WorkLoaded({ items, now })))
      const refreshed = workChanges(client, threadId).pipe(
        Stream.debounce(Duration.millis(300)),
        Stream.mapEffect(() => load),
      )
      return Effect.succeed(Stream.concat(Stream.fromEffect(load), refreshed))
    }),
  ).pipe(Stream.catchCause(() => Stream.empty))
}

const isOpen = (step: Step) => step.status === 'running' || step.status === 'approval'

interface Wait {
  /** The running or parked call; none while the model works. */
  readonly step: Step | undefined
  readonly others: number
}

/**
 * What the turn waits for now (owner 2026-12-23: "what am i waiting for?"): the call parked on a person, else the
 * running call that started first, with how many run beside it; the model when no call runs. A call that ended is never
 * the answer.
 */
const waitOf = (turn: LiveWorkModel['turn']): Wait => {
  const open = turn.steps.filter(isOpen).toSorted((left, right) => left.startedAt - right.startedAt)
  const step = open.find(each => each.status === 'approval') ?? open[0]
  if (step !== undefined) return { step, others: open.length - 1 }
  return { step: undefined, others: 0 }
}

/** What the agent called its command when it said so ("Run the queue tests"): a script's first line names nothing. */
const Described = Schema.Struct({ description: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty()) })
const decodeDescribed = Schema.decodeUnknownOption(Described)
const describedOf = (step: Step | undefined): string | undefined =>
  step?.command === undefined ? undefined : Option.getOrUndefined(decodeDescribed(step.input))?.description

/** A call's steps with one of them changed: a step from another run or an unknown call changes nothing. */
const withStep = (steps: ReadonlyArray<Step>, callId: string, change: (step: Step) => Step) => steps.map(step => (step.callId === callId ? change(step) : step))

const styles = {
  stepTool: css.class({ flex: 'none', color: 'fg', fontWeight: 'medium' }),
  stepSummary: css.class({ flex: 1, minWidth: 0, color: 'fg-muted' }),
  /**
   * An icon has no baseline of its own: on the line's it would sit above the words and push the line down. A phone gives
   * its 44 px to the name of what the turn waits for: the call in the thread, opened, has the same button.
   */
  copy: css.class({ display: 'inline-flex', flex: 'none', alignSelf: 'center', phone: { display: 'none' } }),
  /** The thread panel marks the card while a Send now ends the wait for its command: the row then says so before it. */
  leaving: css.class({ display: 'none', flex: 'none', color: 'fg-muted', fontSize: 'xs', '[data-leaving] &': { display: 'inline' } }),
  /** On a phone the words "not waiting for" take the clock's room: beside both, the command's name was cut to a few letters. */
  clock: css.class({ '[data-phone] [data-leaving] &': { display: 'none' } }),
  failed: css.class({ flex: 'none', color: 'danger-ink', fontSize: 'xs', whiteSpace: 'nowrap' }),
  /** What the turn leaves goes quiet too. */
  left: css.class({ '[data-leaving] &': { color: 'fg-subtle', '& *': { color: 'fg-subtle' } } }),
  finished: css.class({ paddingInline: 1.5, paddingBlock: 0.5, color: 'fg-subtle', fontSize: 'xs' }),
  over: css.class({ color: 'fg-muted' }),
  more: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap' }),
  stepTime: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
}

/** One running thing: its sweeping name, its clock and the arrow to where it opens; no spinner. */
const workStyles = {
  row: css.class({ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, rowGap: 0.25, minWidth: 0 }),
  item: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    minHeight: '28px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _active: { backgroundColor: 'bg-active' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '&[data-work-kind="command"] [data-part="work-name"], &[data-work-kind="test"] [data-part="work-name"]': {
      fontFamily: 'mono',
    },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  /** One that opens nothing: the same line, with nothing to press. */
  still: css.class({ cursor: 'default', _hover: { backgroundColor: 'transparent', color: 'fg-muted' }, _active: { backgroundColor: 'transparent' } }),
  name: css.class({ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  time: css.class({ flex: 'none', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  icon: css.class({ flex: 'none', width: '12px', height: '12px', color: 'fg-subtle' }),
}

const stepDots = {
  running: statusDot.accent,
  approval: statusDot.warning,
  done: statusDot.success,
  failed: statusDot.danger,
  interrupted: statusDot.neutral,
} satisfies Record<Step['status'], string>

const LiveWorkDef = Html.component({ name: 'LiveWork', model: LiveWorkModel, message: LiveWorkMessage, events: IslandEvents })

/** How long a step took, or has run so far: that one in whole seconds, as the line above it counts the same call. */
const stepTime = (step: Step, now: number) =>
  step.endedAt === null ? TextKit.elapsed({ since: step.startedAt, now }) : `took ${TextKit.duration({ millis: step.endedAt - step.startedAt })}`

/** The Working row without its params read: a test places it with `Placed`. */
export const LiveWorkNoDeps = LiveWorkDef.make({
  init: $ =>
    $.set({
      threadId: '',
      runId: '',
      panel: '',
      mode: 'composer',
      workingSince: 0,
      now: 0,
      turn: { runId: '', startedAt: 0, steps: [], ended: [] },
      work: [],
      working: false,
      stop: null,
    }).run(ReadPlace.make()),
  subscriptions: $ => {
    const composer = $.model.mode === 'composer'
    const running = $.model.runId !== ''
    const unnamed = $.model.turn.runId === $.model.runId ? $.model.turn.steps.find(step => isOpen(step) && step.input === undefined) : undefined
    return [
      $.model.threadId === '' || !composer ? false : Subscription.make('calls', [$.model.threadId] as const, watchCalls),
      running && composer ? Subscription.make('turn', [$.model.runId] as const, readTurn) : false,
      running && composer && $.model.threadId !== '' ? Subscription.make('history', [$.model.threadId, $.model.runId] as const, readHistory) : false,
      unnamed === undefined || !running || !composer || $.model.threadId === ''
        ? false
        : Subscription.make('named', [$.model.threadId, $.model.runId, unnamed.callId] as const, readNamed),
      running || !composer ? Subscription.make('tick', ticks) : false,
      $.model.threadId === '' || composer
        ? false
        : Subscription.make('work', [$.model.threadId, $.model.runId, String($.model.workingSince)] as const, workWatch),
    ]
  },
  update: {
    Placed: ($, { threadId, runId, panel, mode, workingSince }) =>
      $.evolve({
        threadId,
        runId,
        panel,
        // The row mounts again at every turn: the thread keeps whether its steps show.
        working: StripFold.mount('working', [{ panel, thread: threadId }]),
        ...(mode === undefined ? {} : { mode }),
        ...(workingSince === undefined ? {} : { workingSince }),
      }),
    TurnStarted: ($, { runId, startedAt }) =>
      $.evolve({
        turn: runId === $.model.turn.runId ? { ...$.model.turn, startedAt } : { runId, startedAt, steps: [], ended: [] },
        now: Math.max($.model.now, startedAt),
        workingSince: $.model.workingSince === 0 ? startedAt : $.model.workingSince,
      }),
    Called: ($, step) => {
      const turn = step.runId === $.model.turn.runId ? $.model.turn : { runId: step.runId, startedAt: step.at, steps: [], ended: [] }
      const known = turn.steps.find(each => each.callId === step.callId)
      const command = step.command === undefined ? {} : { command: step.command }
      const input = step.input === undefined ? {} : { input: step.input }
      // A call the journal named first carries its tool only: the live event's detail (the command, the file) fills it.
      if (known !== undefined)
        return known.input === undefined && step.input !== undefined
          ? $.evolve({ turn: { ...turn, steps: withStep(turn.steps, step.callId, each => ({ ...each, detail: step.detail, ...input, ...command })) } })
          : $
      const over = turn.ended.find(each => each.callId === step.callId)
      const next: Step = {
        callId: step.callId,
        tool: step.tool,
        detail: step.detail,
        ...input,
        ...command,
        startedAt: step.at,
        endedAt: over?.at ?? null,
        status: over?.status ?? 'running',
      }
      // A turn of hundreds of calls keeps its last 200 in the fold: the timeline holds them all.
      return $.evolve({ turn: { ...turn, steps: [...turn.steps, next].slice(-200) }, now: Math.max($.model.now, step.at) })
    },
    Finished: ($, { runId, callId, failed, interrupted, at }) => {
      if (runId !== $.model.turn.runId && runId !== $.model.runId) return $
      const turn = runId === $.model.turn.runId ? $.model.turn : { runId, startedAt: at, steps: [], ended: [] }
      const status: Step['status'] = interrupted === true ? 'interrupted' : failed ? 'failed' : 'done'
      if (!turn.steps.some(step => step.callId === callId))
        return $.evolve({ turn: { ...turn, ended: [...turn.ended.filter(each => each.callId !== callId), { callId, at, status }].slice(-200) } })
      // Several reads tell one end (live, the journal, the thread): the first to say so timed it.
      return $.evolve({ turn: { ...turn, steps: withStep(turn.steps, callId, step => (step.endedAt === null ? { ...step, endedAt: at, status } : step)) } })
    },
    Parked: ($, { runId, callId }) =>
      runId === $.model.turn.runId
        ? $.evolve({ turn: { ...$.model.turn, steps: withStep($.model.turn.steps, callId, step => ({ ...step, status: 'approval' })) } })
        : $,
    Ticked: ($, { now }) => $.evolve({ now }),
    WorkLoaded: ($, { items, now }) => $.evolve({ work: items, now: Math.max($.model.now, now) }),
    ToggledWorking: $ => {
      StripFold.press('working', [{ panel: $.model.panel, thread: $.model.threadId }], !$.model.working)
      return $.evolve({ working: !$.model.working })
    },
    PressedStop: $ => {
      const { runId, stop } = $.model
      if (runId === '' || (stop?.runId === runId && !stop.failed)) return $
      return $.evolve({ stop: { runId, failed: false } }).run(StopTurn.make({ runId }))
    },
    StopAnswered: ($, { runId, ok }) => (ok || $.model.stop?.runId !== runId ? $ : $.evolve({ stop: { runId, failed: true } })),
    PressedRuns: $ => $.emit(IslandEvents.OpenPanel({ kind: 'runs', params: {} })),
    PressedPanel: ($, { kind, params }) => $.emit(IslandEvents.OpenPanel({ kind, params })),
    PressedCommand: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command, input })),
  },
  view: (h, model) => {
    if (model.mode === 'live') return workRow(h, model)
    const turn = model.turn.runId === model.runId ? model.turn : undefined
    // A card with no tool call yet holds only its word: the composer's own seat says the turn runs.
    return h.div.attr('data-part', 'live-work').children(model.runId !== '' && (turn?.steps.length ?? 0) > 0 && workingView(h, model))
  },
})

/**
 * The long-running things the thread waits on, one button each: a still accent dot with its sweeping name (the running
 * mark, no spinner), its whole-second clock, and the arrow to what a press opens. Nothing when none runs.
 */
const workRow = (h: Html.H<typeof LiveWorkMessage.Type>, model: LiveWorkModel) => {
  if (model.work.length === 0) return h.span.attr('data-part', 'turn-work').attr('hidden', '')
  return h.span
    .class(workStyles.row)
    .attr('data-part', 'turn-work')
    .children(
      ...model.work.map(item => {
        const words = [
          h.span.class(classes(workStyles.name, textShimmer)).attr('data-part', 'work-name').attr('data-shimmer', '').children(item.name),
          h.span.class(workStyles.time).attr('data-part', 'work-time').children(RunningWork.elapsed(item, model.now)),
        ]
        const tip = item.detail === '' ? undefined : item.detail
        if (item.open === null)
          return h.span
            .key(item.id)
            .class(classes(workStyles.item, workStyles.still))
            .attr('data-work-item', item.id)
            .attr('data-work-kind', item.kind)
            .attr('data-tip', tip)
            .children(...words)

        return h.button
          .key(item.id)
          .attr('type', 'button')
          .class(workStyles.item)
          .attr('data-work-item', item.id)
          .attr('data-work-kind', item.kind)
          .attr('data-tip', tip)
          .attr('aria-label', `${item.name}, ${RunningWork.elapsed(item, model.now)}`)
          .on(
            'click',
            item.open._tag === 'Panel'
              ? LiveWorkMessage.PressedPanel({ kind: item.open.kind, params: item.open.params })
              : LiveWorkMessage.PressedCommand({ command: item.open.command, input: item.open.input }),
          )
          .children(...words, h.span.class(classes(stackIcons.external, workStyles.icon)).attr('aria-hidden', 'true'))
      }),
    )
}

/**
 * The Working row, first in Status: how long the turn runs, what it waits for now (a command in the code face, cut to one
 * line, whole on hover), Stop, and the fold. Unfolded: the calls that run, oldest first, then the finished ones, newest first, each saying it is over.
 */
const workingView = (h: Html.H<typeof LiveWorkMessage.Type>, model: LiveWorkModel) => {
  const steps = model.turn.steps
  const { step: current, others } = waitOf(model.turn)
  const described = describedOf(current)
  const line = current === undefined ? 'waiting for the model' : (described ?? lineOf(current.tool, summaryOf(current)))
  const tip = current?.command ?? line
  const since = model.workingSince > 0 ? model.workingSince : model.turn.startedAt
  const duration = since > 0 && model.now > 0 ? TextKit.elapsed({ since, now: model.now }) : ''
  const stop = model.stop?.runId === model.runId ? model.stop : null
  const stopping = stop !== null && !stop.failed
  const running = steps.filter(isOpen).toSorted((left, right) => left.startedAt - right.startedAt)
  const finished = steps.filter(step => !isOpen(step)).toSorted((left, right) => (right.endedAt ?? 0) - (left.endedAt ?? 0))
  const stepRow = (step: Step) => {
    const name = describedOf(step) ?? summaryOf(step)
    const over = !isOpen(step)
    return h.div
      .key(step.callId)
      .class(stackBanner.row)
      .attr('data-step', step.callId)
      .attr('data-status', step.status)
      .children(
        h.span.class(stepDots[step.status]).attr('aria-hidden', 'true'),
        h.span.class(srOnly).children(step.status),
        h.span.class(over ? classes(styles.stepTool, styles.over) : styles.stepTool).children(toolLabel(step.tool)),
        h.span
          .class(classes(styles.stepSummary, stackText))
          .attr('data-tip', step.command ?? name)
          .attr('data-tip-when', describedOf(step) === undefined ? 'cut' : undefined)
          .children(name),
        h.span.class(styles.stepTime).children(stepTime(step, model.now)),
        h.button
          .attr('type', 'button')
          .class(classes(stackBanner.action, phoneTargets))
          .attr('data-step-action', 'runs')
          .attr('aria-label', 'Open in Runs')
          .on('click', LiveWorkMessage.PressedRuns())
          .children('Open in Runs'),
      )
  }
  return h.div
    .key('working')
    .class(classes(stackCard, stackBanner.card))
    .attr('data-part', 'working')
    .attr('data-run', model.runId)
    .attr('data-dock-approval', current?.status === 'approval' ? '' : undefined)
    .children(
      h.div.class(stackRow.line).children(
        h.button
          .attr('type', 'button')
          .class(stackRow.toggle)
          .attr('data-part', 'working-toggle')
          .attr('aria-expanded', model.working ? 'true' : 'false')
          .attr('aria-label', model.working ? 'Fold the steps' : `Show the steps so far (${steps.length})`)
          .attr('data-tip', model.working ? 'Fold the steps' : 'Show the steps so far')
          .on('click', LiveWorkMessage.ToggledWorking())
          .children(h.span.class(stackIcons.chevron).attr('aria-hidden', 'true')),
        h.span
          .class(classes(stackBanner.mark, current?.status === 'approval' ? statusDot.warning : statusDot.accent))
          .attr('data-part', 'working-mark')
          .attr('aria-hidden', 'true'),
        h.span
          .class(stackRow.word)
          .attr('role', 'status')
          .attr('data-banner-title', '')
          .children(
            h.span
              .class(textShimmer)
              .attr('data-shimmer', '')
              .attr('data-part', 'working-word')
              .children(current?.status === 'approval' ? 'Waiting for your approval' : 'Working'),
          ),
        h.span.class(classes(stackRow.duration, styles.clock)).attr('data-part', 'working-duration').children(duration),
        current?.status === 'running' && h.span.class(styles.leaving).attr('data-part', 'working-leaving').children('not waiting for'),
        h.span
          .class(classes(stackRow.detail, stackText, styles.left))
          .attr('data-part', 'working-detail')
          .attr('data-tip', tip)
          .attr('data-tip-when', described === undefined ? 'cut' : undefined)
          .children(current?.command === undefined || described !== undefined ? line : CommandLines.inline(h, current.command)),
        current?.command !== undefined && h.span.class(styles.copy).children(CommandLines.copyButton(h, current.command)),
        others > 0 && h.span.class(styles.more).attr('data-part', 'working-more').children(`+${others} running`),
        stop?.failed === true &&
          h.span.class(styles.failed).attr('role', 'alert').attr('data-part', 'working-stop-failed').children('Not stopped. Press Stop again.'),
        h.button
          .attr('type', 'button')
          .class(stackBanner.button)
          .attr('data-live-action', 'stop')
          .attr('data-tip', 'Stop the turn at its next step')
          .attr('disabled', stopping ? '' : undefined)
          .on('click', LiveWorkMessage.PressedStop())
          .children(stopping ? 'Stopping…' : 'Stop'),
      ),
      model.working &&
        h.div
          .class(stackBanner.rows)
          .attr('data-part', 'working-steps')
          .children(
            ...running.map(stepRow),
            finished.length > 0 && h.div.key('finished').class(styles.finished).attr('data-part', 'working-finished').children(`Finished · ${finished.length}`),
            ...finished.map(stepRow),
          ),
    )
}

export const LiveWork = LiveWorkNoDeps.pipe(Component.provide([ReadPlace.layer, StopTurn.layer], { local: true }))

export default { component: LiveWork, events: IslandEvents } satisfies IslandModule
