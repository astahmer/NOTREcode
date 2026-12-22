import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { runsGet, runsWatch } from '@notrecode/runs/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { BandFolds } from '@notrecode/web-plugin/band-folds'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, srOnly } from '@notrecode/web-plugin/design'
import { CommandLines } from '@notrecode/web-plugin/command-line'
import { Format } from '@notrecode/web-plugin/format'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { stackBanner, stackCard, stackIcons, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { statusDot } from '@notrecode/web-plugin/status-dot'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { Clock, Duration, Effect, Option, Schema, Stream } from 'effect'
import { agentEvents, isAgentProgress } from '../contracts.ts'
import { RunningWork } from './running-work.ts'

/**
 * DSH's Working row above the composer, the top of its stack: while a turn runs, what it does now (the running tool call
 * or command, from `agent.events`), how long it has run, and Open in Runs; it unfolds into the steps so far. The first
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

export const LiveWorkMessage = UiSchema.TaggedEnum({
  /** The slot item's params: the thread and the turn that works now. */
  Placed: {
    threadId: Schema.String,
    runId: Schema.String,
    mode: Schema.optionalKey(Schema.Literals(['composer', 'live'])),
    workingSince: Schema.optionalKey(Schema.Number),
    panel: Schema.optionalKey(Schema.String),
    /** The fold the person left this row in, kept per panel and thread (`band-folds.ts`). */
    working: Schema.optionalKey(Schema.Boolean),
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
  PressedRuns: {},
  PressedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
  PressedCommand: { command: Schema.String, input: Schema.Record(Schema.String, Schema.String) },
})

const LiveWorkModel = Schema.Struct({
  threadId: Schema.String,
  /** The turn the panel placed this row for; `''` until the params are read. */
  runId: Schema.String,
  /** `live` is the timeline's turn live view under a Working line; `composer` is the Working card above the composer. */
  mode: Schema.Literals(['composer', 'live']),
  /** When the thread's current work started, the fallback start for a process with no recorded start of its own. */
  workingSince: Schema.Number,
  /** The page's last tick: the durations are measured from it, so the view reads no clock. */
  now: Schema.Number,
  /** The running turn as this page saw it: its start and the tool calls so far. */
  turn: Schema.Struct({ runId: Schema.String, startedAt: Schema.Number, steps: Schema.Array(Step) }),
  /** The long-running things the thread waits on, as its last read answered them. */
  work: Schema.Array(RunningWork.Item),
  /** The Working row is unfolded into its steps. */
  working: Schema.Boolean,
  /** The tab this row sits in: its fold is kept per panel and thread, so two panels of one thread fold apart. */
  panel: Schema.String,
})
type LiveWorkModel = typeof LiveWorkModel.Type

