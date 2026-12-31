import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { contribute } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import { Participants, CurrentInvocation, callerIsPerson, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsUnserved } from '@notrecode/models/contracts/serving'
import { RoutePick } from '@notrecode/runtime-contracts/route-pick'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { runsGet, runsList, runsStart, type RunSummary } from '@notrecode/runs/contracts'
import { continuedElsewhere } from '@notrecode/runs/continued-elsewhere'
import { messagesList, messagesSend, threadsGet } from '@notrecode/threads/contracts'
import type { Message } from '@notrecode/threads/follow-contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Data, Effect, Option, Schema } from 'effect'
import {
  agentCliFallback,
  AgentLoopFailure,
  AgentModelMissing,
  AgentRunNotFound,
  agentRun,
  agentsList,
  NothingToRun,
  nothingToRunHint,
  type ThreadModelRoute,
  TurnRouteLost,
  TurnRouteMissing,
  turnRunKind,
} from '../contracts.ts'
import { Conversation } from '../history.ts'
import { liveGoalRounds } from '../goal-rounds.ts'
import { publishLostRoute } from '../notification.ts'
import { AgentPresets } from '../presets.ts'
import type { ResolvedAgent } from '../settings.ts'
import { RanRoute } from '../ran-route.ts'
import { fallbackCovers, harnessMove, routeLoss } from '../route-loss.ts'
import { nextTurnOf } from '../last-turn.ts'
import { FollowsTurn, TurnMessages } from '../turn-messages.ts'
import { ThreadSettings } from '../thread-settings.ts'
import { hasPending, TurnInput, TurnOutput } from '../turn.ts'
import { forkTurn } from '../turn-fork.ts'
import { activeStates, runErrorTags, runsFailure } from './run-common.ts'
import type { AgentLoopSources, ContributionDomain } from './sources.ts'

/** A value with its optional `parentRunId` added only when the caller named one. */
const withParent = <T extends object>(base: T, parentRunId: string | undefined): T & { parentRunId?: string } =>
  parentRunId === undefined ? base : { ...base, parentRunId }

type MutableRunStart = { -readonly [Key in keyof typeof runsStart.input.Type]: (typeof runsStart.input.Type)[Key] }

const decodeTurnInput = Schema.decodeUnknownEffect(Schema.toCodecJson(TurnInput))
const decodeTurnOutput = Schema.decodeUnknownEffect(Schema.toCodecJson(TurnOutput))

/**
 * A thread with nothing picked keeps what its first native turn ran on as its own `agent-loop.modelRoute`, so a later
 * wake (a notice, a plan round, a trigger) runs on it instead of being refused. A bare model is kept as a route with no
 * account or effort of its own, so the thread's reasoning effort and account routing still apply. Best effort: without
 * the config plugin the turn still runs, the thread just keeps nothing.
 */
/**
 * Owner 2026-12-15 (sticky agent): an agent a turn is explicitly started on becomes the thread's `agent-loop.agent`, so a
 * goal round, the queue or a wake runs it without copying the last turn's. Best effort, as `keepChoice`.
 */
const keepAgent = (threadId: string, agent: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* Participants.asPartOf('agent-loop')(kernel.invokeEncoded('config.set', { key: 'agent-loop.agent', value: agent, scope: 'thread', thread: threadId }))
  }).pipe(Effect.catchCause(cause => Effect.logDebug(`thread ${threadId} did not keep its agent`, cause)))

const keepChoice = (threadId: string, route: ThreadModelRoute) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* Participants.asPartOf('agent-loop')(
      kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: threadId }),
    )
  }).pipe(Effect.catchCause(cause => Effect.logDebug(`thread ${threadId} did not keep its first turn's model`, cause)))

/** What a thread with no choice of its own keeps from its first turn: the route it ran on, else its bare model as one. */
const keptOf = (choice: { readonly route: ThreadModelRoute | undefined; readonly model: string | undefined }): ThreadModelRoute | undefined =>
  choice.route ?? (choice.model === undefined ? undefined : { model: choice.model, account: null, effort: null })

/** The refusal of a turn nothing names a model or an agent for. */
export const routeMissing = (threadId: string, person: boolean) =>
  new TurnRouteMissing({
    thread: threadId,
    hint: person
      ? 'Run `notre setup` to connect a model, then pick it in the composer (Use for new threads in its model picker keeps it), or name one: `--model <provider/model>` or `--agent <id>` (`notre models list`, `notre agents list`).'
      : `Name what runs: agent.run { model | agent | route }, or give the thread a route first (pick a model in its composer, or \`notre config set agent-loop.modelRoute '{"model":"<provider/model>","account":null,"effort":null}' --thread ${threadId}\`).`,
  })

/**
 * Refuses a turn on a remembered route that can no longer run, and tells the thread's people in their inbox, unless a
 * configured fallback chain starts with its model. A route still usable passes untouched.
 */
