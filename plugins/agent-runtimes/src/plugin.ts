import {
  agentEventsTopic,
  type AgentInfo,
  AgentLoopFailure,
  AgentNotFound,
  agentInterrupt,
  agentRun,
  agentsGet,
  agentSteer,
  agentsList,
  NothingToRun,
  SteerUnsupported,
} from '@maocode/agent-loop'
import { EventBus } from '@maocode/events-bus'
import { contribute, CurrentInvocation, definePlugin, Kernel, whenLoaded } from '@maocode/kernel'
import { runKind, runsCancel, runsGet, runsList, runsStart, type RunSummary, runsWatch } from '@maocode/runs'
import { messagesSend, ThreadArchived, threadsGet } from '@maocode/threads/contracts'
import { ChildProcessSpawner } from 'effect/process'
import { workspaceRoot } from '@maocode/tools-core/contracts'
import { resolveSetting } from '@maocode/runtime-contracts/config-resolve'
import { contributeUi } from '@maocode/runtime-contracts/ui'
import { Config, Effect, FileSystem, Option, Path, Schema, Semaphore, Stream } from 'effect'
import {
  type ExternalAgentDefinition,
  ExternalAgentDefinition as ExternalAgentDefinitionSchema,
  type ExternalProtocol,
  agentExternalModels,
  externalTurnKindOf,
  type ExternalModelCatalog,
  ExternalReasoningEffort,
  ExternalTurnInput,
  ExternalTurnOutput,
  harnessProcesses,
  harnessVersionTargets,
  protocolRegistry,
  UnknownProtocol,
  vibeProtocolId,
} from '@maocode/agent-runtime-contracts'
import { ExternalThreadHistory } from './history.ts'
import { cliModel, Protocols } from './protocols.ts'
import { McpGateway, PlainChatRoot } from './mcp-gateway.ts'
import { cliToolViews } from './tool-views.ts'
import { externalTurnBody } from './turn.ts'
import { cliInstalled } from './cli-installed.ts'
import { CliLedger, makeCliLedger } from './cli-ledger.ts'
import { RunStates } from '@maocode/runs/contracts'

const activeStates = ['queued', 'running', 'waitingApproval', 'waiting', 'paused'] as const
const runErrorTags = ['RunNotFound', 'UnknownRunKind', 'RunStateConflict', 'JournalError', 'StaleEpoch'] as const

const runsFailure = (error: { readonly _tag: string }) =>
  new AgentLoopFailure({ message: `runs failed: ${error._tag}`, hint: 'Inspect the run with runs.get or runs.list, then retry.' })

const decodeTurnInput = Schema.decodeUnknownOption(ExternalTurnInput)

/**
 * The installation's strict quota mode: a turn checks an account's own reading before it starts a CLI, waits on disk for
 * the reset a spent plan names, and never runs the CLI's ambient login. Read once per claim, then carried by the turn.
 */
const externalQuotaHolds = 'MAOCODE_EXTERNAL_QUOTA_HOLDS'

/** The executor a turn runs as: the worker that holds `account`, that account, and the model it was asked for. */
type TurnExecution = (typeof ExternalTurnInput.Type)['execution']

/** This process's claim on one thread's turn, taken before the journal has the row. */
interface TurnClaim {
  readonly runId: string
  readonly execution: TurnExecution
}

/** What a call may join: a turn this process claimed but has not recorded yet, or one the journal already holds. */
interface JoinedTurn {
  readonly runId: string
  readonly state: RunSummary['state']
  readonly execution: TurnExecution
}

/** After this agent claimed or started a run for the thread, a later call joins it instead of spawning a second CLI. */
const activeRun = (threadId: string, agent: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const runs = yield* kernel
      .invoke(runsList, { kind: externalTurnKindOf(agent), threadId, states: [...activeStates], limit: 10 })
      .pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))
    for (const run of runs) {
      const detail = yield* kernel.invoke(runsGet, { runId: run.runId }).pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))
      const input = decodeTurnInput(detail.input)
      if (input._tag === 'Some' && input.value.agent === agent)
        return { runId: run.runId, state: run.state, execution: input.value.execution } satisfies JoinedTurn
    }
    return null
  })

/**
 * Whether a caller naming `asked` joins `recorded`: the same worker, the same account and the same requested model. An
 * absent recorded binding is no match, because nothing proves the turn runs where the caller asked.
 */
const sameExecution = (asked: NonNullable<TurnExecution>, recorded: TurnExecution) =>
  recorded !== undefined && recorded.workerId === asked.workerId && recorded.account === asked.account && recorded.model === asked.model

