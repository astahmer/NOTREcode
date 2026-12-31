import type { StepAction, TriggerAction } from '@notrecode/runtime-contracts/trigger-spec'
import { Participants, CurrentInvocation, type Invocation, localParticipant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { cliTurnsOf, routeMovedSince } from './cli-turns.ts'
import { runsKinds, runsSignal, runsStart } from '@notrecode/runs/contracts'
import { type MessagePart, messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { Clock, Effect, Match, Option, Schema, type Scope } from 'effect'
import { type Fire, type SourceEvent, type Trigger, triggersAdmit, triggersWakeWords, triggersCheck, wakeOf, wakeThreadOf, type Writable } from './contracts.ts'
import type { Store } from './store.ts'
import { type Json, Template } from './template.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** The same trigger, whose wake also says that what it waits for will not come. */
const toldItEnded = (trigger: Trigger): Trigger =>
  trigger.action._tag === 'Wake'
    ? {
        ...trigger,
        action: {
          ...trigger.action,
          message: `This wait ended without the event it was set for, and nothing more will come: {{shown.event.summary}}\n\nThe wait was set with this message:\n${trigger.action.message ?? '{{shown.name}}'}`,
        },
      }
    : trigger

/** How many trigger hops one outside event may cause (a trigger whose action feeds another trigger's source). */
export const defaultMaxDepth = 3

type FireMode = 'live' | 'test' | 'dryRun'

type Acting = Pick<Trigger, 'id' | 'creator' | 'createdBy'>

/** Whom a trigger acts as when it fires. */
export class TriggerIdentity {
  /** Who created it. A record that holds only an id is a person's for `local` alone: any other follows the approval mode. */
  static readonly creator = ({ creator, createdBy }: Pick<Trigger, 'creator' | 'createdBy'>): Participant =>
    creator ?? { id: createdBy, kind: createdBy === localParticipant.id ? localParticipant.kind : 'agent' }

  /** Its own automation identity, on behalf of whoever created it. */
  static readonly participant = (trigger: Acting): Participant => ({
    id: `trigger:${trigger.id}`,
    kind: 'automation',
    onBehalfOf: TriggerIdentity.creator(trigger),
  })

  /** The invocation one fire's action runs with: that identity, in the thread its action wakes. */
  static readonly invocation = (trigger: Acting, fire: { readonly id: string; readonly thread: string | null }): Invocation => ({
    participant: TriggerIdentity.participant(trigger),
    scope: fire.thread === null ? {} : { thread: fire.thread },
    correlationId: `trigger:${trigger.id}:${fire.id}`,
  })
}

const AgentRunOutput = Schema.Struct({ runId: Schema.String, started: Schema.Boolean, state: Schema.String, messageId: Schema.optionalKey(Schema.String) })
const decodeAgentRun = Schema.decodeUnknownEffect(AgentRunOutput)
const decodeQueue = Schema.decodeUnknownEffect(Schema.Struct({ queued: Schema.Struct({ id: Schema.String }) }))
const toJson = Schema.decodeUnknownEffect(Schema.Json)
const ThreadRoute = Schema.Struct({
  route: Schema.NullOr(Schema.Struct({ model: Schema.String, account: Schema.NullOr(Schema.String), effort: Schema.NullOr(Schema.String) })),
})
const decodeThreadRoute = Schema.decodeUnknownEffect(ThreadRoute)
const ResolvedSetting = Schema.Struct({ value: Schema.Json, source: Schema.String })
const decodeResolvedSetting = Schema.decodeUnknownEffect(ResolvedSetting)
const isString = Schema.is(Schema.String)

const cliKind = (agent: string) => `agent.external.${agent}`

/**
 * A wake runs on the provider it names (2026-12-28). When the thread's saved route names another CLI, the wake keeps the
 * CLI its last turn ran on, with that turn's model, unless the route was changed since that turn started (or it cannot be
 * proven that nobody did). Otherwise the route decides and the wake says which provider it ran on. The first CLI the
 * wake was armed on is a snapshot (2026-12-23): this rule reads the thread's turns and route history at the fire instead.
 */
const onThreadRuntime = Effect.fn('trigger wake runtime')(
  function* (wake: Extract<StepAction, { _tag: 'Wake' }>) {
    const unrouted = { wake, line: undefined }
    if (wake.agent === undefined || wake.model !== undefined) return unrouted
    const kernel = yield* Kernel
    const kinds = new Set((yield* kernel.invoke(runsKinds, {})).map(kind => kind.kind))
    if (!kinds.has(cliKind(wake.agent))) return unrouted
    const { route } = yield* kernel.invokeEncoded('agent.threadRoute', { threadId: wake.threadId }).pipe(Effect.flatMap(decodeThreadRoute))
    const [namespace, ...rest] = route?.model.split('/') ?? []
    if (namespace === undefined || rest.length === 0 || namespace === wake.agent || !kinds.has(cliKind(namespace))) return unrouted
    // The named CLI kept its turn: that turn's model is the one it runs, unless the route moved since that turn started.
    const turn = (yield* cliTurnsOf(wake.threadId)).last
    if (turn !== undefined && turn.runtime === wake.agent && turn.model !== null && (yield* routeMovedSince(wake.threadId, turn.createdAt)) === 'unmoved')
      return { wake: { ...wake, model: turn.model }, line: undefined }
    const { agent: _stale, ...unnamed } = wake

    return { wake: unnamed, line: `This wake named ${wake.agent}. It runs on ${namespace}, the provider saved for this thread.` }
  },
  (effect, wake) => Effect.orElseSucceed(effect, () => ({ wake, line: undefined })),
)

/**
 * A fresh run's thread inherits the woken thread's agent and route, field by field: whatever the wake names wins and
 * the rest is copied, so a wake naming no agent or model neither refuses the fresh thread nor switches its agent. It is
 * started below the woken thread, so it asks a person what that one asks.
 */
const openFreshThread = Effect.fn('trigger fresh thread')(function* (name: string, wake: Extract<StepAction, { _tag: 'Wake' }>) {
  const kernel = yield* Kernel
  const opened = yield* kernel.invoke(threadsCreate, { title: `Scheduled run of ${name}`.slice(0, 120), parent: wake.threadId })
  if (wake.agent === undefined) {
    const carried = yield* kernel.invokeEncoded('config.resolve', { key: 'agent-loop.agent', threadId: wake.threadId }).pipe(
      Effect.flatMap(decodeResolvedSetting),
      Effect.map(setting => (setting.source === 'thread' && isString(setting.value) && setting.value !== '' ? setting.value : undefined)),
      Effect.option,
    )
    const agent = Option.getOrUndefined(carried)
    if (agent !== undefined)
      yield* Participants.asPartOf('triggers')(
        kernel.invokeEncoded('config.set', { key: 'agent-loop.agent', value: agent, scope: 'thread', thread: opened.id }),
      ).pipe(Effect.ignore)
  }
  if (wake.model === undefined) {
    const carried = yield* kernel.invokeEncoded('agent.threadRoute', { threadId: wake.threadId }).pipe(Effect.flatMap(decodeThreadRoute), Effect.option)
    const route = Option.getOrUndefined(carried)?.route ?? null
    if (route !== null) yield* kernel.invokeEncoded('agent.threadRoute', { threadId: opened.id, route }).pipe(Effect.ignore)
  }

  return opened.id
})
const PublishedEvent = Schema.Struct({ seq: Schema.Number, at: Schema.Number, source: Schema.String })
const decodePublished = Schema.decodeUnknownOption(PublishedEvent)

const ErrorDetail = Schema.Struct({
  _tag: Schema.String,
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  refusal: Schema.optionalKey(Schema.String),
})
const decodeErrorDetail = Schema.decodeUnknownOption(ErrorDetail)

/** An operation's own error, as the kernel hands it back from an encoded call. */
const decodeOperationFailed = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.Literal('OperationFailed'), error: ErrorDetail }))