const refuseLostRoute = Effect.fnUntraced(function* (threadId: string, route: ThreadModelRoute) {
  const loss = yield* routeLoss(route)
  if (Option.isNone(loss) || (yield* fallbackCovers(route.model))) return
  const kernel = yield* Kernel
  const title = yield* kernel.invoke(threadsGet, { thread: threadId }).pipe(
    Effect.map(thread => thread.title),
    Effect.orElseSucceed(() => ''),
  )
  const why = loss.value === 'account-removed' ? `its account ${route.account ?? ''} was removed` : `${route.model} is no longer offered`
  const hint = `The route this thread remembers (${route.model}${route.account === null ? '' : ` on ${route.account}`}) cannot run: ${why}. It is never swapped for another: pick a model in the thread's model picker (page.picker.open), or \`notre config set agent-loop.modelRoute '{"model":"<provider/model>","account":null,"effort":null}' --thread ${threadId}\`, or add a fallback chain starting with ${route.model} (models.fallbacks).`
  yield* publishLostRoute({ threadId, threadTitle: title, model: route.model, account: route.account, reason: loss.value, hint })

  return yield* new TurnRouteLost({ thread: threadId, model: route.model, account: route.account, reason: loss.value, hint })
})

/**
 * The turn helpers `plugin.ts` and the other domains call: a turn's model choice, the thread claim, the live turn and
 * the journal row a steer or an approval names. Everything else in this module stays private to the domain.
 */
export class Turns {
  /**
   * A turn's model choice: the caller's, else the thread's, else the preset's, else the agent's; nothing else picks one.
   * Shared by the context report and compaction so they answer a turn's model the same way `agent.run` does.
   */
  static readonly modelFor =
    (settings: AgentLoopSources['settings']) =>
    (agent: ResolvedAgent, requested: string | undefined): Effect.Effect<string, AgentModelMissing> =>
      settings.modelFor(agent, requested)

  /** Drops a thread's claim only when it is still this turn's: a newer turn may have claimed it after this one ended. */
  static readonly releaseClaim = (sources: AgentLoopSources, threadId: string, runId: string) => {
    if (sources.turnState.active.get(threadId) === runId) sources.turnState.active.delete(threadId)
  }

  /** The turn this thread is running, claimed by this process or recorded in the run journal, when one is active. */
  static readonly runningTurn = Effect.fnUntraced(function* (sources: AgentLoopSources, threadId: string) {
    const kernel = yield* Kernel
    const local = sources.turnState.active.get(threadId)
    if (local !== undefined && !sources.turnState.ended.has(local)) {
      // Claimed but not created yet reads as queued; one that already ended no longer holds the thread.
      const state = yield* kernel.invoke(runsGet, { runId: local }).pipe(
        Effect.map(run => run.state),
        Effect.catchTag('RunNotFound', () => Effect.succeed<RunSummary['state']>('queued')),
      )
      if (activeStates.some(candidate => candidate === state)) return Option.some({ runId: local, state })
    }
    const runs = yield* kernel.invoke(runsList, { kind: turnRunKind, threadId, states: [...activeStates], limit: 5 })

    return Option.map(Option.fromNullishOr(runs.find(run => !sources.turnState.ended.has(run.runId))), run => ({ runId: run.runId, state: run.state }))
  })

  /** The turn an `agent.steer`, `agent.interrupt` or the plan's approval names, decoded from its run journal row. */
  static readonly loadTurn = (runId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const detail = yield* kernel.invoke(runsGet, { runId })
      if (detail.kind !== turnRunKind)
        return yield* new AgentRunNotFound({ runId, hint: `run ${runId} is a ${detail.kind} run, not an agent turn; use runs.* for it` })

      return { detail, turn: yield* decodeTurnInput(detail.input) }
    }).pipe(
      Effect.catchTag('RunNotFound', () => Effect.fail(new AgentRunNotFound({ runId, hint: 'List agent turns with runs.list { kind: "agent.turn" }.' }))),
      Effect.catchTag('SchemaError', error =>
        Effect.fail(new AgentLoopFailure({ message: `run ${runId} has an unreadable input: ${error.message}`, hint: 'Start a new turn with agent.run.' })),
      ),
      Effect.catchTag(['UnknownRunKind', 'RunStateConflict', 'JournalError', 'StaleEpoch'], runsFailure),
    )
}

/**
 * The newest message of the thread and the agent's newest own one, read from the thread's end: a long thread is never loaded whole to find it. The first
 * page is 4 messages, where the answer usually sits: 25 of them weigh 500 kB on a thread whose messages are 20 kB.
 */
const threadEnd = Effect.fn('agent-loop thread end')(function* (threadId: string, agent: ResolvedAgent) {
  const kernel = yield* Kernel
  const { found, messages } = yield* MessagePages.upTo(input => kernel.invoke(messagesList, input), {
    query: { thread: threadId, order: 'desc', limit: 4 },
    atMost: Number.POSITIVE_INFINITY,
    until: message => message.author.kind === 'agent' && message.author.id === agent.participantId && Conversation.markerOf(message) === undefined,
  })

  return { newest: messages[0]?.seq ?? 0, own: Option.match(found, { onNone: () => 0, onSome: message => message.seq }) }
})

/**
 * The preset and model a new turn of a thread runs with: the caller's model, else the thread's own, else the preset's,
 * else the agent's, else a person's start model.
 */