/** The state of a claimed turn: the journal's once it recorded the row, `queued` while it has not. */
const claimedState = (runId: string) =>
  Effect.fn('claimed turn read')(function* () {
    const kernel = yield* Kernel
    return yield* kernel.invoke(runsGet, { runId }).pipe(
      Effect.map(run => run.state),
      Effect.catchTag('RunNotFound', () => Effect.succeed<RunSummary['state']>('queued')),
      Effect.catchTag(['UnknownRunKind', 'RunStateConflict', 'JournalError', 'StaleEpoch'], error => Effect.fail(runsFailure(error))),
    )
  })()

/** The one refusal a mismatched join gets: the run that holds the thread, how to watch it, and no second CLI. */
const joinRefusal = (runId: string, asked: NonNullable<TurnExecution>, recorded: TurnExecution) =>
  new AgentLoopFailure({
    message:
      recorded === undefined
        ? `run ${runId} already holds this thread and recorded no executor, so a turn bound to ${asked.account} on ${asked.workerId} was not started`
        : `run ${runId} already holds this thread as ${recorded.account} on ${recorded.workerId}, so a turn bound to ${asked.account} on ${asked.workerId} was not started`,
    hint: `Watch run ${runId} with runs.watch and inspect the executor it recorded with runs.get, or call agent.run without \`execution\` to join it as it already runs.`,
  })

const infoOf = (definition: ExternalAgentDefinition): AgentInfo => ({
  id: definition.id,
  description: definition.description,
  model: definition.model ?? null,
  systemPrompt: '',
  // The CLI runs its own tools; maocode offers it none, and includes no maocode prompt.
  tools: [],
  approvalMode: 'inherit',
  maxSteps: 50,
  isDefault: false,
  // A native model id cannot run here: the CLI takes only its own provider's ids, and its ids run nowhere else.
  external: true,
})

/**
 * The model choice a journaled turn carries: an absent `model`/`selectedModel` is a turn that selected none, which is not
 * the same as one that selected a value, so each is left out rather than written as undefined.
 */
const choiceOf = (model: string | undefined, selectedModel: string | undefined): Pick<typeof ExternalTurnInput.Type, 'model' | 'selectedModel'> => {
  if (model !== undefined && selectedModel !== undefined) return { model, selectedModel }
  if (model !== undefined) return { model }
  if (selectedModel !== undefined) return { selectedModel }
  return {}
}

/** What `config.get` answers for the selected default agent: the first setting's value, by scope precedence. */
const DefaultAgentView = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Unknown })) })

/**
 * The agent an unnamed turn runs (`agent-loop.defaultAgent`); `default` when the config plugin is not loaded. The native
 * loop keeps its own id and hands the turn over, so the runtime marks itself default from this one setting.
 */
const selectedDefaultAgent = Effect.gen(function* () {
  const kernel = yield* Kernel
  const read = yield* Effect.option(kernel.invokeEncoded('config.get', { key: 'agent-loop.defaultAgent' }))
  const value = Option.flatMap(read, Schema.decodeUnknownOption(DefaultAgentView)).pipe(
    Option.flatMap(decoded => Option.fromNullishOr(decoded.settings[0]?.value)),
  )
  return Option.isSome(value) && typeof value.value === 'string' ? value.value : 'default'
})

/**
 * The generic external-agent runtime: one `agent.run` impl for `definition.id`, its own `agent.external.<id>` run kind, an
 * `agents.list`/`agents.get` entry, and an `agent.interrupt` that kills the CLI's process group. The two built-ins
 * (`claudeCodeRuntime`, `codexRuntime`) only choose the protocol, id and defaults. The protocols it may name come from
 * the `Protocols` layer; `extra.protocols` adds to them for this one runtime, for a test or a one-off adapter.
 */