/** A tagged error's own detail, unwrapped from the kernel's `OperationFailed` when it crossed an encoded call. */
const errorDetail = (error: unknown) =>
  Option.orElse(
    Option.map(decodeOperationFailed(error), failed => failed.error),
    () => decodeErrorDetail(error),
  )

/** A tagged error's tag and its human fields (message, reason, hint), so the history says what to do next. */
const describe = (error: unknown): string =>
  Option.match(errorDetail(error), {
    onNone: () => (error instanceof Error ? error.message : String(error)),
    onSome: detail => {
      const text = [detail.message, detail.reason, detail.hint].filter(part => part !== undefined).join(' ')
      return `${detail._tag}${text === '' ? '' : `: ${text}`}`
    },
  })

/** Only typed configuration refusals stop a wake. Unknown failures keep the delivery backoff. */
const permanentTurnErrors = new Set(['AgentNotFound', 'AgentModelMissing', 'TurnRouteMissing', 'TurnRouteLost'])
const permanentRefusal = (error: unknown) =>
  Option.filter(errorDetail(error), detail => permanentTurnErrors.has(detail._tag) || (detail._tag === 'AgentLoopFailure' && detail.refusal === 'saved-agent'))

/** A step of a `Steps` action whose earlier attempt already finished it, so this attempt does not run it again. */
type SkippedStep = { readonly step: number; readonly attempt: number }