const turnChoice = Effect.fnUntraced(function* (
  sources: AgentLoopSources,
  input: {
    readonly threadId: string
    readonly agent: ResolvedAgent
    readonly requested: string | undefined
    /** Use for new threads (or a follow-up turn's model), kept after every model the thread, its preset and its agent name. */
    readonly start?: string | undefined
  },
) {
  const overrides = yield* ThreadSettings.overrides(input.threadId, ['model'])
  const preset = yield* AgentPresets.presetFor(input.threadId, input.agent.presetId)
  const model = yield* sources.modelFor(
    input.agent,
    input.requested ?? Option.getOrUndefined(overrides.model) ?? preset?.model ?? input.agent.model ?? input.start,
  )

  return { preset, model }
})

/** What comes after a turn: one more of the same person's, a turn for each of these messages' writers, or nothing. */
type AfterTurn = Data.TaggedEnum<{
  Next: { readonly runId: string }
  Others: { readonly messages: ReadonlyArray<Message>; readonly readsAfter: number }
  Done: {}
}>
const AfterTurn = Data.taggedEnum<AfterTurn>()

/** What a finished turn left on the thread, oldest first, split by who may join a turn of the same person. */
const leftBy = Effect.fn('agent-loop left by turn')(function* (turn: TurnInput, output: TurnOutput, agent: ResolvedAgent) {
  const kernel = yield* Kernel
  const { unread = [] } = output
  const page = yield* kernel.invoke(messagesList, {
    thread: turn.threadId,
    cursor: Math.min(output.seenThrough, ...unread.map(seq => seq - 1)),
    limit: 500,
  })
  const selfId = agent.participantId
  const messages = TurnMessages.leftBy(yield* liveGoalRounds(page.messages), selfId, output.seenThrough, unread)
  if (turn.readsAfter === undefined) return { joining: messages.length > 0, others: [] }
  const others = yield* TurnMessages.closedTo(messages, { threadId: turn.threadId, reader: { user: turn.user, readsAfter: turn.readsAfter, selfId } })

  return { joining: others.length < messages.length, others }
})

/**
 * After a turn completes: start the next one when messages arrived that it did not see, else release the thread, naming
 * the messages that wait for a turn of their writer's own.
 */
const continueOrRelease = (sources: AgentLoopSources, turn: TurnInput, run: RunSummary, agent: ResolvedAgent) =>
  sources.turnState.lockFor(turn.threadId).withPermit(
    Effect.gen(function* () {
      const { threadId } = turn
      const kernel = yield* Kernel
      let after: AfterTurn = AfterTurn.Done()
      sources.turnState.ended.delete(run.runId)
      // agent.run already claimed a newer turn once this one's journal ended: that turn owns the thread now.
      if (sources.turnState.active.get(threadId) !== run.runId) return after
      if (run.state === 'completed') {
        const detail = yield* kernel.invoke(runsGet, { runId: run.runId })
        const output = yield* decodeTurnOutput(detail.output)
        const left = yield* leftBy(turn, output, agent)
        if (left.joining) {
          const next = WallClock.randomId()
          sources.turnState.active.set(threadId, next)
          return AfterTurn.Next({ runId: next })
        }
        if (left.others.length > 0 && turn.readsAfter !== undefined) after = AfterTurn.Others({ messages: left.others, readsAfter: turn.readsAfter })
      }

      Turns.releaseClaim(sources, threadId, run.runId)
      return after
    }),
  )

/**
 * Starts the turn that reads the messages a finished one left, as the first of their writers who may start one. Its own
 * end looks after the rest. Messages of people who may start none stay on the thread for whoever does.
 */
const startForOthers = Effect.fn('agent-loop start turn for others')(function* (
  threadId: string,
  left: { readonly messages: ReadonlyArray<Message>; readonly readsAfter: number },
) {
  const kernel = yield* Kernel
  const current = yield* CurrentInvocation
  for (const participant of yield* TurnMessages.startersOf(left.messages, threadId)) {
    const started = yield* kernel.invoke(agentRun, nextTurnOf(threadId, undefined)).pipe(
      AskedAddress.partOf(agentRun.id, threadId),
      Effect.provideService(FollowsTurn, { readsAfter: left.readsAfter }),
      withInvocation({ ...current, participant }),
      Effect.as(true),
      // Already answered: the queue started a turn for it first.
      Effect.catchTag('NothingToRun', () => Effect.succeed(true)),
      Effect.catchCause(cause =>
        Effect.as(Effect.logInfo(`no turn started on thread ${threadId} for the messages ${participant.id} left waiting`, cause), false),
      ),
    )
    if (started) return
  }
})

/** The turn's own run: `agent.run` asked about its thread where that is another installation's. */
const invokeRunsStart = (input: MutableRunStart & { readonly threadId: string }) =>
  Effect.flatMap(Kernel, kernel => kernel.invoke(runsStart, input)).pipe(AskedAddress.partOf(runsStart.id, input.threadId))

/**
 * Writes a turn to the journal, or answers the run that holds the thread. A turn whose body returned holds its key until
 * the runs plugin settles it, and reads no more messages: the new turn is journaled behind it, never joined to it.
 */
const journalTurn = (
  sources: AgentLoopSources,
  turn: MutableRunStart & { readonly threadId: string },
  exclusiveKey: string,
): Effect.Effect<RunSummary, Effect.Error<ReturnType<typeof invokeRunsStart>>, Kernel> =>
  Effect.flatMap(invokeRunsStart({ ...turn, exclusiveKey }), run =>
    run.runId !== turn.runId && sources.turnState.ended.has(run.runId) ? journalTurn(sources, turn, `${exclusiveKey}:after:${run.runId}`) : Effect.succeed(run),
  )

