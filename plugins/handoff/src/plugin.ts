import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { Participants, CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { isUnaryOperation } from '@notrecode/kernel/operation-kind'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { QuotaWait } from '@notrecode/runtime-contracts/quota-wait'
import { RoutePick } from '@notrecode/runtime-contracts/route-pick'
import { contributeUi, type UiContribution } from '@notrecode/runtime-contracts/ui'
import { modelsInvoke } from '@notrecode/models/contracts'
import { runsCancel, runsList } from '@notrecode/runs/contracts'
import { type Migration, migrate } from '@notrecode/storage'
import { threadsAncestry } from '@notrecode/threads/ancestry'
import { type Message, messagesList, messagesSend, type Thread, threadsCreate, threadsGet, threadsLink } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { Brief } from './brief.ts'
import {
  type AgentRef,
  type Handoff,
  handoffBrief,
  HandoffFailure,
  handoffList,
  HandoffMode,
  HandoffRefused,
  type HandoffTarget,
  operations,
  threadsHandoff,
} from './contracts.ts'
import { handoffExposures } from './exposures.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export interface HandoffOptions {
  /** Default byte budget of a brief. Default 16000. */
  readonly maxBriefBytes?: number
  /**
   * A model-written summary in the brief, on top of the deterministic digest. Off by default: it spends tokens on every
   * summarize handoff. `model` is the summarizer; without it the handoff target's model is used.
   */
  readonly modelSummary?: { readonly enabled: boolean; readonly model?: string }
}

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-handoffs',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE handoffs (
          id TEXT PRIMARY KEY,
          mode TEXT NOT NULL,
          source_thread TEXT NOT NULL,
          target_thread TEXT NOT NULL,
          from_agent TEXT,
          from_model TEXT,
          to_agent TEXT,
          to_model TEXT,
          through_seq INTEGER NOT NULL,
          by_participant TEXT NOT NULL,
          at INTEGER NOT NULL
        )`,
        Effect.andThen(
          sql`CREATE INDEX handoffs_by_target ON handoffs (target_thread, at)`,
          sql`CREATE INDEX handoffs_by_source ON handoffs (source_thread, at)`,
        ),
      ),
    ),
  },
]

const Row = Schema.Struct({
  id: Schema.String,
  mode: HandoffMode,
  source_thread: Schema.String,
  target_thread: Schema.String,
  from_agent: Schema.NullOr(Schema.String),
  from_model: Schema.NullOr(Schema.String),
  to_agent: Schema.NullOr(Schema.String),
  to_model: Schema.NullOr(Schema.String),
  through_seq: Schema.Number,
  by_participant: Schema.String,
  at: Schema.Number,
})
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))

const toHandoff = (row: typeof Row.Type): Handoff => ({
  id: row.id,
  mode: row.mode,
  sourceThreadId: row.source_thread,
  threadId: row.target_thread,
  from: { agent: row.from_agent, model: row.from_model },
  to: { agent: row.to_agent, model: row.to_model },
  throughSeq: row.through_seq,
  by: row.by_participant,
  at: row.at,
})

/** What `agent.run` takes, decoded where this plugin wraps it without depending on the agent loop's package. */
const AgentRunInput = Schema.Struct({ threadId: Schema.String, agent: Schema.optionalKey(Schema.String), model: Schema.optionalKey(Schema.String) })
const decodeRunInput = Schema.decodeUnknownOption(AgentRunInput)

/** The `agent.run` input this plugin sends, built field by field (only the named agent and model are set). */
interface RunRequest {
  threadId: string
  agent?: string
  model?: string
  route?: unknown
  /** Replaces the turns that wait for a limit of the same agent. */
  retry?: boolean
}
const AgentRunOutput = Schema.Struct({ runId: Schema.String, started: Schema.Boolean })
const decodeRunOutput = Schema.decodeUnknownEffect(AgentRunOutput)

const InnerFailure = Schema.Struct({
  _tag: Schema.String,
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  /** A refusal says who refused and why instead of a message. */
  by: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
})
const decodeInner = Schema.decodeUnknownOption(InnerFailure)

/** The turns read when a thread moves: what still waits for the agent before. */
const parkedLimit = 50

/** What this plugin reads of a thread's stored route, and of the listed agents, without depending on the agent loop's package. */
const StoredRoute = Schema.Struct({
  model: Schema.String,
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pickedBy: Schema.optionalKey(Schema.String),
})
const decodeRoute = Schema.decodeUnknownOption(StoredRoute)

/** A stored route with its account given back to account routing, everything else as it was. */
const withoutAccount = (route: Schema.Json) => (typeof route === 'object' && route !== null && !Array.isArray(route) ? { ...route, account: null } : {})
const ListedAgents = Schema.Array(
  Schema.Struct({ id: Schema.String, external: Schema.optionalKey(Schema.Boolean), harness: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
)
const decodeAgents = Schema.decodeUnknownEffect(ListedAgents)

const routeSetting = 'agent-loop.modelRoute'

/** The CLI runtime that runs an agent, `null` for a native agent, `undefined` for one nobody lists. */
const runtimeOf = (agents: typeof ListedAgents.Type, id: string | null) => {
  const agent = agents.find(entry => entry.id === id)
  if (agent === undefined) return undefined
  const runtime = agent.harness ?? agent.id
  return agents.some(entry => entry.id === runtime && entry.external === true) ? runtime : null
}

/** Whether the target can run the model a thread is set to; a target nobody lists is left to `agent.run` to judge. */
const targetTakes = (agents: typeof ListedAgents.Type, runtime: string | null | undefined, model: string) => {
  if (runtime === undefined) return true
  const namespace = model.split('/', 1)[0]
  if (namespace !== runtime && agents.some(entry => entry.external === true && entry.id === namespace)) return false
  return runtime === null || RoutePick.runtimeTakes(runtime, model)
}

/** What went wrong inside, in the owner's words: who refused and why, else its message. */
const saidBy = (inner: typeof InnerFailure.Type) => {
  if (inner.by !== undefined && inner.reason !== undefined) return `refused by ${inner.by}: ${inner.reason}`

  return inner.message === undefined ? inner._tag : `${inner._tag}: ${inner.message}`
}

/** A by-id call fails with `OperationFailed` wrapping the operation's own error: name that one and keep its hint. */
const describe = (what: string, fallbackHint: string) => (error: { readonly _tag: string; readonly error?: unknown }) => {
  const inner = decodeInner(error.error ?? error)
  return new HandoffFailure({
    message: `${what} failed: ${Option.match(inner, { onNone: () => error._tag, onSome: saidBy })}`,
    hint: Option.getOrElse(
      Option.flatMap(inner, value => Option.fromUndefinedOr(value.hint)),
      () => fallbackHint,
    ),
  })
}

const failure = (what: string, hint: string) => (error: { readonly _tag: string; readonly message?: string }) =>
  new HandoffFailure({ message: `${what} failed: ${error._tag}${error.message === undefined ? '' : `: ${error.message}`}`, hint })

const activeStates = ['queued', 'running', 'waitingApproval', 'paused'] as const

const agentOf = (message: Message) => (message.author.kind === 'agent' ? message.author.id.replace(/^agent:/u, '') : undefined)

const refOf = (target: HandoffTarget | undefined): AgentRef | null =>
  target === undefined ? null : { agent: target.agent ?? null, model: target.model ?? null }

const handoffTitle = (title: string) => `${title.slice(0, 186)} (handoff)`

/**
 * `/handoff`: the page opens the handoff form (which agent, summarize or continue); a terminal hands off with
 * `--agent <id>` (and `--mode continue`) and moves to the thread the target answers in.
 */
const handoffCommand = {
  _tag: 'ComposerCommand',
  plugin: 'handoff',
  id: 'handoff.to',
  slash: 'handoff',
  title: 'Hand off…',
  description: 'Hand this thread to another agent, agent CLI or model.',
  icon: 'arrowRight',
  section: 'thread',
  run: { _tag: 'Page', command: 'page.palette.tool', input: { operation: 'threads.handoff' } },
  terminal: { _tag: 'Operation', operation: 'threads.handoff', input: { threadId: '{threadId}', mode: 'summarize' } },
  opens: 'handoff.threadId',
  needsThread: true,
} satisfies UiContribution

/**
 * Hand a thread to another agent, agent CLI or model (G16): `continue` keeps the thread and records its new owner, which an
 * `around` on `agent.run` applies to later calls without an agent; `summarize` writes a deterministic brief (plus an
 * opt-in model summary) as the first message of a new thread linked to the source (`threads.link`, kind `handoff`).
 * External runtimes read the brief as their prompt like any first message, so the same path covers native → Claude
 * Code → Codex.
 */
export const handoffPlugin = (options: HandoffOptions = {}) =>
  definePlugin({
    id: 'handoff',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'handoff', migrations })
      const sql = yield* SqlClient.SqlClient
      const storage = (what: string) => (cause: { readonly message: string }) =>
        new HandoffFailure({ message: `${what}: ${cause.message}`, hint: 'Check that the installation database is writable, then retry.' })

      // `rowid` keeps handoffs of the same millisecond in the order they were made; their ids are random.
      const rowsWhere = (thread: string) =>
        sql`SELECT * FROM handoffs WHERE source_thread = ${thread} OR target_thread = ${thread} ORDER BY at DESC, rowid DESC`.pipe(
          Effect.flatMap(decodeRows),
          Effect.mapError(storage('read handoffs')),
          Effect.map(rows => rows.map(toHandoff)),
        )

      /** The agent and model the thread was last handed to, or none. */
      const ownerOf = (thread: string) =>
        sql`SELECT * FROM handoffs WHERE target_thread = ${thread} ORDER BY at DESC, rowid DESC LIMIT 1`.pipe(
          Effect.flatMap(decodeRows),
          Effect.mapError(storage('read handoffs')),
          Effect.map(rows => Option.map(Option.fromUndefinedOr(rows[0]), row => toHandoff(row).to)),
        )

      const messagesOf = (thread: string) =>
        Effect.flatMap(Kernel, kernel =>
          MessagePages.whole(input => kernel.invoke(messagesList, input), { query: { thread }, why: 'a handoff brief sums up the whole thread' }),
        ).pipe(Effect.mapError(failure('messages.list', 'Check the thread id with threads.get.')))

      const threadOf = (thread: string) =>
        Effect.flatMap(Kernel, kernel => kernel.invoke(threadsGet, { thread })).pipe(
          Effect.mapError(failure(`threads.get ${thread}`, 'Check the thread id with threads.list.')),
        )

      const fromOf = (thread: string, messages: ReadonlyArray<Message>) =>
        Effect.map(ownerOf(thread), owner =>
          Option.getOrElse(owner, (): AgentRef | null => {
            const last = messages.findLast(message => agentOf(message) !== undefined)
            const agent = last === undefined ? undefined : agentOf(last)
            return agent === undefined ? null : { agent, model: null }
          }),
        )

      /** The target agent must exist where an agent registry is loaded; without one, agent.run reports it later. */
      const checkAgent = (agent: string | undefined) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (agent === undefined || Option.isNone(yield* Effect.option(kernel.operation('agents.get')))) return
          yield* kernel.invokeEncoded('agents.get', { id: agent }).pipe(
            Effect.mapError(
              () =>
                new HandoffRefused({
                  message: `no agent "${agent}" is loaded`,
                  hint: 'Pick one from agents.list (`notre agents list`), or load its agent CLI.',
                }),
            ),
          )
        })

      const refuseActiveTurn = (thread: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation(runsList.id)))) return
          const active = yield* kernel.invoke(runsList, { threadId: thread, states: [...activeStates], limit: 1 }).pipe(Effect.orElseSucceed(() => []))
          const [run] = active
          if (run !== undefined)
            return yield* new HandoffRefused({
              message: `run ${run.runId} (${run.kind}) is ${run.state} on this thread`,
              hint: `Wait for it to finish or stop it (agent.interrupt, \`notre threads interrupt ${thread}\`), then hand off.`,
            })
        })

      /** The summarizer's text, when the input or the plugin options turn it on. Off by default: it spends tokens. */
      const modelSummaryOf = (input: { readonly enabled: boolean; readonly model: string | undefined; readonly brief: string }) =>
        Effect.gen(function* () {
          if (!input.enabled) return undefined
          const model = options.modelSummary?.model ?? input.model
          if (model === undefined)
            return yield* new HandoffRefused({
              message: 'a model summary needs a model',
              hint: 'Pass to.model, or set plugins.builtin.handoff.config.modelSummary.model; or drop modelSummary for the digest alone.',
            })
          const kernel = yield* Kernel
          const parts = yield* kernel
            .stream(modelsInvoke, {
              model,
              system:
                'You write handoff summaries for another coding agent. Be factual and brief: goal, decisions made, current state, open problems, next steps. Under 300 words. No preamble.',
              messages: [{ role: 'user', content: input.brief }],
            })
            .pipe(
              Stream.runCollect,
              Effect.mapError(failure(`models.invoke ${model}`, 'Check the model with `notre models list`, or hand off without modelSummary.')),
            )

          return parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')
        }).pipe(Effect.withSpan('handoff summarize', { attributes: { model: input.model ?? options.modelSummary?.model ?? null } }))

      /** Posts as the caller; an agent caller posts through the handoff on its behalf, since an agent never reads its own messages as input. */
      const post = (thread: string, parts: typeof messagesSend.input.Type.parts, source: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const send = kernel
            .invoke(messagesSend, { thread, parts })
            .pipe(Effect.mapError(failure('messages.send', 'Unarchive the thread, then hand off again.')))
          if (invocation.participant.kind !== 'agent') return yield* send
          const onBehalf: Participant = { id: `handoff:${source}`, kind: 'automation', onBehalfOf: invocation.participant }
          return yield* send.pipe(withInvocation({ ...invocation, participant: onBehalf }))
        })

      const listedAgents = Effect.gen(function* () {
        const kernel = yield* Kernel
        if (Option.isNone(yield* Effect.option(kernel.operation('agents.list')))) return []
        return yield* kernel.invokeEncoded('agents.list', {}).pipe(
          Effect.flatMap(decodeAgents),
          Effect.orElseSucceed(() => []),
        )
      })

      const storedRoute = (thread: string) => resolveSetting({ key: routeSetting, threadId: thread, schema: Schema.Json, threadOnly: true })

      /** The agent of the thread's latest turn, for an account-only handoff that keeps the same agent. */
      const latestAgentOf = (thread: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation(runsList.id)))) return undefined
          const runs = yield* kernel
            .invoke(runsList, { threadId: thread, limit: 1 })
            .pipe(Effect.mapError(failure('runs.list', 'Check the thread id with threads.get.')))

          return runs[0]?.agent?.id
        })

      /** Pins an account on a thread through `accounts.useForThread`, naming what to do next when it is refused. */
      const pinAccount = (thread: string, account: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation('accounts.useForThread'))))
            return yield* new HandoffFailure({
              message: 'accounts.useForThread failed: no accounts plugin is loaded',
              hint: 'Enable the ai-accounts plugin, or hand off without `to.account`.',
            })
          yield* kernel
            .invokeEncoded('accounts.useForThread', { thread, account })
            .pipe(
              Effect.asVoid,
              Effect.mapError(
                describe(
                  'pinning the account',
                  'Pick an account `notre accounts list` prints, turn on the ai-accounts plugin, or hand off without `to.account`.',
                ),
              ),
            )
        })

      /**
       * The model the thread is set to moves with its new owner. A model left from the owner before refuses each turn
       * the new one starts, and its messages stay unread (2026-12-25: six threads moved from Codex to Claude Code).
       * Answers how to put it back, for a move whose turn does not start.
       */
      const moveRoute = (thread: string, to: AgentRef) =>
        Effect.gen(function* () {
          const kept = yield* storedRoute(thread)
          const stored = Option.flatMap(kept, decodeRoute)
          if (Option.isNone(kept) || Option.isNone(stored)) return Effect.void
          const agents = yield* listedAgents
          const runtime = runtimeOf(agents, to.agent)
          const named = to.model === null || to.model.includes('/') || runtime == null ? to.model : `${runtime}/${to.model}`
          const stays = named === null ? targetTakes(agents, runtime, stored.value.model) : named === stored.value.model
          // An account nobody picked goes: the new owner's turn takes one that has room.
          const bound = (stored.value.account ?? null) !== null && stored.value.pickedBy !== 'person'
          if (stays && !bound) return Effect.void
          const kernel = yield* Kernel
          const at = { key: routeSetting, scope: 'thread', thread }
          const write = stays
            ? Participants.asPartOf('handoff')(
                kernel.invokeEncoded('config.set', { ...at, value: { model: stored.value.model, effort: null, ...withoutAccount(kept.value) } }),
              )
            : named?.includes('/') === true
              ? Participants.asPartOf('handoff')(kernel.invokeEncoded('config.set', { ...at, value: { model: named, account: null, effort: null } }))
              : Participants.asPartOf('handoff')(kernel.invokeEncoded('config.unset', at))
          yield* write.pipe(Effect.mapError(describe('moving the thread to the new model', 'Pick a model in the composer of the thread, then hand off again.')))

          return Participants.asPartOf('handoff')(kernel.invokeEncoded('config.set', { ...at, value: kept.value })).pipe(Effect.asVoid)
        })

      /** The turns of a thread that wait for a spent limit of the agent before. */
      const parkedTurns = (thread: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation(runsList.id)))) return []
          const waiting = yield* kernel
            .invoke(runsList, { threadId: thread, states: ['waiting'], limit: parkedLimit })
            .pipe(Effect.mapError(failure('runs.list', 'Hand off again.')))

          return waiting.flatMap(run => (QuotaWait.holds(run) ? [run.runId] : []))
        })

      /**
       * Starts the new owner's turn on the thread itself. Its turn reads what the one before was cut off in, so a turn that
       * still waits for the old owner's limit is ended once the new one runs, never before: a start that fails leaves it
       * waiting. An owner of the same agent joins that waiting turn instead of starting; `retry` replaces it.
       */
      const takeOver = (thread: string, to: AgentRef) =>
        Effect.gen(function* () {
          const parked = yield* parkedTurns(thread)
          const first = yield* startRun(thread, to, thread)
          if (first === null) return null
          const run = !first.started && parked.includes(first.runId) ? yield* startRun(thread, to, thread, { retry: true }) : first
          const kernel = yield* Kernel
          const started = run !== null && run.started ? run : null
          const reason = `the thread went on with ${to.agent ?? to.model ?? 'another agent'}`
          yield* Effect.forEach(
            started === null ? [] : parked.filter(runId => runId !== started.runId),
            runId =>
              kernel
                .invoke(runsCancel, { runId, reason })
                .pipe(Effect.catch(error => Effect.logWarning('handoff: a turn that waited for the agent before could not be ended', { runId, error }))),
            { discard: true },
          )

          return run
        })

      /**
       * Starts the target's turn. A handoff naming an agent but no model runs on the route the source thread picked, so
       * a new summarize thread never starts on a model nobody chose (plans/09-decisions.md).
       */
      const startRun = (thread: string, to: AgentRef, source: string, extra: { readonly retry?: boolean } = {}) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation('agent.run')))) return null
          const input: RunRequest = { threadId: thread, ...extra }
          if (to.agent !== null) input.agent = to.agent
          if (to.model !== null) input.model = to.model
          if (to.model === null && thread !== source) {
            const agents = yield* listedAgents
            const route = Option.filter(yield* storedRoute(source), value =>
              Option.match(decodeRoute(value), { onNone: () => true, onSome: stored => targetTakes(agents, runtimeOf(agents, to.agent), stored.model) }),
            )
            const model = yield* resolveSetting({ key: 'agent-loop.defaultModel', threadId: source, schema: Schema.String, threadOnly: true })
            if (Option.isSome(route)) input.route = route.value
            else if (Option.isSome(model)) input.model = model.value
          }
          return yield* kernel
            .invokeEncoded('agent.run', input)
            .pipe(
              Effect.flatMap(decodeRunOutput),
              Effect.mapError(describe('agent.run', `Start it yourself: \`notre chat ${thread}\` or agent.run { threadId: "${thread}" }.`)),
            )
        })

      const record = (handoff: Handoff) =>
        sql`INSERT INTO handoffs (id, mode, source_thread, target_thread, from_agent, from_model, to_agent, to_model, through_seq, by_participant, at)
          VALUES (${handoff.id}, ${handoff.mode}, ${handoff.sourceThreadId}, ${handoff.threadId}, ${handoff.from?.agent ?? null}, ${handoff.from?.model ?? null},
            ${handoff.to.agent}, ${handoff.to.model}, ${handoff.throughSeq}, ${handoff.by}, ${handoff.at})`.pipe(Effect.mapError(storage('record handoff')))

      /** A move whose turn did not start is no move: the thread keeps its owner and model, and says why. */
      const undo = (move: { readonly handoff: Handoff; readonly putRouteBack: Effect.Effect<void, unknown, Kernel>; readonly why: HandoffFailure }) =>
        Effect.all(
          [
            sql`DELETE FROM handoffs WHERE id = ${move.handoff.id}`,
            move.putRouteBack,
            post(
              move.handoff.threadId,
              [
                {
                  _tag: 'Text',
                  text: `The handoff did not happen, the thread stays with ${move.handoff.from?.agent ?? 'its agent'}: ${move.why.message.replace(/\.$/u, '')}. Next: ${move.why.hint}`,
                },
              ],
              move.handoff.threadId,
            ),
          ].map(step => Effect.catchCause(step, cause => Effect.logWarning('handoff: a failed move was not put back whole', cause))),
          { discard: true },
        )

      const briefFor = (input: {
        readonly thread: Thread
        readonly messages: ReadonlyArray<Message>
        readonly to: AgentRef | null
        readonly note: string | undefined
        readonly maxBytes: number | undefined
        readonly modelSummary?: string | undefined
      }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation

          return Brief.build({
            thread: input.thread,
            messages: input.messages,
            from: yield* fromOf(input.thread.id, input.messages),
            to: input.to,
            by: invocation.participant.id,
            note: input.note,
            modelSummary: input.modelSummary,
            maxBytes: input.maxBytes ?? options.maxBriefBytes,
          })
        })

      /** Whoever runs a thread runs with what it may do: an agent hands over its own thread or one below it, a person any. */
      const refuseElsewhere = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { participant, scope } = yield* CurrentInvocation
          if ((participant.kind !== 'agent' && participant.kind !== 'mcp') || threadId === scope.thread) return
          const { ancestors } = yield* kernel
            .invoke(threadsAncestry, { threadId })
            .pipe(Effect.mapError(failure('threads.ancestry', 'Check the threads plugin, then hand off again.')))
          if (ancestors.some(above => above.threadId === scope.thread)) return
          return yield* new HandoffRefused({
            message: `thread ${threadId} is neither the calling thread nor one below it`,
            hint: `To work with it, send that thread a message (agents.send { to: "thread:${threadId}" }), or ask a person to hand it off.`,
          })
        })

      const handoff = (input: typeof threadsHandoff.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const source = yield* threadOf(input.threadId)
          if (source.archivedAt !== null && input.mode === 'continue')
            return yield* new HandoffRefused({
              message: `thread ${source.id} is archived`,
              hint: `Unarchive it (\`notre threads unarchive ${source.id}\`), or hand off with mode "summarize" to continue in a new thread.`,
            })
          if (input.mode === 'continue') yield* refuseElsewhere(source.id)
          const messages = yield* messagesOf(source.id)
          const from = yield* fromOf(source.id, messages)
          const targetAgent = input.to.agent ?? (input.to.account === undefined ? undefined : (from?.agent ?? (yield* latestAgentOf(source.id)) ?? undefined))
          if (input.to.account !== undefined && targetAgent === undefined)
            return yield* new HandoffRefused({
              message: `no agent is known for thread ${source.id}, so account ${input.to.account} has no agent to run`,
              hint: 'Name the agent with to.agent, or run a turn on the thread first.',
            })
          yield* checkAgent(targetAgent)
          const to: AgentRef = { agent: targetAgent ?? null, model: input.to.model ?? null }
          const at = yield* Clock.currentTimeMillis
          const throughSeq = messages.at(-1)?.seq ?? 0
          const id = WallClock.randomId()
          const marker = {
            _tag: 'Extension' as const,
            kind: 'handoff',
            data: { handoffId: id, mode: input.mode, sourceThreadId: source.id, throughSeq, from, to },
          }

          if (input.mode === 'continue') {
            yield* refuseActiveTurn(source.id)
            if (input.to.account !== undefined) yield* pinAccount(source.id, input.to.account)
            const handoff: Handoff = {
              id,
              mode: 'continue',
              sourceThreadId: source.id,
              threadId: source.id,
              from,
              to,
              throughSeq,
              by: invocation.participant.id,
              at,
            }
            const putRouteBack = yield* moveRoute(source.id, to)
            yield* record(handoff)
            const text =
              input.note ??
              `Handoff: ${to.agent ?? 'the agent'}${to.model === null ? '' : ` (${to.model})`} continues this thread from here. The messages above are the history so far.`
            const message = yield* post(source.id, [{ _tag: 'Text', text }, marker], source.id)
            const run = input.run === false ? null : yield* takeOver(source.id, to).pipe(Effect.tapError(error => undo({ handoff, putRouteBack, why: error })))
            return {
              handoff,
              messageSeq: message.seq,
              runId: run?.runId ?? null,
              started: run?.started ?? false,
              next:
                run === null
                  ? `Thread ${source.id} now goes to ${to.agent ?? to.model}; \`notre chat ${source.id}\` runs it.`
                  : `Thread ${source.id} now goes to ${to.agent ?? to.model}: run ${run.runId}. Hand off again to switch back.`,
            }
          }

          const deterministic = yield* briefFor({ thread: source, messages, to, note: input.note, maxBytes: input.maxBriefBytes })
          const summary = yield* modelSummaryOf({
            enabled: input.modelSummary ?? options.modelSummary?.enabled ?? false,
            model: input.to.model,
            brief: deterministic.brief,
          })
          const brief =
            summary === undefined
              ? deterministic
              : yield* briefFor({ thread: source, messages, to, note: input.note, maxBytes: input.maxBriefBytes, modelSummary: summary })
          const target = yield* kernel
            .invoke(
              threadsCreate,
              // Named at the create, so a source the caller may not start a thread from leaves none behind.
              { title: handoffTitle(source.title), parent: source.id, ...(source.project === null ? {} : { project: source.project }) },
            )
            .pipe(
              Effect.mapError(error =>
                failure(
                  'threads.create',
                  error._tag === 'ThreadParentRefused'
                    ? 'Hand off your own thread, or ask a person to hand off this one.'
                    : 'Check the threads plugin, then hand off again.',
                )(error),
              ),
            )
          if (input.to.account !== undefined) yield* pinAccount(target.id, input.to.account)
          yield* kernel
            .invoke(threadsLink, { threadId: target.id, parentId: source.id, kind: 'handoff', seq: throughSeq })
            .pipe(Effect.mapError(failure('threads.link', 'Load a threads plugin with threads.link (0.3.0 or later).')))
          const handoff: Handoff = {
            id,
            mode: 'summarize',
            sourceThreadId: source.id,
            threadId: target.id,
            from,
            to,
            throughSeq,
            by: invocation.participant.id,
            at,
          }
          yield* record(handoff)
          const message = yield* post(target.id, [{ _tag: 'Text', text: brief.brief }, marker], source.id)
          const run = input.run === false ? null : yield* startRun(target.id, to, source.id)

          return {
            handoff,
            messageSeq: message.seq,
            runId: run?.runId ?? null,
            started: run?.started ?? false,
            next:
              run === null
                ? `New thread ${target.id} holds the brief (${brief.bytes} bytes, ${brief.omitted} message(s) left in the source); \`notre chat ${target.id}\` runs it.`
                : `New thread ${target.id} holds the brief (${brief.bytes} bytes); run ${run.runId} works on it. The source thread is unchanged.`,
          }
        }).pipe(Effect.withSpan('handoff start', { attributes: { mode: input.mode, agent: input.to.agent ?? null, model: input.to.model ?? null } }))

      /**
       * The seam this plugin adds to the agent loop without touching it: `agent.run` without an agent goes to the thread's
       * handoff owner. Re-invoked through the kernel so the owner's impl (an external runtime keyed on its agent id)
       * resolves; a call that names its agent is never redirected.
       */
      const ownerRouting = contributeEach({
        select: operation => operation.id === 'agent.run',
        build: () => ({
          phase: 'around',
          name: 'handoff-owner',
          band: 'policy',
          wrap: next => input => {
            // `agent.run` is unary: its next step is an Effect, never a Stream.
            const unary = (value: typeof input) => {
              const result = next(value)
              return Effect.isEffect(result) ? result : Effect.die('agent.run is unary')
            }
            return Effect.gen(function* () {
              const decoded = decodeRunInput(input)
              if (Option.isNone(decoded) || decoded.value.agent !== undefined) return yield* unary(input)
              const owner = yield* ownerOf(decoded.value.threadId).pipe(Effect.orElseSucceed(() => Option.none<AgentRef>()))
              if (Option.isNone(owner)) return yield* unary(input)
              const model = decoded.value.model ?? owner.value.model ?? undefined
              const withModel = model === undefined ? input : { ...input, model }
              if (owner.value.agent === null) return yield* unary(withModel)
              const kernel = yield* Kernel
              const operation = yield* kernel.operation('agent.run')
              if (!isUnaryOperation(operation)) return yield* unary(input)
              return yield* kernel.invoke(operation, { ...withModel, agent: owner.value.agent })
            })
          },
        }),
      })

      return [
        contribute(threadsHandoff).impl({ name: 'handoff', run: handoff }),
        contributeUi({ plugin: 'handoff', entries: [handoffCommand] }),
        contribute(handoffBrief).impl({
          name: 'handoff',
          run: input =>
            Effect.gen(function* () {
              const thread = yield* threadOf(input.threadId)
              return yield* briefFor({ thread, messages: yield* messagesOf(thread.id), to: refOf(input.to), note: input.note, maxBytes: input.maxBriefBytes })
            }),
        }),
        contribute(handoffList).impl({
          name: 'handoff',
          run: input =>
            Effect.gen(function* () {
              yield* threadOf(input.threadId)

              return { owner: Option.getOrNull(yield* ownerOf(input.threadId)), handoffs: yield* rowsWhere(input.threadId) }
            }),
        }),
        ownerRouting,
        ...[exposeTools({ name: 'handoff', entries: handoffExposures })].map(whenLoaded),
      ]
    }),
  })