/** What a `Steps` action produced, and the steps it skipped because an earlier attempt of the firing ran them. */
type StepOutcome = { readonly result: Json; readonly skipped: ReadonlyArray<SkippedStep> }

/** The step journal of one firing: what its earlier attempt finished, and where this attempt records its own steps. */
interface StepJournal {
  readonly pause: (() => void) | undefined
  /** The attempt this fire makes: 1 for a first fire, n+1 for the retry of a firing that failed n attempts. */
  readonly attempt: number
  /** Steps a previous attempt finished, by index. Only a success is reused; a failure runs again. */
  readonly done: ReadonlyMap<number, { readonly output: Json; readonly attempt: number }>
  readonly record: (step: { readonly index: number; readonly outcome: 'succeeded' | 'failed'; readonly output: Json }) => Effect.Effect<void>
}

/** Why a fire did not run some of its steps: they finished in an earlier attempt of the same firing. */
const skippedReason = (why: string, skipped: ReadonlyArray<SkippedStep>): string =>
  skipped.length === 0 ? why : `${why}; ${skipped.map(entry => `step ${entry.step} skipped (done in attempt ${entry.attempt})`).join('; ')}`

export interface Pipeline {
  readonly handle: (input: {
    readonly trigger: Trigger
    readonly event: SourceEvent
    readonly mode: FireMode
  }) => Effect.Effect<Option.Option<Fire>, never, Kernel>
  /** Switches off a trigger nothing can fire any more, and tells the thread it never woke. `event.summary` says why. */
  readonly end: (trigger: Trigger, event: SourceEvent) => Effect.Effect<void, never, Kernel>
}

/**
 * The one path every event takes, whatever its source: filter → loop check → dedup key → rate limit → action, each
 * decision recorded with its reason. A filtered event is not history (a busy thread would flood it); everything else is.
 */