/** Drives a turn to its end, then starts the turn a queued message waiting on it asks for, until none is pending. */
const follow = (
  sources: AgentLoopSources,
  input: { readonly runId: string; readonly turn: TurnInput; readonly agent: ResolvedAgent; readonly parentRunId?: string },
) => {
  let runId = input.runId
  return Effect.gen(function* () {
    let turn = input.turn
    while (true) {
      const startInput: MutableRunStart = {
        kind: turnRunKind,
        input: turn,
        threadId: turn.threadId,
        runId,
        exclusiveKey: TurnMessages.turnKeyOf(turn.threadId),
      }
      if (input.parentRunId !== undefined) startInput.parentRunId = input.parentRunId
      const run = yield* invokeRunsStart({ ...startInput, threadId: turn.threadId })
      const next = yield* continueOrRelease(sources, turn, run, input.agent)
      if (next._tag === 'Others') yield* startForOthers(turn.threadId, next)
      if (next._tag !== 'Next') return
      runId = next.runId
      // A follow-up is a new turn: it runs with the preset the thread has now, and with that preset's model when the
      // preset changed (a model the caller named stays).
      const { preset: previous, ...rest } = turn
      const fresh = yield* turnChoice(sources, { threadId: turn.threadId, agent: input.agent, requested: turn.requestedModel ?? undefined, start: turn.model })
      const changed = fresh.preset?.id !== previous?.id || fresh.preset?.model !== previous?.model
      const model = changed && turn.requestedModel !== undefined ? fresh.model : turn.model
      turn = fresh.preset === undefined ? { ...rest, model } : { ...rest, model, preset: fresh.preset }
    }
  }).pipe(
    Effect.onExit(() => Effect.sync(() => Turns.releaseClaim(sources, input.turn.threadId, runId))),
    Effect.catchTag('StaleEpoch', continuedElsewhere),
    Effect.catchCause(cause => Effect.logWarning('agent turn failed outside its run; inspect it with runs.get', cause)),
  )
}

/**
 * The runtime a model id names (`claude-code/claude-opus-5-5` names `claude-code`): its namespace, when that is the id
 * of an agent another plugin runs. A model of the native loop's own providers names none.
 */
const runtimeOfModel = Effect.fnUntraced(function* (sources: AgentLoopSources, model: string) {
  const namespace = model.split('/', 1)[0] ?? ''
  if (namespace === model || namespace === '' || sources.settings.servesAgent(namespace)) return undefined
  const kernel = yield* Kernel
  const agents = yield* kernel.invoke(agentsList, {}).pipe(Effect.orElseSucceed(() => []))

  return agents.some(agent => agent.id === namespace) ? namespace : undefined
})

/**
 * The agent CLIs whose catalog lists a bare model id (`gpt-6.1-sol`, the label a picker shows), as the namespaced id
 * each runs it under. The catalogs the runtimes already know first; when none lists it, each CLI is read once (no
 * tokens), since this process may never have read one and the turn fails without it.
 */
const runtimesListing = Effect.fnUntraced(function* (model: string) {
  const known = yield* listingIn(model, false)

  return known.length > 0 ? known : yield* listingIn(model, true)
})

const listingIn = Effect.fnUntraced(function* (model: string, readModels: boolean) {
  const kernel = yield* Kernel
  const agents = yield* kernel.invoke(agentsList, { includeModels: true, readModels }).pipe(Effect.orElseSucceed(() => []))

  return agents
    .filter(
      agent =>
        agent.external === true &&
        agent.enabled !== false &&
        agent.available !== false &&
        (agent.modelChoices ?? []).some(choice => choice.id === model || choice.id === `${agent.id}/${model}`),
    )
    .map(agent => ({ agent: agent.id, model: `${agent.id}/${model}` }))
})

/**
 * The thread's own role (`agent-loop.agent --thread`) when it is a saved agent profile, not a CLI's id. One a CLI harness
 * runs counts too: the composer sends the thread's route on every turn, so an `@marketing` thread on claude-code reaches
 * the runtime through its model, and its brief was dropped.
 */
const threadRole = (sources: AgentLoopSources, threadId: string) =>
  Effect.map(ThreadSettings.overrides(threadId, ['agent']), overrides => {
    const id = Option.getOrUndefined(overrides.agent)
    return sources.settings.agents.some(agent => agent.id === id) ? id : undefined
  })

/**
 * A native agent whose fallbacks include a CLI: the first of its routes with room runs the turn, on the API or on that CLI.
 * None when it stays on the API, or when the call or a person named the route's account: that one is exact.
 */
const cliMove = (turn: { readonly threadId: string; readonly agent: ResolvedAgent; readonly model: string; readonly asked: ThreadModelRoute | undefined }) =>
  turn.model === turn.agent.model && (turn.asked === undefined || turn.asked.account === null)
    ? harnessMove(turn.agent, turn.threadId)
    : Effect.succeed(Option.none())

