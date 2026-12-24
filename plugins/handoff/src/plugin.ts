import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { isUnaryOperation } from '@notrecode/kernel/operation-kind'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi, type UiContribution } from '@notrecode/runtime-contracts/ui'
import { modelsInvoke } from '@notrecode/models/contracts'
import { runsList } from '@notrecode/runs/contracts'
import { type Migration, migrate } from '@notrecode/storage'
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
}
const AgentRunOutput = Schema.Struct({ runId: Schema.String, started: Schema.Boolean })
const decodeRunOutput = Schema.decodeUnknownEffect(AgentRunOutput)

const InnerFailure = Schema.Struct({ _tag: Schema.String, message: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) })
const decodeInner = Schema.decodeUnknownOption(InnerFailure)

/** A by-id call fails with `OperationFailed` wrapping the operation's own error: name that one and keep its hint. */
const describe = (what: string, fallbackHint: string) => (error: { readonly _tag: string; readonly error?: unknown }) => {
  const inner = decodeInner(error.error)
  return new HandoffFailure({
    message: `${what} failed: ${Option.match(inner, { onNone: () => error._tag, onSome: value => `${value._tag}${value.message === undefined ? '' : `: ${value.message}`}` })}`,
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
  description: 'Hand this thread to another agent, runtime or model.',
  icon: 'arrowRight',
  section: 'thread',
  run: { _tag: 'Page', command: 'page.palette.tool', input: { operation: 'threads.handoff' } },
  terminal: { _tag: 'Operation', operation: 'threads.handoff', input: { threadId: '{threadId}', mode: 'summarize' } },
  opens: 'handoff.threadId',
  needsThread: true,
} satisfies UiContribution

/**
 * Hand a thread to another agent, runtime or model (G16): `continue` keeps the thread and records its new owner, which an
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

      const rowsWhere = (thread: string) =>
        sql`SELECT * FROM handoffs WHERE source_thread = ${thread} OR target_thread = ${thread} ORDER BY at DESC, id DESC`.pipe(
          Effect.flatMap(decodeRows),
          Effect.mapError(storage('read handoffs')),
          Effect.map(rows => rows.map(toHandoff)),
        )

      /** The agent and model the thread was last handed to, or none. */
      const ownerOf = (thread: string) =>
        sql`SELECT * FROM handoffs WHERE target_thread = ${thread} ORDER BY at DESC, id DESC LIMIT 1`.pipe(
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
                  hint: 'Pick one from agents.list (`notre agents list`), or load its runtime.',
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

      /**
       * Starts the target's turn. A handoff naming an agent but no model runs on the route the source thread picked, so
       * a new summarize thread never starts on a model nobody chose (plans/09-decisions.md).
       */
      const startRun = (thread: string, to: AgentRef, source: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation('agent.run')))) return null
          const input: RunRequest = { threadId: thread }
          if (to.agent !== null) input.agent = to.agent
          if (to.model !== null) input.model = to.model
          if (to.model === null && thread !== source) {
            const route = yield* resolveSetting({ key: 'agent-loop.modelRoute', threadId: source, schema: Schema.Json, threadOnly: true })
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
          yield* checkAgent(input.to.agent)
          const messages = yield* messagesOf(source.id)
          const from = yield* fromOf(source.id, messages)
          const to: AgentRef = { agent: input.to.agent ?? null, model: input.to.model ?? null }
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
            yield* record(handoff)
            const text =
              input.note ??
              `Handoff: ${to.agent ?? 'the agent'}${to.model === null ? '' : ` (${to.model})`} continues this thread from here. The messages above are the history so far.`
            const message = yield* post(source.id, [{ _tag: 'Text', text }, marker], source.id)
            const run = input.run === false ? null : yield* startRun(source.id, to, source.id)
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
              source.project === null ? { title: handoffTitle(source.title) } : { title: handoffTitle(source.title), project: source.project },
            )
            .pipe(Effect.mapError(failure('threads.create', 'Check the threads plugin, then hand off again.')))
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