export const makePipeline = (options: {
  readonly store: Store
  readonly publish: (fire: Fire) => Effect.Effect<void>
  readonly disabled: (trigger: Trigger) => Effect.Effect<void>
  readonly scope: Scope.Scope
  readonly maxDepth: number
  readonly quietMillis: number
}): Pipeline => {
  const store = options.store

  /** One action of a fire that is not `Steps`: the effect that runs for it. */
  const actStep = (trigger: Trigger, action: StepAction, context: Json, produced: (subject: string) => Effect.Effect<void>, pause?: () => void) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      return yield* Match.valueTags(action, {
        Wake: armed =>
          Effect.gen(function* () {
            const routed = yield* onThreadRuntime(armed)
            const wake: Extract<StepAction, { _tag: 'Wake' }> = routed.wake
            // Everyone who reads the thread reads what the trigger writes there by itself; a message its author wrote stays theirs.
            const shown = yield* kernel.invoke(triggersWakeWords, {
              triggerId: trigger.id,
              name: trigger.name,
              event: Template.fieldOf(context, 'event'),
            })
            const requested = Template.renderText(wake.message ?? 'Woken by trigger "{{shown.name}}": {{shown.event.summary}}', {
              ...Template.objectOf(context),
              shown,
            })
            if (wake.queue) {
              const clientId = Template.renderText('trigger:{{fire.id}}', context)
              // agent.queue.add answers once the row is stored; an idle thread sends it right after, a busy one on its next turn.
              const delivery = yield* kernel
                .invokeEncoded('agent.queue.add', { threadId: wake.threadId, text: requested, clientId })
                .pipe(Effect.flatMap(decodeQueue))

              return { queued: delivery.queued.id } satisfies Json
            }
            // A scheduled event names the instant it fired for: the prompt says which day it is, so yesterday's output never reads as today's.
            const due = Template.fieldOf(Template.fieldOf(Template.fieldOf(context, 'event'), 'data'), 'due')
            const dated = typeof due === 'number' ? `${requested}\n\nScheduled run date: ${new Date(due).toISOString()}` : requested
            const text = routed.line === undefined ? dated : `${dated}\n\n${routed.line}`
            // `fresh` starts the run in a thread of its own, so the previous runs' output stays out of its context.
            const fresh = wake.context === 'fresh'
            const threadId = fresh ? yield* openFreshThread(shown.name, wake) : wake.threadId
            const previous: ReadonlyArray<MessagePart> = fresh
              ? [{ _tag: 'Extension', kind: 'trigger.previousRun', data: { threadId: wake.threadId, triggerId: trigger.id, trigger: shown.name } }]
              : []
            const parts = (retryFire?: string): ReadonlyArray<MessagePart> => [
              { _tag: 'Text', text },
              ...previous,
              {
                _tag: 'Extension',
                kind: 'trigger.fire',
                data: {
                  ...(retryFire === undefined ? {} : { retryFire }),
                  triggerId: trigger.id,
                  trigger: shown.name,
                  fire: Template.render('{{fire}}', context),
                  event: shown.event,
                },
              },
            ]
            // What the action names, else the thread's agent and route (owner 2026-12-15: both stick to the thread).
            const agent = wake.agent
            const model = wake.model
            // agent.run posts the wake only once the turn starts or joins one, so a refused turn posts the wake itself,
            // with the refusal last, once per fire: nothing it was told to say is lost.
            const started = yield* kernel.invokeEncoded('agent.run', Template.present({ threadId, agent, model, message: { parts: parts() } })).pipe(
              Effect.flatMap(decodeAgentRun),
              Effect.catch(error =>
                Effect.gen(function* () {
                  const refused = permanentRefusal(error)
                  if (pause === undefined || Option.isNone(refused)) return yield* Effect.fail(error)
                  const { message, reason, hint = '' } = refused.value
                  const fire = Template.renderText('{{fire.id}}', context)
                  yield* kernel.invoke(messagesSend, {
                    thread: threadId,
                    once: `trigger-not-started:${trigger.id}:${fire}`,
                    parts: [
                      ...parts(fire),
                      {
                        _tag: 'Text',
                        text: `Not started: ${message ?? reason ?? 'This wake needs attention'}. ${hint} Wake paused. Fix the issue, then choose Retry.`,
                      },
                    ],
                  })

                  pause()
                  return yield* Effect.fail(error)
                }),
              ),
            )
            if (started.messageId !== undefined) yield* produced(`message:${started.messageId}`)
            yield* produced(`run:${started.runId}`)

            return { messageId: started.messageId ?? null, runId: started.runId, started: started.started, agent: agent ?? null } satisfies Json
          }),
        StartRun: start =>
          Effect.gen(function* () {
            // The run is driven in the background; the fire records its id at once (runs.start is idempotent on it).
            const runId = WallClock.randomId()
            const input = Template.render(start.input, context)
            const invocation = yield* CurrentInvocation
            yield* produced(`run:${runId}`)
            const thread: Writable<Pick<typeof runsStart.input.Type, 'threadId'>> = {}
            if (start.threadId !== undefined) thread.threadId = Template.renderText(start.threadId, context)
            yield* Effect.forkIn(
              kernel.invoke(runsStart, { kind: start.kind, input, runId, ...thread }).pipe(
                withInvocation(invocation),
                Effect.catchCause(cause =>
                  Effect.logWarning(`trigger ${trigger.id} started run ${runId}, which failed to drive; inspect it with runs.get`, cause),
                ),
              ),
              options.scope,
            )

            return { runId, kind: start.kind } satisfies Json
          }),
        Invoke: invoke =>
          Effect.gen(function* () {
            const output = yield* kernel.invokeEncoded(invoke.operation, Template.render(invoke.input, context))
            const published = decodePublished(output)
            if (Option.isSome(published)) yield* produced(`event:${published.value.at}:${published.value.seq}`)

            return Template.bounded(yield* toJson(output))
          }),
        Signal: signal =>
          Effect.gen(function* () {
            const data = signal.data === undefined ? undefined : Template.render(signal.data, context)
            const runId = signal.runId === undefined ? undefined : Template.renderText(signal.runId, context)
            const target: Writable<Pick<typeof runsSignal.input.Type, 'runId' | 'data'>> = {}
            if (runId !== undefined) target.runId = runId
            if (data !== undefined) target.data = data
            const result = yield* kernel.invoke(runsSignal, { event: Template.renderText(signal.event, context), ...target })

            return { delivered: result.delivered.map(entry => ({ runId: entry.runId, recorded: entry.recorded, state: entry.state })) } satisfies Json
          }),
      })
    })

  /**
   * What one action of a fire fails with: a step's own failures (`actStep` declares them, so none is erased to
   * `unknown`), or the sentence the `Steps` branch stops on — that sentence is the fire's reason verbatim.
   */
  type StepFailure = Effect.Error<ReturnType<typeof actStep>> | string

  /**
   * One action of a fire. `Steps` runs its steps in order within that fire: each step sees the earlier outputs as
   * `{{steps.<n>.<field>}}` (0-based), and a failing step names itself and what already ran. Each step's outcome is
   * journaled per firing, so the retry of a failed firing skips the steps that succeeded and resumes at the first
   * unfinished one, reusing their recorded outputs.
   */
  const act = (
    trigger: Trigger,
    action: TriggerAction,
    context: Json,
    produced: (subject: string) => Effect.Effect<void>,
    journal: StepJournal,
  ): Effect.Effect<StepOutcome, StepFailure, Kernel> =>
    action._tag !== 'Steps'
      ? Effect.map(actStep(trigger, action, context, produced, journal.pause), result => ({ result, skipped: [] }))
      : Effect.gen(function* () {
          const outputs: Array<Json> = []
          const skipped: Array<SkippedStep> = []
          // Steps run in order: each one sees the earlier outputs, so they cannot be batched.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
          for (const [index, step] of action.steps.entries()) {
            const finished = journal.done.get(index)
            if (finished !== undefined) {
              // A step an earlier attempt succeeded is not run again: its recorded output feeds the steps after it.
              outputs.push(finished.output)
              skipped.push({ step: index + 1, attempt: finished.attempt })
              continue
            }
            const output = yield* actStep(trigger, step, { ...Template.objectOf(context), steps: outputs }, produced, journal.pause).pipe(
              Effect.tap(result => journal.record({ index, outcome: 'succeeded', output: result })),
              Effect.tapError(() => journal.record({ index, outcome: 'failed', output: null })),
              Effect.catch(error =>
                Effect.fail(
                  `step ${index + 1} (${step._tag}) failed: ${describe(error)}; ${index === 0 ? 'nothing ran before it' : `step ${index} already ran`}`,
                ),
              ),
            )
            outputs.push(output)
          }

          return {
            result: (skipped.length === 0 ? { steps: outputs } : { steps: outputs, skipped }) satisfies Json,
            skipped,
          }
        })

  // A checkpoint only moves the position and leaves no span: `goal.turns` sends one for every run event of every thread,
  // 7,772 in 15 minutes on the owner's server (2026-12-24), about 8% of all trace rows written then.
  const handle: Pipeline['handle'] = input => (input.event.checkpoint === true ? Effect.succeedNone : handleEvent(input))

  const handleEvent: Pipeline['handle'] = input =>
    Effect.gen(function* () {
      const { event, mode } = input
      const at = yield* Clock.currentTimeMillis
      const candidate = WallClock.randomId()
      const eventJson: Json = { key: event.key, subject: event.subject, summary: event.summary, data: event.data }
      const contextOf = (fireId: string): Json => ({ event: eventJson, trigger: { id: trigger.id, name: trigger.name }, fire: { id: fireId, at } })
      const where = yield* Template.matchesAll(input.trigger.where, eventJson, at)
      const ended = !where.ok && mode === 'live' && input.trigger.once && event.last === true
      if (!where.ok && mode === 'live' && !ended) return Option.none()
      // The filter drops the last event there will ever be: a thread that waits for another one is told so.
      const trigger = ended ? toldItEnded(input.trigger) : input.trigger
      const dedupKey = trigger.dedupKey === null ? event.key : Template.renderText(trigger.dedupKey, contextOf(candidate)) || null
      // A dedup key names one firing: when the fire holding it failed, this delivery is a retry of that firing, so it
      // keeps its id and journals into the same step records. A keyless fire is a firing of its own.
      const resumed = dedupKey === null ? Option.none() : yield* store.resumeFiring({ triggerId: trigger.id, dedupKey })
      const fireId = Option.match(resumed, { onNone: () => candidate, onSome: entry => entry.fireId })
      const attempt = Option.match(resumed, { onNone: () => 1, onSome: entry => entry.attempt })
      const context = contextOf(fireId)
      // A settle before the claim (loop, rate limit, dry run, skip, deduped) is a fire of its own: it must not write
      // over the failed firing a retry resumes, or the next delivery starts that firing from step 1 again. Only the
      // firing the claim takes over carries the resumed id.
      // A one-shot has a single event, tried again until it goes through: every try is that one firing, so a refusal that
      // repeats for an hour stays one row of history.
      const oneShot = trigger.once && mode === 'live'
      const base = {
        id: oneShot ? fireId : candidate,
        triggerId: trigger.id,
        triggerName: trigger.name,
        at,
        event: { ...event, data: Template.bounded(event.data) },
        result: null,
      }
      const settle = (fire: Fire) => Effect.as(Effect.andThen(store.settle(fire), options.publish(fire)), Option.some(fire))
      const kernel = yield* Kernel
      // Any other action was meant for the events the filter lets through, so it does not run: the trigger only ends.
      if (ended && trigger.action._tag !== 'Wake') {
        yield* options.disabled(trigger)
        yield* settle({
          ...base,
          outcome: 'skipped',
          reason: `${trigger.source.type}: ${event.summary}; the trigger ended: nothing more comes, and where skips this event (${where.failed})`,
          dedupKey: null,
          depth: 0,
        })

        // Settled for good: answered as a fire, a skipped one would be tried again.
        return Option.none()
      }

      // Loop protection: an event about something this trigger produced never fires it again, and a chain of triggers
      // feeding each other stops after `maxDepth` hops.
      const origin = event.subject === null ? Option.none() : yield* store.produced(event.subject)
      const depth = Option.match(origin, { onNone: () => 0, onSome: entry => entry.depth + 1 })
      if (Option.isSome(origin) && origin.value.trigger_id === trigger.id)
        return yield* settle({
          ...base,
          outcome: 'loop',
          reason: `${event.subject} came from this trigger's own fire; a trigger never fires on its own output`,
          dedupKey,
          depth,
        })
      if (depth > options.maxDepth)
        return yield* settle({
          ...base,
          outcome: 'loop',
          reason: `${depth} trigger hops (max ${options.maxDepth}); ${event.subject} came from trigger ${Option.getOrThrow(origin).trigger_id}`,
          dedupKey,
          depth,
        })

      // A template that reads a field the event does not carry would render empty and fail later, somewhere else (the
      // operation it fed, a missing thread id): refuse the fire here and name the paths the source sends. A dry run
      // renders nothing, so it reports what would happen instead of failing on the template.
      const unreadable = mode === 'dryRun' ? [] : Template.missingEventPaths([trigger.action, trigger.dedupKey], eventJson)
      if (unreadable.length > 0) {
        const described = yield* Effect.option(kernel.invoke(triggersCheck, { type: trigger.source.type, config: trigger.source.config }))
        const paths = Template.eventPathHint(Option.getOrNull(Option.map(described, check => check.eventData)))
        return yield* settle({
          ...base,
          outcome: 'failed',
          reason: `{{${unreadable[0]}}} is not in the ${trigger.source.type} event, which carries ${paths}`,
          dedupKey,
          depth,
        })
      }

      const recent = yield* store.firedSince(trigger.id, at - trigger.rateLimit.perSeconds * 1000)
      if (recent >= trigger.rateLimit.max)
        return yield* settle({
          ...base,
          outcome: 'rateLimited',
          reason: `rate limit ${trigger.rateLimit.max} per ${trigger.rateLimit.perSeconds}s reached (${recent} recent fires)`,
          dedupKey,
          depth,
        })

      const skippedBy = ended ? `the last event, which where skips: ${where.failed}` : `test fire; where would skip it: ${where.failed}`
      const why = `${trigger.source.type}: ${event.summary}${where.ok ? '' : ` (${skippedBy})`}`
      if (mode === 'dryRun') return yield* settle({ ...base, outcome: 'dryRun', reason: `would fire on ${why}`, dedupKey: null, depth })

      const wakeThread = wakeThreadOf(trigger.action)
      const invocation = TriggerIdentity.invocation(trigger, { id: fireId, thread: wakeThread })
      // Guards (budgets) refuse a fire before it spends anything; the refusal is history, not a failure.
      const wake: Writable<Pick<typeof triggersAdmit.input.Type, 'threadId'>> = {}
      if (wakeThread !== null) wake.threadId = wakeThread
      const admitted = yield* kernel
        .invoke(triggersAdmit, { triggerId: trigger.id, action: trigger.action._tag, ...wake })
        .pipe(withInvocation(invocation), Effect.result)
      if (admitted._tag === 'Failure' && (admitted.failure._tag === 'OperationDenied' || admitted.failure._tag === 'ApprovalRequired'))
        return yield* settle({ ...base, outcome: 'skipped', reason: `${why}; skipped: ${admitted.failure.reason}`, dedupKey: oneShot ? dedupKey : null, depth })

      const claimed = Option.isSome(resumed)
        ? yield* store.reclaim({ fireId, reason: why })
        : yield* store.begin({ ...base, id: fireId, outcome: 'firing', reason: why, dedupKey, depth })
      if (!claimed) {
        // The process stopped between the fire and the end of its one-shot: the fire counts, so the trigger ends here.
        if (oneShot && dedupKey !== null && (yield* store.hasFired({ triggerId: trigger.id, dedupKey }))) yield* options.disabled(trigger)

        return yield* settle({ ...base, id: candidate, outcome: 'deduped', reason: `dedup key ${dedupKey} already fired`, dedupKey: null, depth })
      }

      const previous = Option.isSome(resumed) ? yield* store.steps(fireId) : []
      let paused = false
      const journal: StepJournal = {
        pause:
          mode === 'live'
            ? () => {
                paused = true
              }
            : undefined,
        attempt,
        done: new Map(previous.flatMap(step => (step.outcome === 'succeeded' ? [[step.index, { output: step.output, attempt: step.attempt }] as const] : []))),
        // A step whose outcome could not be journaled is only run again by a retry: the fire goes on.
        record: step =>
          Effect.catch(store.recordStep({ fireId, index: step.index, outcome: step.outcome, attempt, output: step.output }), cause =>
            Effect.logWarning(`trigger ${trigger.id} could not journal step ${step.index + 1} of fire ${fireId}; a retry of it runs that step again`, cause),
          ),
      }
      const produced = (subject: string) => Effect.orDie(Effect.asVoid(store.recordProduced({ subject, triggerId: trigger.id, fireId, depth })))
      const outcome = yield* act(trigger, trigger.action, context, produced, journal).pipe(withInvocation(invocation), Effect.result)
      const fire: Fire =
        outcome._tag === 'Success'
          ? { ...base, id: fireId, outcome: 'fired', reason: skippedReason(why, outcome.success.skipped), dedupKey, depth, result: outcome.success.result }
          : {
              ...base,
              id: fireId,
              outcome: 'failed',
              reason: `${why}; the ${trigger.action._tag} action failed: ${describe(outcome.failure)}`,
              dedupKey,
              depth,
            }
      const settled = yield* settle(fire)
      if (fire.outcome === 'fired' && trigger.once && mode === 'live') yield* options.disabled(trigger)
      if (paused) yield* options.disabled(trigger)

      return settled
    }).pipe(
      Effect.withSpan('trigger fire', { attributes: { triggerId: input.trigger.id, source: input.trigger.source.type } }),
      Effect.catchCause(cause =>
        Effect.as(
          Effect.logWarning(`trigger ${input.trigger.id} could not record a fire; check the database, then triggers.fire it again`, cause),
          Option.none(),
        ),
      ),
    )

  /**
   * Tells the thread its wake is over. It waits for this one, so a turn starts as the wake itself would have started it; a
   * wait older than the quiet limit, or one a guard refuses, leaves a note instead: no turn starts for a thread long gone.
   * An archived thread is read-only and gets neither: the answer is what `triggers.history` says about it instead.
   */
  const tell = (trigger: Trigger, event: SourceEvent, at: number) =>
    Effect.gen(function* () {
      const wake = wakeOf(trigger.action)
      if (wake === undefined) return ''
      const kernel = yield* Kernel
      if ((yield* kernel.invoke(threadsGet, { thread: wake.threadId })).archivedAt !== null)
        return `. Its thread is archived, so it was not told: restore the thread (notre threads unarchive ${wake.threadId}), then arm a new wake there`
      const shown = yield* kernel.invoke(triggersWakeWords, {
        triggerId: trigger.id,
        name: trigger.name,
        event: { key: event.key, subject: event.subject, summary: event.summary, data: event.data },
      })
      const text = `Wake "${shown.name}" ended: ${Template.renderText('{{event.summary}}', { event: shown.event })}. Nothing will wake this thread for it any more; arm a new one if you still need it.`
      const note = kernel.invoke(messagesSend, {
        thread: wake.threadId,
        parts: [{ _tag: 'Text', text }],
        once: `trigger-ended:${trigger.id}:${trigger.createdAt}`,
      })
      if (at - trigger.createdAt >= options.quietMillis) return yield* Effect.as(note, '')
      yield* kernel.invoke(triggersAdmit, { triggerId: trigger.id, action: 'Wake', threadId: wake.threadId })
      const { context: _fresh, ...here } = wake
      const context = { event: { summary: text }, trigger: { id: trigger.id, name: trigger.name }, fire: { id: `ended:${trigger.id}`, at } } satisfies Json
      yield* actStep(trigger, { ...here, message: '{{event.summary}}' }, context, () => Effect.void).pipe(Effect.catch(() => note))

      return ''
    })

  const end: Pipeline['end'] = (known, event) =>
    Effect.gen(function* () {
      const stored = Option.getOrUndefined(yield* store.get(known.id))
      // Its one event went through and switched it off, or a person edited it meanwhile: that version has its own source.
      if (stored === undefined || !stored.trigger.enabled || stored.trigger.updatedAt !== known.updatedAt) return
      const trigger = stored.trigger
      const at = yield* Clock.currentTimeMillis
      const id = WallClock.randomId()
      const thread = wakeThreadOf(trigger.action)
      const invocation = TriggerIdentity.invocation(trigger, { id, thread })
      // Told before it is switched off: a crash in between says it twice, never not at all.
      const untold =
        trigger.fires === 0
          ? yield* tell(trigger, event, at).pipe(
              withInvocation(invocation),
              Effect.catchCause(cause =>
                Effect.as(Effect.logWarning(`trigger ${trigger.id} ended, and its thread could not be told; triggers.history says why it ended`, cause), ''),
              ),
            )
          : ''
      yield* options.disabled(trigger)
      const fire: Fire = {
        id,
        triggerId: trigger.id,
        triggerName: trigger.name,
        at,
        outcome: 'ended',
        reason: `${event.summary}${untold}`,
        dedupKey: null,
        event,
        result: null,
        depth: 0,
      }
      yield* store.settle(fire)
      yield* options.publish(fire)
    }).pipe(
      Effect.withSpan('trigger end', { attributes: { triggerId: known.id, source: known.source.type } }),
      Effect.catchCause(cause => Effect.logWarning(`trigger ${known.id} could not be ended; switch it off with triggers.disable`, cause)),
    )

  return { handle, end }
}