/** `agent.cliFallback`: `cliMove` for the turn a bare `agent.run` would start on the thread now. */
const nextCliMove = Effect.fn('agent cli fallback')(function* (sources: AgentLoopSources, input: typeof agentCliFallback.input.Type) {
  const overrides = yield* ThreadSettings.overrides(input.threadId, ['agent', 'route'])
  const named = input.agent ?? Option.getOrUndefined(overrides.agent)
  // An agent a CLI already runs has no API account to leave.
  if (sources.settings.agents.find(entry => entry.id === named)?.harness !== undefined) return null
  const agent = yield* sources.settings.agent(named)
  const asked = Option.getOrUndefined(overrides.route)
  const { model } = yield* turnChoice(sources, { threadId: input.threadId, agent, requested: asked?.model })
  const move = yield* cliMove({ threadId: input.threadId, agent, model, asked })

  return Option.isNone(move) ? null : { harness: move.value.harness, model: move.value.model }
})

interface HeldClaim {
  threadId: string | undefined
  runId: string | undefined
}

const giveBack = (sources: AgentLoopSources, held: HeldClaim) => {
  if (held.threadId !== undefined && held.runId !== undefined) Turns.releaseClaim(sources, held.threadId, held.runId)
  held.threadId = undefined
  held.runId = undefined
}

/** `agent.run`'s implementation: the runtime a bare model or role names, else the native turn loop. */
const startTurn = (sources: AgentLoopSources, call: typeof agentRun.input.Type) =>
  Effect.suspend(() => {
    const held: HeldClaim = { threadId: undefined, runId: undefined }
    // A start that wrote no row gives the thread back: a claim left behind reads as a queued turn, and every later start joins it.
    return startTurnHolding(sources, call, held).pipe(Effect.onExit(() => Effect.sync(() => giveBack(sources, held))))
  })

/** The run id a retry of one keyed call finds again. It has the shape of every other run id: lists show its first eight characters. */
const keyedRunId = (key: readonly [caller: string, thread: string, key: string]) => {
  const text = JSON.stringify(key)
  return `${ContentHash.long(text)}${ContentHash.long(`run:${text}`)}`.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, '$1-$2-$3-$4-$5')
}