/** The item's params as the panel hands them over. */
export class ReadPlace extends Command.Service<ReadPlace>()('agent-loop/live-work/ReadPlace', { args: {}, success: LiveWorkMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const workingSince = Number(params.since ?? '')
      const threadId = params.threadId ?? ''
      const panel = params['panel'] ?? ''

      return () =>
        Effect.succeed(
          LiveWorkMessage.Placed({
            threadId,
            runId: params.runId ?? '',
            mode: params['turn'] === 'running' ? 'live' : 'composer',
            workingSince: Number.isFinite(workingSince) ? workingSince : 0,
            panel,
            working: BandFolds.kept({ panel, thread: threadId, band: 'working' }) ?? false,
          }),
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
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(agentEvents, { threadId })))).pipe(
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

/**
 * The calls the running turn made before this card was there to hear them, from its run journal (`runs.watch`, oldest
 * first, then live): a page opened, reloaded or reconnected mid-call showed "Thinking" for as long as that call ran
 * (owner 2026-12-11: minutes of a long shell command). A call already seen live changes nothing (`Called` keeps the
 * first), so the live events still bring each call's detail.
 */
const readJournal = ([runId]: readonly [string]) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { runId })))).pipe(
    Stream.map(entry => {
      const event = entry.event
      if (event._tag !== 'Progress') return null
      if (event.phase === 'started')
        return LiveWorkMessage.Called({ runId, callId: event.key, tool: event.label ?? '', detail: toolLabel(event.label ?? ''), at: entry.at })
      return LiveWorkMessage.Finished({ runId, callId: event.key, failed: event.phase === 'failed', at: entry.at })
    }),
    Stream.filter(message => message !== null),
    Stream.catch(() => Stream.empty),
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
      client.stream(agentEvents, { threadId }).pipe(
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

/** The call the turn is in now, else the last one it made; none before its first call. */
const currentStep = (steps: ReadonlyArray<Step>): Step | undefined =>
  steps.findLast(step => step.status === 'running' || step.status === 'approval') ?? steps.at(-1)

/** A call's steps with one of them changed: a step from another run or an unknown call changes nothing. */
const withStep = (steps: ReadonlyArray<Step>, callId: string, change: (step: Step) => Step) => steps.map(step => (step.callId === callId ? change(step) : step))

const styles = {
  stepTool: css.class({ flex: 'none', color: 'fg', fontWeight: 'medium' }),
  stepSummary: css.class({ flex: 1, minWidth: 0, color: 'fg-muted' }),
  stepTime: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
}

/** One running thing: its sweeping name, its clock and the arrow to where it opens; no spinner. */
const workStyles = {
  row: css.class({ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, rowGap: 0.25, minWidth: 0 }),
  inline: css.class({
    '&::before': { content: '"·"', marginRight: 0.5, color: 'fg-subtle' },
  }),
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

/** How long a step ran, or has run: a running step counts to the page's last tick. */
const stepTime = (step: Step, now: number) => TextKit.duration({ millis: (step.endedAt ?? now) - step.startedAt })

/** The Working row without its params read: a test places it with `Placed`. */
export const LiveWorkNoDeps = LiveWorkDef.make({
  init: $ =>
    $.set({
      threadId: '',
      runId: '',
      mode: 'composer',
      workingSince: 0,
      now: 0,
      turn: { runId: '', startedAt: 0, steps: [] },
      work: [],
      working: false,
      panel: '',
    }).run(ReadPlace.make()),
  subscriptions: $ => {
    const composer = $.model.mode === 'composer'
    const running = $.model.runId !== ''
    return [
      $.model.threadId === '' || !composer ? false : Subscription.make('calls', [$.model.threadId] as const, watchCalls),
      running && composer ? Subscription.make('turn', [$.model.runId] as const, readTurn) : false,
      running && composer ? Subscription.make('journal', [$.model.runId] as const, readJournal) : false,
      running || !composer ? Subscription.make('tick', ticks) : false,
      $.model.threadId === '' || composer
        ? false
        : Subscription.make('work', [$.model.threadId, $.model.runId, String($.model.workingSince)] as const, workWatch),
    ]
  },
  update: {
    Placed: ($, { threadId, runId, mode, workingSince, panel, working }) =>
      $.evolve({
        threadId,
        runId,
        ...(mode === undefined ? {} : { mode }),
        ...(workingSince === undefined ? {} : { workingSince }),
        ...(panel === undefined ? {} : { panel }),
        ...(working === undefined ? {} : { working }),
      }),
    TurnStarted: ($, { runId, startedAt }) =>
      $.evolve({
        turn: runId === $.model.turn.runId ? { ...$.model.turn, startedAt } : { runId, startedAt, steps: [] },
        now: Math.max($.model.now, startedAt),
        workingSince: $.model.workingSince === 0 ? startedAt : $.model.workingSince,
      }),
    Called: ($, step) => {
      const turn = step.runId === $.model.turn.runId ? $.model.turn : { runId: step.runId, startedAt: step.at, steps: [] }
      const known = turn.steps.find(each => each.callId === step.callId)
      const command = step.command === undefined ? {} : { command: step.command }
      const input = step.input === undefined ? {} : { input: step.input }
      // A call the journal named first carries its tool only: the live event's detail (the command, the file) fills it.
      if (known !== undefined)
        return known.input === undefined && step.input !== undefined
          ? $.evolve({ turn: { ...turn, steps: withStep(turn.steps, step.callId, each => ({ ...each, detail: step.detail, ...input, ...command })) } })
          : $
      const next: Step = {
        callId: step.callId,
        tool: step.tool,
        detail: step.detail,
        ...input,
        ...command,
        startedAt: step.at,
        endedAt: null,
        status: 'running',
      }
      // A turn of hundreds of calls keeps its last 200 in the fold: the timeline holds them all.
      return $.evolve({ turn: { ...turn, steps: [...turn.steps, next].slice(-200) }, now: Math.max($.model.now, step.at) })
    },
    Finished: ($, { runId, callId, failed, interrupted, at }) =>
      runId === $.model.turn.runId
        ? $.evolve({
            turn: {
              ...$.model.turn,
              steps: withStep($.model.turn.steps, callId, step => ({
                ...step,
                endedAt: at,
                status: interrupted === true ? 'interrupted' : failed ? 'failed' : 'done',
              })),
            },
          })
        : $,
    Parked: ($, { runId, callId }) =>
      runId === $.model.turn.runId
        ? $.evolve({ turn: { ...$.model.turn, steps: withStep($.model.turn.steps, callId, step => ({ ...step, status: 'approval' })) } })
        : $,
    Ticked: ($, { now }) => $.evolve({ now }),
    WorkLoaded: ($, { items, now }) => $.evolve({ work: items, now: Math.max($.model.now, now) }),
    // The person's fold is kept, not just drawn: the row is mounted again at every turn (owner 2026-12-22).
    ToggledWorking: $ => {
      const working = !$.model.working
      BandFolds.keep({ panel: $.model.panel, thread: $.model.threadId, band: 'working' }, working)
      return $.evolve({ working })
    },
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
    .class(classes(workStyles.row, workStyles.inline))
    .attr('data-part', 'turn-work')
    .children(
      ...model.work.map(item =>
        h.button
          .key(item.id)
          .attr('type', 'button')
          .class(workStyles.item)
          .attr('data-work-item', item.id)
          .attr('data-work-kind', item.kind)
          .attr('data-tip', item.detail === '' ? undefined : item.detail)
          .attr('aria-label', `${item.name}, ${RunningWork.elapsed(item, model.now)}`)
          .on(
            'click',
            item.open._tag === 'Panel'
              ? LiveWorkMessage.PressedPanel({ kind: item.open.kind, params: item.open.params })
              : LiveWorkMessage.PressedCommand({ command: item.open.command, input: item.open.input }),
          )
          .children(
            h.span.class(classes(workStyles.name, textShimmer)).attr('data-part', 'work-name').attr('data-shimmer', '').children(item.name),
            h.span.class(workStyles.time).attr('data-part', 'work-time').children(RunningWork.elapsed(item, model.now)),
            h.span.class(classes(stackIcons.external, workStyles.icon)).attr('aria-hidden', 'true'),
          ),
      ),
    )
}

/**
 * DSH's Working row: the fold, its sweeping word, what the turn does now (mono, cut to one line, whole on hover), how long the
 * turn has worked, and Open in Runs. Unfolded, the calls so far, each with its mark and time.
 */
const workingView = (h: Html.H<typeof LiveWorkMessage.Type>, model: LiveWorkModel) => {
  const turn = model.turn.runId === model.runId ? model.turn : undefined
  const steps = turn?.steps ?? []
  const current = currentStep(steps)
  const currentSummary = current === undefined ? '' : summaryOf(current)
  const currentLine = current === undefined ? '' : lineOf(current.tool, currentSummary)
  const currentTip = current === undefined ? '' : (current.command ?? currentLine)
  // The turn's time, never the running call's.
  const since = turn?.startedAt ?? 0
  const duration = since > 0 && model.now > 0 ? TextKit.elapsed({ since, now: model.now }) : ''
  return h.div
    .key('working')
    .class(classes(stackCard, stackBanner.card))
    .attr('data-part', 'working')
    .attr('data-run', model.runId)
    .attr('data-dock-approval', current?.status === 'approval' ? '' : undefined)
    .children(
      h.div.class(classes(stackRow.line, phoneTargets)).children(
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
          .class(stackRow.word)
          .attr('role', 'status')
          .attr('data-banner-title', '')
          .children(h.span.class(textShimmer).attr('data-shimmer', '').children('Working')),
        h.span
          .class(classes(stackRow.detail, stackText))
          .attr('data-part', 'working-detail')
          .attr('data-tip', currentTip === '' ? undefined : currentTip)
          .attr('data-tip-when', 'cut')
          .children(current?.command === undefined ? currentLine : CommandLines.inline(h, current.command)),
        current?.command !== undefined && CommandLines.copyButton(h, current.command),
        h.span.class(stackRow.duration).attr('data-part', 'working-duration').children(duration),
        h.button
          .attr('type', 'button')
          .class(stackRow.open)
          .attr('data-live-action', 'runs')
          .attr('aria-label', 'Open in Runs')
          .on('click', LiveWorkMessage.PressedRuns())
          .children(h.span.class(stackRow.openWords).children('Open in Runs'), h.span.class(stackIcons.external).attr('aria-hidden', 'true')),
      ),
      model.working &&
        h.div
          .class(stackBanner.rows)
          .attr('data-part', 'working-steps')
          .children(
            ...steps.map(step =>
              h.div
                .key(step.callId)
                .class(stackBanner.row)
                .attr('data-step', step.callId)
                .attr('data-status', step.status)
                .children(
                  h.span.class(stepDots[step.status]).attr('aria-hidden', 'true'),
                  h.span.class(srOnly).children(step.status),
                  h.span.class(styles.stepTool).children(toolLabel(step.tool)),
                  h.span.class(classes(styles.stepSummary, stackText)).attr('data-tip', summaryOf(step)).attr('data-tip-when', 'cut').children(summaryOf(step)),
                  h.span.class(styles.stepTime).children(stepTime(step, model.now)),
                  h.button
                    .attr('type', 'button')
                    .class(classes(stackBanner.action, phoneTargets))
                    .attr('data-step-action', 'runs')
                    .attr('aria-label', 'Open in Runs')
                    .on('click', LiveWorkMessage.PressedRuns())
                    .children('Open in Runs'),
                ),
            ),
          ),
    )
}

export const LiveWork = LiveWorkNoDeps.pipe(Component.provide([ReadPlace.layer], { local: true }))

export default { component: LiveWork, events: IslandEvents } satisfies IslandModule