export const externalAgentPlugin = (options: ExternalAgentDefinition, extra?: { readonly protocols?: ReadonlyArray<ExternalProtocol> }) =>
  definePlugin({
    id: `agent-runtimes-${options.id}`,
    version: '0.1.0',
    setup: Effect.gen(function* () {
      const definition = yield* Schema.decodeUnknownEffect(ExternalAgentDefinitionSchema)(options)
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const bus = yield* EventBus
      // A CLI whose stream cannot name its session or its usage writes a report file instead: its directory and its
      // contents are the caller's filesystem, once per attempt.
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const forkScope = yield* Effect.scope
      // The protocols this boot resolves, from the layer (`Protocols` defaults to the five adapters), plus any a caller
      // hands this one runtime: a provider adds itself instead of editing the built-ins.
      const registry = protocolRegistry([...(yield* Protocols), ...(extra?.protocols ?? [])])
      const resolved = registry.of(definition.protocol)
      if (Option.isNone(resolved))
        return yield* new UnknownProtocol({
          protocol: definition.protocol,
          known: registry.known(),
          hint: `Set this runtime's protocol to one of the loaded ids (${registry.known().join(', ')}), or pass the protocol that speaks this CLI.`,
        })
      const protocol = resolved.value
      const binary = definition.binary ?? protocol.binary
      const args = definition.args ?? []
      /** How to stop each CLI this process started, by run. */
      const kills = new Map<string, Effect.Effect<void>>()
      /** Each CLI this process runs on this machine, by run: `harness.processes` names its thread to the host dashboard. */
      const cliProcesses = new Map<string, (typeof harnessProcesses.output.Type)[number]>()
      const locks = new Map<string, Semaphore.Semaphore>()
      const lockFor = (threadId: string) => {
        const lock = locks.get(threadId) ?? Semaphore.makeUnsafe(1)
        locks.set(threadId, lock)
        return lock
      }
      /**
       * The thread's turn as this process claimed it: taken under the thread lock before `runs.start` records the row, so
       * two callers that arrive together join one claim instead of consuming the same prompt twice.
       */
      const claims = new Map<string, TurnClaim>()
      /** Drops a thread's claim only when it is still that claim's run: the journal owns it once the row exists. */
      const releaseClaim = (threadId: string, runId: string) => {
        if (claims.get(threadId)?.runId === runId) claims.delete(threadId)
      }
      const info = infoOf(definition)
      // Probed at most once a minute: a CLI installed while maocode runs shows up without a restart.
      const installed = yield* Effect.cachedWithTTL(cliInstalled({ fs: fileSystem, path })(binary), '1 minute')
      const kind = externalTurnKindOf(definition.id)
      // Before any turn of this boot: groups a killed server left running are stopped, and every new one is written down.
      const ledger = yield* makeCliLedger({ fs: fileSystem, path, runtime: definition.id, scope: forkScope })
      const body = externalTurnBody({
        binary,
        args,
        protocol,
        model: definition.model,
        accountAttempts: definition.accountAttempts ?? 3,
        auth: definition.auth ?? 'cli',
        // Only a remote turn runs it: a local CLI starts in the workspace it already installed its dependencies in.
        remoteSetup: definition.remoteSetup,
        /** Four hours: a worker turn survives a long build, and a lost worker still leaves a limit that ends it. */
        remoteTurnTimeoutMs: definition.remoteTurnTimeoutMs ?? 14_400_000,
        globalInstructions: definition.globalInstructions ?? true,
        mcpGateway: yield* McpGateway,
        plainChatRoot: yield* PlainChatRoot,
        publish: event => bus.publish(agentEventsTopic, event),
        spawner,
        fileSystem,
        path,
        register: run => {
          kills.set(run.runId, run.started.kill)
          if (run.started.pid === null) return
          cliProcesses.set(run.runId, { pid: run.started.pid, agent: definition.id, thread: run.thread, runId: run.runId })
          // A keeper's CLI outlives this server on purpose: the next boot re-attaches to it, never stops it.
          if (run.started.kept !== true) ledger.record(run.started.pid, run.runId)
        },
        keeperHome: (yield* CliLedger).home,
        unregister: runId => {
          const pid = cliProcesses.get(runId)?.pid
          if (pid !== undefined) ledger.forget(pid)
          kills.delete(runId)
          cliProcesses.delete(runId)
        },
      })

      const start = (input: typeof agentRun.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (input.agent !== definition.id)
            return yield* new AgentNotFound({
              agent: input.agent ?? 'default',
              known: [definition.id],
              hint: `Call agent.run with agent: "${definition.id}", or load the runtime that serves that agent.`,
            })
          const caller = yield* CurrentInvocation
          if (Option.isNone(yield* Effect.option(kernel.operation(workspaceRoot.id))))
            return yield* new AgentLoopFailure({
              message: 'workspace.root is not registered, so there is no directory to run the external agent in',
              hint: 'Load a workspace plugin (workspace-jj or tools-core) before calling agent.run.',
            })
          const thread = yield* kernel.invoke(threadsGet, { thread: input.threadId })
          if (thread.archivedAt !== null)
            return yield* new ThreadArchived({ thread: thread.id, hint: 'Unarchive the thread with threads.unarchive, then retry.' })
          // Strict quota is an installation's choice and is frozen here, before the claim: a replay after a restart keeps
          // the mode the turn was claimed in, whatever the environment says by then.
          const strictQuota = yield* Config.Boolean(externalQuotaHolds).pipe(
            Config.withDefault(false),
            Effect.orElseSucceed(() => false),
          )
          const claimed = yield* lockFor(thread.id).withPermit(
            Effect.gen(function* () {
              // The claim under this lock is read before the journal: a caller that arrives while the first one is waiting
              // for `runs.start` to record its row finds no run yet, and must join that claim instead of claiming again.
              const pending = claims.get(thread.id)
              const running: JoinedTurn | null =
                pending === undefined
                  ? yield* activeRun(thread.id, definition.id)
                  : { runId: pending.runId, state: yield* claimedState(pending.runId), execution: pending.execution }
              if (running !== null) {
                if (input.execution !== undefined && !sameExecution(input.execution, running.execution))
                  return yield* joinRefusal(running.runId, input.execution, running.execution)
                return { _tag: 'Joined' as const, ...running }
              }
              const messages = yield* ExternalThreadHistory.messages(thread.id)
              const after = ExternalThreadHistory.lastOwnSeq(messages, definition.id)
              const through = ExternalThreadHistory.pendingThrough(messages, { after, agent: definition.id })
              if (through === null)
                return yield* new NothingToRun({
                  thread: thread.id,
                  hint: 'Post a message with messages.send (or agent.steer), then call agent.run.',
                })
              // The thread's own `agent-loop.defaultModel` selects the model when the caller names none, read here at the
              // turn's boundary: this turn runs what the thread asked for, not what the next one sets.
              const selected = yield* resolveSetting({ key: 'agent-loop.defaultModel', threadId: thread.id, schema: Schema.String, threadOnly: true })
              const ambient = Option.getOrUndefined(selected)
              // An ambient default from another provider is dropped here, not refused: a thread can hold `opencode-go/…`
              // while this runtime runs its own model (a Claude login beside an opencode-go key), and the runtime's model
              // is what an unasked turn runs. Only the thread's own namespace is kept — never dropped silently as if it
              // were absent — and an explicit `agent.run { model }` is still refused by the turn when it is foreign.
              const selectedModel = ambient === undefined || Option.isSome(cliModel(definition.id, ambient)) ? ambient : undefined
              // The effort a native turn on this thread would ask for: the caller's, else the thread's setting (and the
              // project's and installation's under it), frozen with the turn like its model.
              const effort =
                input.reasoningEffort ??
                Option.getOrUndefined(yield* resolveSetting({ key: 'agent-loop.reasoningEffort', threadId: thread.id, schema: ExternalReasoningEffort }))
              const stored = definition.resume === false || input.freshSession === true ? null : ExternalThreadHistory.session(messages, definition.id)
              // A CLI that takes a model only when it opens a session (Vibe) keeps running the one that session started
              // with: a different requested model starts a fresh session instead of running the previous model unasked.
              const asked = input.model ?? selectedModel
              const requested = asked === undefined ? undefined : Option.getOrUndefined(cliModel(definition.id, asked))
              const session = stored !== null && definition.protocol === vibeProtocolId && requested !== undefined && stored.model !== requested ? null : stored
              const runId = input.runId ?? crypto.randomUUID()
              // The claim is recorded before the lock is released, with the binding it runs as, so the next caller joins
              // this run id and this executor rather than the empty journal.
              claims.set(thread.id, { runId, execution: input.execution })
              return {
                _tag: 'Claimed' as const,
                runId,
                after,
                through,
                session,
                selectedModel,
                effort,
                spent: session === null ? null : ExternalThreadHistory.spent(messages, definition.id, session.sessionId),
              }
            }),
          )
          if (claimed._tag === 'Joined') return { runId: claimed.runId, started: false, state: claimed.state }
          /** The model choice the turn froze: it rides along only when one was made, so an unselected model stays unset. */
          const choice = choiceOf(input.model, claimed.selectedModel)
          const unbound: typeof ExternalTurnInput.Type = {
            threadId: thread.id,
            agent: definition.id,
            user: caller.participant,
            after: claimed.after,
            through: claimed.through,
            sessionId: claimed.session?.sessionId ?? null,
            sessionAccount: claimed.session?.account ?? null,
          }
          // The account and worker this turn must run as, journaled with the turn so a replay reads the same binding.
          const opened: typeof ExternalTurnInput.Type = input.execution === undefined ? unbound : { ...unbound, execution: input.execution }
          // A CLI that refuses `--model` on a resume keeps running the alias the session was opened with: the turn
          // carries it, so its messages, its usage and the next marker name that alias and not the runtime's default.
          const session = claimed.session?.model
          const modelled = session === null || session === undefined ? opened : { ...opened, sessionModel: session }
          const based = claimed.spent === null ? modelled : { ...modelled, sessionSpent: claimed.spent }
          const chosen: typeof ExternalTurnInput.Type = { ...based, ...choice }
          const plainTurn: typeof ExternalTurnInput.Type = claimed.effort === undefined ? chosen : { ...chosen, reasoningEffort: claimed.effort }
          // The thread's project rides along so the usage it records is grouped under it.
          const basedTurn: typeof ExternalTurnInput.Type = thread.project === null ? plainTurn : { ...plainTurn, project: thread.project }
          const turn: typeof ExternalTurnInput.Type = strictQuota ? { ...basedTurn, strictQuota: true } : basedTurn
          const startRun = kernel.invoke(runsStart, { kind, input: turn, threadId: thread.id, runId: claimed.runId }).pipe(
            Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))),
            // The claim lives until the journal owns the turn: recorded, this run needs no claim (activeRun finds it), and a
            // refusal or an interrupt before that clears it so the next caller claims a new turn instead of joining nothing.
            Effect.ensuring(Effect.sync(() => releaseClaim(thread.id, claimed.runId))),
          )
          if (input.wait !== true) {
            yield* Effect.forkIn(
              startRun.pipe(Effect.catchCause(cause => Effect.logWarning('external agent turn failed outside its run; inspect it with runs.get', cause))),
              forkScope,
            )
            return { runId: claimed.runId, started: true, state: 'queued' as const }
          }
          const run: RunSummary = yield* startRun
          return { runId: run.runId, started: true, state: run.state }
        })

      // The CLI's own tools read like maocode's in the timeline: this runtime declares its protocol's rows.
      const views = cliToolViews(`agent-runtimes-${options.id}`, protocol)
      return [
        ...(views.length === 0 ? [] : [contributeUi({ plugin: `agent-runtimes-${options.id}`, entries: views })]),
        whenLoaded(
          contribute(harnessProcesses).finalize({
            name: definition.id,
            map: recorded => Effect.sync(() => [...recorded, ...cliProcesses.values()]),
          }),
        ),
        whenLoaded(
          contribute(harnessVersionTargets).finalize({
            name: definition.id,
            map: targets => Effect.succeed([...targets, { agent: definition.id, protocol: definition.protocol, binary, args }]),
          }),
        ),
        ...runKind({
          kind,
          description: 'One external agent CLI turn on a thread: spawn the CLI in the workspace, post its output, record its usage.',
          input: ExternalTurnInput,
          output: ExternalTurnOutput,
          startOperation: agentRun.id,
          // The CLI runs on the owner's subscription login: only a caller rooted at the owner starts it, never a grant.
          ownerOnly: true,
          run: body,
        }),
        contribute(agentRun).impl({
          name: definition.id,
          strength: 'normal',
          match: { keys: [definition.id] },
          run: start,
        }),
        /**
         * This runtime's row, and — when the caller asked (`includeModels: true`) — this CLI's own model ids on it, read
         * through the account plugin's seam: a picker then offers a (agent, model) pair the CLI can run, instead of a name
         * it may refuse. The read decorates the row this finalize publishes, so it runs after the list exists and never
         * on a plain list, whichever plugin put the row there and whatever an installation without an account plugin
         * answers.
         */
        contribute(agentsList).finalize({
          name: definition.id,
          map: (agents, input) =>
            Effect.gen(function* () {
              // `agent-loop.defaultAgent` selects this runtime's agent by id: add its entry and mark it the default where
              // the caller reads it, leaving every other entry as its own plugin described it.
              const selected = yield* selectedDefaultAgent
              const listed = agents.some(agent => agent.id === definition.id) ? agents : [...agents, { ...info, isDefault: selected === definition.id }]
              const available = yield* installed
              const marked = listed.map(agent => {
                const isDefault = selected === definition.id ? agent.id === definition.id : agent.isDefault
                return agent.id === definition.id ? { ...agent, isDefault, available } : isDefault === agent.isDefault ? agent : { ...agent, isDefault }
              })
              if (input.includeModels !== true) return marked
              const kernel = yield* Kernel
              const knows = Option.isSome(yield* Effect.option(kernel.operation(agentExternalModels.id)))
              if (!knows) return marked
              const catalog = yield* kernel
                .invoke(agentExternalModels, { agent: definition.id, read: input.readModels === true })
                .pipe(Effect.orElseSucceed((): ExternalModelCatalog => ({ choices: [], state: 'unavailable', detail: 'the catalog read failed' })))
              return marked.map(row =>
                row.id === definition.id ? { ...row, modelChoices: catalog.choices, modelCatalog: { state: catalog.state, detail: catalog.detail } } : row,
              )
            }),
        }),
        contribute(agentsGet).around({
          name: definition.id,
          band: 'policy',
          wrap: next => input =>
            input.id === definition.id ? Effect.map(selectedDefaultAgent, selected => ({ ...info, isDefault: selected === definition.id })) : next(input),
        }),
        /**
         * A CLI turn reads its prompt once, at spawn (stdin is closed after it), so its next safe point is the end of the
         * turn: the message is posted now and a follow-up turn, resuming the same CLI session, starts once this one
         * settles. `now` would need the CLI to accept input mid-turn, which `claude -p` and `codex exec` do not.
         */
        contribute(agentSteer).around({
          name: definition.id,
          band: 'policy',
          wrap: next => input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const detail = yield* kernel
                .invoke(runsGet, { runId: input.runId })
                .pipe(Effect.catchTag(runErrorTags, error => (error._tag === 'RunNotFound' ? Effect.succeed(null) : Effect.fail(runsFailure(error)))))
              if (detail === null || detail.kind !== kind) return yield* next(input)
              const mode = input.mode ?? 'next-step'
              if (mode === 'now')
                return yield* new SteerUnsupported({
                  runId: input.runId,
                  mode,
                  hint: `${definition.id} reads its prompt only when it starts; steer with mode "next-step" (the message starts the next turn), or agent.interrupt the run and send it.`,
                })
              const turn = decodeTurnInput(detail.input)
              if (turn._tag === 'None') return yield* next(input)
              const threadId = turn.value.threadId
              /** The turn that answers the steering message: it keeps the explicit model the journaled turn was asked for. */
              const nextTurn = (thread: string, model: string | undefined): typeof agentRun.input.Type =>
                model === undefined ? { threadId: thread, agent: definition.id } : { threadId: thread, agent: definition.id, model }
              const message = yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: input.text }] })
              const sent = { messageSeq: message.seq, messageId: message.id, mode }
              if (activeStates.some(state => state === detail.state)) {
                const followUp = kernel.stream(runsWatch, { runId: input.runId }).pipe(
                  Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
                  Stream.runHead,
                  // The follow-up answers the same request: an explicit model is kept for it, and a thread with none
                  // resolves the setting it has by then.
                  Effect.andThen(start(nextTurn(threadId, turn.value.model))),
                  Effect.catchCause(cause => Effect.logWarning('the follow-up turn for a steering message did not start; call agent.run', { cause })),
                )
                yield* Effect.forkIn(followUp, forkScope)
                return { runId: input.runId, ...sent, delivered: 'next-step' as const }
              }
              const started = yield* start(nextTurn(threadId, turn.value.model))
              return { runId: started.runId, ...sent, delivered: 'new-run' as const }
            }),
        }),
        // The native interrupt expects an `agent.turn`; this one handles external turns without replacing it.
        contribute(agentInterrupt).around({
          name: definition.id,
          band: 'policy',
          wrap: next => input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const detail = yield* kernel
                .invoke(runsGet, { runId: input.runId })
                .pipe(Effect.catchTag(runErrorTags, error => (error._tag === 'RunNotFound' ? Effect.succeed(null) : Effect.fail(runsFailure(error)))))
              // Only this agent's runs: another external runtime (or the native loop) handles its own.
              if (detail === null || detail.kind !== kind) return yield* next(input)
              // Record the cancel first: a CLI killed before the signal is journaled could reach the settle boundary
              // and complete the run before the cancel is seen.
              const cancelled = yield* kernel
                .invoke(runsCancel, input.reason === undefined ? { runId: input.runId } : { runId: input.runId, reason: input.reason })
                .pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))
              const kill = kills.get(input.runId)
              if (kill !== undefined) yield* kill
              return { runId: input.runId, state: cancelled.run.state }
            }),
        }),
      ]
    }),
  })