const startTurnHolding = (sources: AgentLoopSources, call: typeof agentRun.input.Type, held: HeldClaim) =>
  Effect.gen(function* () {
    const { settings, turnState } = sources
    const kernel = yield* Kernel
    // The outer agent.run owns the composer's key. Reusing it for the same operation
    // under the same caller makes the routed invocation wait for its own result.
    const handoff = ({ idempotencyKey: _key, ...turn }: typeof agentRun.input.Type) =>
      kernel.invoke(agentRun, turn).pipe(AskedAddress.partOf(agentRun.id, turn.threadId))
    const caller = yield* CurrentInvocation
    // The run can outlive a crash before the kernel saves the reply. Recover it
    // before routing, posting a message or deciding there's nothing left to run.
    let requestedRunId = call.runId
    if (call.idempotencyKey !== undefined) {
      requestedRunId ??= keyedRunId([caller.participant.id, call.threadId, call.idempotencyKey])
      const prior = yield* Turns.loadTurn(requestedRunId).pipe(Effect.catchTag('AgentRunNotFound', () => Effect.succeed(undefined)))
      if (prior !== undefined) {
        if (prior.turn.threadId !== call.threadId || prior.turn.user.id !== caller.participant.id)
          return yield* new AgentLoopFailure({ message: 'This run id belongs to another turn.', hint: 'Start the turn with a fresh run id.' })
        return { runId: requestedRunId, started: false, state: prior.detail.state, eventsFrom: yield* sources.busHead }
      }
    }
    // A model id names its runtime: an unnamed turn that asks for `claude-code/…` runs on claude-code, whatever the
    // thread's own agent is. So does a turn naming a role of this loop's own (the composer's agent select), whose model
    // the model picker chose apart.
    // A thread's own agent and model (`config.set --thread`) apply unless the caller names one; its preset's model
    // comes after both, before the agent's own.
    const overrides = yield* ThreadSettings.overrides(call.threadId, ['agent', 'model', 'route'])
    const savedRoute = Option.getOrUndefined(overrides.route)
    const input = call.route === undefined ? call : { ...call, route: RoutePick.stated({ route: call.route, kept: savedRoute, person: yield* callerIsPerson }) }
    const threadAgent = Option.getOrUndefined(overrides.agent)
    // So does a thread whose own route or model names a runtime, when nobody names an agent of a CLI (QR#12: a bare
    // `agent.run {threadId}` on a claude-code/haiku thread ran on the native loop, which cannot serve that model).
    const threadModel =
      input.agent === undefined && (threadAgent === undefined || settings.agents.some(agent => agent.id === threadAgent && agent.harness === undefined))
        ? (savedRoute?.model ?? Option.getOrUndefined(overrides.model))
        : undefined
    const askedModel = input.route?.model ?? input.model
    const fromThread = askedModel === undefined && threadModel !== undefined
    // Owner 2026-12-15 (Q-A, sticky): a route or model a turn is explicitly started on becomes the thread's route, the one
    // every later turn nobody names (a goal round, the queue, a trigger) runs on. There is no one-turn-only override. On a
    // CLI the account is kept only when a person picked it (owner, 2026-12-24: accounts follow the priorities).
    const explicitRoute = input.route ?? (input.model === undefined ? undefined : { model: input.model, account: null, effort: null })
    const switched =
      input.route === undefined
        ? input.model !== undefined && input.model !== (savedRoute?.model ?? Option.getOrUndefined(overrides.model))
        : input.route !== savedRoute
    const runtimeModel = askedModel ?? threadModel
    const role = input.agent === undefined ? undefined : settings.agents.find(agent => agent.id === input.agent)
    const roleOnly = role !== undefined && role.harness === undefined
    const runtime = (input.agent === undefined || roleOnly) && runtimeModel !== undefined ? yield* runtimeOfModel(sources, runtimeModel) : undefined
    if (runtime !== undefined) {
      // The CLI carries the role's brief: the one named, else the thread's own (`agent-loop.agent --thread`).
      const carried = roleOnly ? input.agent : yield* threadRole(sources, input.threadId)
      if (switched && explicitRoute !== undefined) yield* keepChoice(input.threadId, RoutePick.free(explicitRoute))
      const handed = fromThread
        ? { ...input, agent: runtime, ...(savedRoute === undefined ? { model: threadModel } : { route: savedRoute }) }
        : { ...input, agent: runtime }
      return yield* handoff(carried === undefined || carried === settings.defaultAgentId ? handed : { ...handed, profile: carried })
    }
    const named = input.agent ?? threadAgent
    // No native provider serves a bare id: one a single CLI lists runs there, several name the ids to pick from.
    if (named === undefined && askedModel !== undefined && !askedModel.includes('/')) {
      const listing = yield* runtimesListing(askedModel)
      const [only] = listing
      if (listing.length === 1 && only !== undefined) {
        const asked = input.model === undefined ? { ...input, agent: only.agent } : { ...input, agent: only.agent, model: only.model }
        return yield* handoff(input.route === undefined ? asked : { ...asked, route: { ...input.route, model: only.model } })
      }
      if (listing.length > 1)
        return yield* new AgentLoopFailure({
          message: `${askedModel} is a model of several CLIs (${listing.map(entry => entry.agent).join(', ')}), so no turn was started`,
          hint: `Name the one to run: ${listing.map(entry => `--model ${entry.model}`).join(' or ')}.`,
        })
    }
    // Naming the default agent when it has no model, preset or harness of its own picks nothing: a caller echoing
    // what agents.list marked default (a composer before any pick) gets the same start as one naming no agent.
    const ownsNothing = (id: string) => RanRoute.picksNothing(settings.agents.find(agent => agent.id === id))
    // Nothing names a route or an agent: neither the call nor the thread. A thread that ran before goes on with the model
    // it last answered on, whoever starts the turn (ask a41krges); it is read each time, never saved. Else only a person
    // starting the thread from a surface runs on the installation's start choice ("Use for new threads", else its
    // `defaultModel`), and the thread keeps it; anyone else is refused (owner, 2026-12-15: no turn starts without a model
    // or an agent profile).
    const unchosen =
      input.route === undefined &&
      savedRoute === undefined &&
      input.model === undefined &&
      (named === undefined || ownsNothing(named)) &&
      Option.isNone(overrides.model)
    const person = unchosen ? yield* callerIsPerson : false
    const last = unchosen && RanRoute.namesNoModel(settings, overrides) ? yield* RanRoute.of(input.threadId) : undefined
    if (last?.runtime !== undefined) return yield* handoff({ ...input, agent: last.runtime, route: last.route })
    const startRoute = last?.route ?? (person ? ((yield* ThreadSettings.startRoute) ?? settings.startRoute) : undefined)
    if (startRoute !== undefined && last === undefined) {
      // A CLI's model (`codex/gpt-6-sol`) runs on that CLI: its runtime serves the turn on that route.
      const runtime = (yield* kernel.invoke(agentsList, {})).find(agent => agent.external === true && startRoute.model.startsWith(`${agent.id}/`))
      if (runtime !== undefined) {
        yield* keepChoice(input.threadId, startRoute)
        return yield* handoff({ ...input, agent: runtime.id, route: startRoute })
      }
    }
    const asked = input.route ?? (input.model === undefined || input.model === savedRoute?.model ? savedRoute : undefined)
    const request = asked === undefined ? input : { ...input, route: asked }
    // A profile on an external harness: the runtime serving that id runs the turn (a binding included), on its CLI's
    // own login and model.
    const harness = named === undefined ? undefined : settings.agents.find(entry => entry.id === named)?.harness
    // The agent the caller named when it is not the thread's: the thread's own from now on (sticky, like a model).
    const switchedAgent = input.agent !== undefined && role !== undefined && input.agent !== threadAgent && !ownsNothing(input.agent) ? input.agent : undefined
    if (named !== undefined && harness !== undefined) {
      // Owner 2026-12-16 (option b): the turn runs on the model the call names, else the thread's route when that harness
      // serves it, else the agent's own; with none it is refused, never run on the CLI's own default.
      const own = settings.agents.find(entry => entry.id === named)?.model
      const served = input.route !== undefined || input.model !== undefined || asked?.model.startsWith(`${harness}/`) === true
      if (!served && own === undefined)
        return yield* new AgentModelMissing({
          agent: named,
          hint: `@${named} runs on ${harness} and names no model of its own, so the turn was not run on the CLI's default. Pick one of ${harness}'s models in @${named}'s model picker (Agents), or name one: agent.run { model: "${harness}/<model>" }.`,
        })
      if (switchedAgent !== undefined) yield* keepAgent(input.threadId, switchedAgent)
      if (switched && explicitRoute !== undefined) yield* keepChoice(input.threadId, RoutePick.free(explicitRoute))
      const turn = served || own === undefined ? request : { ...input, model: own }
      return yield* handoff({ ...turn, agent: harness, profile: named })
    }
    if (input.isolation !== undefined)
      return yield* new AgentLoopFailure({
        message: 'the native loop cannot run a turn apart from the skills and instructions of this installation, so no turn was started',
        hint: 'Name a model of Claude Code, Codex or OpenCode, which can.',
      })
    // A binding names one CLI profile on one worker: the native loop has neither, so it refuses the turn instead of
    // running it here under a login nobody checked.
    if (input.execution !== undefined)
      return yield* new AgentLoopFailure({
        message: `the native loop cannot run a turn bound to ${input.execution.account} on worker ${input.execution.workerId}`,
        hint: `Name the agent CLI that runs that CLI (agent.run with agent: "vibe" or "codex" plus the same execution), or drop \`execution\` to run the turn natively here.`,
      })
    const agent = yield* settings.agent(named)
    // Owner 2026-12-16 (Q-B): the route a thread remembers is never swapped once it cannot run (its account removed, its
    // model retired). A turn nobody named a route for is refused on it, unless a fallback chain covers it.
    if (input.route === undefined && input.model === undefined && savedRoute !== undefined && agent.fallbacks.length === 0)
      yield* refuseLostRoute(input.threadId, savedRoute)
    // Use for new threads comes after every model the thread's preset and its agent name, as the start model always did.
    const { preset, model } = yield* turnChoice(sources, {
      threadId: input.threadId,
      agent,
      requested: asked?.model ?? input.model,
      start: startRoute?.model,
    }).pipe(
      Effect.catchTag('AgentModelMissing', (missing): Effect.Effect<never, AgentModelMissing | TurnRouteMissing> =>
        Effect.fail(unchosen ? routeMissing(input.threadId, person) : missing),
      ),
    )
    // Owner 2026-12-20: a model no account here serves is refused before the claim, naming the fix, unless a fallback covers it.
    const unserved = agent.fallbacks.length === 0 ? yield* (yield* Kernel).invoke(modelsUnserved, { model }).pipe(Effect.orElseSucceed(() => null)) : null
    if (unserved !== null && !(yield* fallbackCovers(model)))
      return yield* new AgentLoopFailure({ message: `${unserved.message}, so no turn was started`, hint: unserved.hint })
    // A turn already running here is joined, never doubled on a CLI.
    const move = Option.isNone(yield* Turns.runningTurn(sources, input.threadId))
      ? yield* cliMove({ threadId: input.threadId, agent, model, asked })
      : Option.none()
    if (Option.isSome(move)) {
      if (switchedAgent !== undefined) yield* keepAgent(input.threadId, switchedAgent)
      if (switched && explicitRoute !== undefined) yield* keepChoice(input.threadId, RoutePick.free(explicitRoute))
      // The CLI's model is this turn's alone: the thread keeps its agent, so the next turn looks at every route again.
      const { route: _route, ...unrouted } = input
      return yield* handoff({ ...unrouted, agent: move.value.harness, profile: agent.id, model: move.value.model, movedFrom: move.value.movedFrom })
    }
    const route = asked ?? (startRoute !== undefined && model === startRoute.model ? startRoute : undefined)
    // The route the thread keeps when it has none: the call's, or the start choice a person's turn ran on.
    const pickedRoute = input.route ?? (asked === undefined ? route : undefined)
    // The model it last answered on is followed, not kept: saving it would pin a thread that later moves.
    const threadChose = savedRoute !== undefined || Option.isSome(overrides.model) || threadAgent !== undefined || last !== undefined
    const kept = switched ? explicitRoute : threadChose ? undefined : keptOf({ route: pickedRoute, model: input.model })
    const thread = yield* kernel.invoke(threadsGet, { thread: input.threadId })
    // The caller's message is posted under the claim, once nothing refuses the turn: a refused run leaves no message.
    const post = (message: NonNullable<typeof input.message>) =>
      kernel.invoke(messagesSend, { thread: thread.id, parts: message.parts }).pipe(
        AskedAddress.partOf(messagesSend.id, thread.id),
        Effect.map(posted => ({ messageId: posted.id })),
      )
    const follows = yield* FollowsTurn
    const claimed = yield* turnState.lockFor(thread.id).withPermit(
      Effect.gen(function* () {
        const running = yield* Turns.runningTurn(sources, thread.id)
        const joins = Option.isSome(running)
        const posted = input.message === undefined || (joins && input.message.postWhenJoined === false) ? {} : yield* post(input.message)
        if (joins) return { _tag: 'Joined' as const, ...running.value, posted }
        const end = yield* threadEnd(thread.id, agent)
        const pending =
          follows === undefined
            ? yield* hasPending({ threadId: thread.id, seenThrough: end.own, selfId: agent.participantId })
            : TurnMessages.waits((yield* kernel.invoke(messagesList, { thread: thread.id, cursor: follows.readsAfter, limit: 500 })).messages, {
                after: follows.readsAfter,
                selfId: agent.participantId,
              })
        // A retry answers the thread as it stands: any input at all, answered or not, is enough to run on.
        const runnable = pending || (input.retry === true && (yield* hasPending({ threadId: thread.id, seenThrough: 0, selfId: agent.participantId })))
        if (!runnable) return yield* new NothingToRun({ thread: thread.id, hint: nothingToRunHint })

        const runId = requestedRunId ?? WallClock.randomId()
        turnState.active.set(thread.id, runId)
        held.threadId = thread.id
        held.runId = runId
        if (kept !== undefined) yield* keepChoice(thread.id, kept)
        if (switchedAgent !== undefined) yield* keepAgent(thread.id, switchedAgent)

        return { _tag: 'Claimed' as const, runId, posted, readsAfter: follows?.readsAfter ?? end.newest }
      }),
    )
    // Where this turn's events begin on the durable bus, read before anything publishes one: a watcher that subscribes
    // after this call answers (the CLI over a socket that raced the run) replays from here and misses no delta. A joined
    // turn answers the head as it is now, which is what a newcomer can still be shown.
    const eventsFrom = yield* sources.busHead
    if (claimed._tag === 'Joined') return { runId: claimed.runId, started: false, state: claimed.state, eventsFrom, ...claimed.posted }
    const plain: TurnInput = {
      threadId: thread.id,
      agent: agent.id,
      model,
      user: caller.participant,
      readsAfter: claimed.readsAfter,
      project: thread.project,
      requestedModel: route?.model ?? input.model ?? null,
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
      ...(switchedAgent === undefined ? {} : { agentChange: { from: threadAgent ?? null, to: switchedAgent, by: caller.participant.id } }),
    }
    const routed: TurnInput = route === undefined ? plain : { ...plain, route }
    const turn: TurnInput = preset === undefined ? routed : { ...routed, preset }
    // Journal the run row here, before anything drives it: a fan-out caller reads the children it started from
    // `runs.children` in the same breath as this call, and a row only the forked drive creates was missing there
    // (plans/work/swarm.md G12). The claim above is this process's own, so the key settles a tie with another server of
    // this home: the journal takes one turn, and the other caller joins it.
    const created: MutableRunStart & { readonly threadId: string } = {
      kind: turnRunKind,
      input: turn,
      threadId: thread.id,
      runId: claimed.runId,
      deferDrive: true,
    }
    if (input.parentRunId !== undefined) created.parentRunId = input.parentRunId
    const journaled = (yield* TurnMessages.activeRuntime(thread.id)) ?? (yield* journalTurn(sources, created, TurnMessages.turnKeyOf(thread.id)))
    if (journaled.runId !== claimed.runId) {
      giveBack(sources, held)
      return { runId: journaled.runId, started: false, state: journaled.state, eventsFrom, ...claimed.posted }
    }
    held.threadId = undefined
    held.runId = undefined
    if (input.wait !== true) {
      yield* Effect.forkIn(follow(sources, withParent({ runId: claimed.runId, turn, agent }, input.parentRunId)), sources.forkScope)
      return { runId: claimed.runId, started: true, state: 'queued' as const, eventsFrom, ...claimed.posted }
    }
    const waitInput: MutableRunStart = { kind: turnRunKind, input: turn, threadId: thread.id, runId: claimed.runId }
    if (input.parentRunId !== undefined) waitInput.parentRunId = input.parentRunId
    const run = yield* invokeRunsStart({ ...waitInput, threadId: thread.id }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          turnState.ended.delete(claimed.runId)
          Turns.releaseClaim(sources, thread.id, claimed.runId)
        }),
      ),
    )
    // The caller waits for this turn alone; what it left for others starts beside it.
    if (run.state === 'completed')
      yield* Effect.gen(function* () {
        const detail = yield* kernel.invoke(runsGet, { runId: run.runId })
        const { others } = yield* leftBy(turn, yield* decodeTurnOutput(detail.output), agent)
        if (others.length > 0) yield* startForOthers(thread.id, { messages: others, readsAfter: claimed.readsAfter })
      }).pipe(
        Effect.catchCause(cause => Effect.logWarning('what a finished turn left unread was not checked; send the message again', cause)),
        Effect.forkIn(sources.forkScope),
      )

    return { runId: run.runId, started: true, state: run.state, eventsFrom, ...claimed.posted }
  }).pipe(Effect.catchTag(runErrorTags, runsFailure))

/** The turn's run kind, and the native implementations of `agent.run` and of where it would run next. */
export const agentLoopTurnsDomain: ContributionDomain = {
  file: 'turns.ts',
  order: 7,
  build: sources =>
    Effect.succeed([
      ...sources.runKind({
        kind: turnRunKind,
        description: 'One native agent turn: model calls and tool calls on a thread until the model stops.',
        input: TurnInput,
        output: TurnOutput,
        startOperation: agentRun.id,
        run: sources.body,
        fork: forkTurn,
      }),
      contribute(agentRun).impl({ name: 'native', strength: 'default', run: input => startTurn(sources, input) }),
      // An agent that cannot start a turn at all moves nowhere: its own start says why.
      contribute(agentCliFallback).impl({
        name: 'native',
        strength: 'default',
        run: input => nextCliMove(sources, input).pipe(Effect.orElseSucceed(() => null)),
      }),
    ]),
}
