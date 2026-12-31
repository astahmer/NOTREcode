import { TriggerSpec } from '@notrecode/runtime-contracts/trigger-spec'
import { readClauses } from '@notrecode/kernel/clause-reader'
import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CallerOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle, type KernelShape } from '@notrecode/kernel/kernel-service'
import { raiseNotice } from '@notrecode/kernel/notices'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processState } from '@notrecode/kernel/process-state'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { modelsUnserved } from '@notrecode/models/contracts/serving'
import { runsGet } from '@notrecode/runs/contracts'
import { type MovedThread, threadsArchive, threadsArchiveHolds, threadsGet, ThreadsStorageFailure, threadsUnarchive } from '@notrecode/threads/contracts'
import {
  type Leftover,
  leftoverFailure,
  leftoversReap,
  leftoversRelease,
  leftoversReleaseCheck,
  leftoversScan,
  type Outcome,
  type OwnedRecord,
} from '@notrecode/leftovers/contracts'
import { Array, Clock, Duration, Effect, Fiber, FileSystem, Option, Path, PubSub, Schema, type Scope, Semaphore, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import {
  type Fire,
  type FireOutcome,
  InvalidTrigger,
  listedSpentTriggers,
  type ListedTrigger,
  operations,
  type SourceEvent,
  type Trigger,
  TriggerNotFound,
  triggersCheck,
  triggersCreate,
  triggersDisable,
  triggersEnable,
  triggersRunNow,
  triggersGet,
  triggersHistory,
  triggersList,
  triggersRemove,
  triggersRun,
  triggersSource,
  triggersSources,
  triggersUpdate,
  triggersWatch,
  triggersAdmit,
  triggersWakeWords,
  triggersWebhook,
  type WebhookResult,
  type WakeInput,
  wakeMe,
  wakeThreadOf,
  type Writable,
} from './contracts.ts'
import { triggerExposures } from './exposures.ts'
import { ArmedCalls } from './armed.ts'
import { ArmingGuard } from './arming.ts'
import { triggerActivity } from './activity.ts'
import { catalogEntries as catalogRows } from './exposures.ts'
import { defaultMaxDepth, makePipeline, TriggerIdentity } from './pipeline.ts'
import { SourceEnd, triggerSource } from './source.ts'
import { commandSources } from './sources/commands.ts'
import { makePullRequestListeners, type PullRequestListeners } from './sources/pull-request-listeners.ts'
import { cliTurnsOf } from './cli-turns.ts'
import { eventSource, pluginSource, processSource, runSource, threadSource } from './sources/kernel.ts'
import { guardSource } from './sources/guard.ts'
import { armLanding, landingSource } from './sources/landing.ts'
import { cronSource, timerSource } from './sources/time.ts'
import { makeStore, migrations, type StoredTrigger } from './store.ts'
import { type Json, Template } from './template.ts'
import {
  cancelTriggerCommand,
  remindCommand,
  runTriggerCommand,
  threadAutomationsEntries,
  triggerCodeChip,
  triggerFireCard,
  triggerIdChip,
  triggersPanel,
} from './ui-metadata.ts'
import { ThreadWakes } from './thread-wakes.ts'
import { TimeSchedule } from './time-schedule.ts'
import { expandWake } from './wake.ts'
import { defaultPullRequestEvents, type PullRequestEvents, type ThreadAutomationsPlacement } from './settings.ts'
import { macLayer, verifyDelivery, WebhookConfig } from './webhook.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** What releasing a trigger reads of a record: which trigger, and the thread that must be the one it wakes. */
type Releasable = { readonly key: string; readonly owner: { readonly thread: OwnedRecord['owner']['thread'] } }

export interface TriggersOptions {
  /** Trigger hops one outside event may cause before a fire is refused as a loop. Default 3. */
  readonly maxDepth?: number
  /** How often the supervisor re-reads the trigger table for changes another process made. Default 5 seconds. */
  readonly reconcileInterval?: Duration.Input
  /** Pause before a source that ended (a script exited) starts again; doubles while it keeps failing, up to 5 minutes. */
  readonly restartDelay?: Duration.Input
  /** How far apart a source's saved positions are while it reports nothing to fire. A fire saves its own at once. Default 5 seconds. */
  readonly checkpointInterval?: Duration.Input
  /** How long a one-time wait may see nothing move, or fail to look, before it ends itself. Default a day. */
  readonly quietLimit?: Duration.Input
  /** Resolves `secret:ALIAS` for webhook signatures, server-side. The runtime built-in passes its `Secrets` service. */
  readonly resolveSecret?: (ref: string) => Effect.Effect<string, string>
  /**
   * Config-as-data: `<directory>/.notrecode/triggers/*.json` and `.notrecode/triggers.json`, loaded at each generation's start
   * only when `trusted`. Read lazily, so a runtime entry can fill it from services its setup receives.
   */
  readonly project?: Effect.Effect<{ readonly directory: string; readonly trusted: boolean } | undefined>
  /**
   * Whether this process serves the installation. False while a server hands its address to a successor: its guards refuse
   * new work then, so an event waits, unconsumed, for whichever of the two serves next. Default always true.
   */
  readonly serving?: Effect.Effect<boolean>
  /** Where a thread shows its armed automations (`threadAutomations` in `TriggersConfig`). Default both. */
  readonly threadAutomations?: ThreadAutomationsPlacement
  /** How a `github.pr` source learns of changes (`pullRequestEvents` in `TriggersConfig`). Default off. */
  readonly pullRequestEvents?: PullRequestEvents
  /** Pause before a `gh event listen` listener tries again after its process ended; doubles while it keeps failing, up to an hour. Default 1 minute. */
  readonly pullRequestListenerRetryDelay?: Duration.Input
  /** Wait after a `gh event listen` event before looking again, so a burst costs one look. Default 1 second. */
  readonly pullRequestEventSettle?: Duration.Input
}

const defaultRateLimit = { max: 30, perSeconds: 3_600 }

const OperationConfig = Schema.Struct({
  operation: Schema.NonEmptyString,
  outcome: Schema.optionalKey(Schema.Literals(['succeeded', 'failed', 'any'])),
})
const TestsConfig = Schema.Struct({ outcome: Schema.optionalKey(Schema.Literals(['succeeded', 'failed', 'passed', 'any'])) })

interface OperationEvent {
  readonly operation: string
  readonly outcome: 'succeeded' | 'failed'
  readonly at: number
  readonly correlationId: string
  readonly input: Json
  readonly output: Json
}

const toJson = Schema.decodeUnknownOption(Schema.Json)
const asJson = (value: unknown): Json => Option.getOrElse(toJson(value), () => String(value))
const decodeSpecs = Schema.decodeUnknownEffect(Schema.Union([TriggerSpec, Schema.Array(TriggerSpec)]))
const decodeWebhookConfig = Schema.decodeUnknownEffect(WebhookConfig)
const parseJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

/** `tests.run` output, read loosely: a passed/failed tally makes a useful summary when the fleet reports results. */
const testsTally = (output: Json) => {
  const results = Template.fieldOf(output, 'results')
  if (!globalThis.Array.isArray(results)) return null
  const failed = results.filter((result: Json) => Template.fieldOf(result, 'exitCode') !== 0).length
  return { total: results.length, failed }
}

const notFound = (id: string) => new TriggerNotFound({ id, hint: 'List triggers with triggers.list (notre triggers list).' })

/** What a thread's automations row says will happen: its own prompt, a human title for a wake with none, else its name. */
const reminderTitle = (trigger: Trigger): string => {
  const message = trigger.action._tag === 'Wake' ? (trigger.action.message?.trim() ?? '') : ''
  if (message !== '') return message
  if (trigger.action._tag === 'Wake' && trigger.name.startsWith(`wake ${trigger.action.threadId} on `)) return 'Wake this thread'
  return trigger.name
}

/** The same title in a clean-up list, where rows of every kind sit together: a wake's own words need the word "Automation". */
const wakeRowTitle = (trigger: Trigger): string => {
  const title = reminderTitle(trigger)
  return title === trigger.name || title === 'Wake this thread' ? title : `Automation: ${title}`
}

/** One trigger as `triggers.list` lists it, with its own title and next fire time read at `now`. */
const listedTrigger = Effect.fnUntraced(function* (stored: StoredTrigger, now: number) {
  const trigger = stored.trigger
  const { refused } = yield* readClauses(trigger.where)
  const nextAt = TimeSchedule.nextFireAt({
    source: trigger.source,
    // A pattern that cannot run lets no event through, so there is no next fire to announce.
    enabled: trigger.enabled && refused === null,
    once: trigger.once,
    createdAt: trigger.createdAt,
    cursor: stored.cursor,
    fires: trigger.fires,
    now,
  })

  return {
    ...trigger,
    title: reminderTitle(trigger),
    nextAt,
    nextText: nextAt === null ? null : TextKit.until({ now, at: nextAt }),
    problem: refused === null ? null : `where.${refused.path}: ${refused.message}. ${refused.hint}`,
  } satisfies ListedTrigger
})

/** The HTTP status a webhook answers a settled fire with: accepted, deduped, rate limited, failed, and accepted for the rest. */
const webhookStatus = {
  firing: 200,
  fired: 202,
  failed: 500,
  deduped: 200,
  rateLimited: 429,
  loop: 200,
  rejected: 200,
  dryRun: 200,
  skipped: 200,
  ended: 200,
} satisfies Readonly<Record<FireOutcome, number>>

/**
 * Project directories whose untrusted notice was already raised in this process. A runtime boots several generations
 * (initial load, plugin reload, config change) and each one runs `syncFiles`; the person needs the recovery command once.
 * The channel remembers across commands (`<home>/notices.json`); this keeps the log a process without one writes down to
 * a line as well.
 */
const noticedUntrusted = processState({ key: '@notrecode/triggers/plugin#noticedUntrusted', make: () => new Set<string>() })

/** What a person reads when this project's `.notrecode/` is not trusted yet: the fact, then the one command that loads it. */
const untrustedLine = (project: { readonly directory: string }) =>
  `project triggers in ${project.directory}/.notrecode are not loaded: the project is not trusted. Run \`notre trust\` to load them; this shows once.`

interface Channels {
  readonly fires: PubSub.PubSub<Fire>
  readonly changes: PubSub.PubSub<void>
  readonly operationEvents: PubSub.PubSub<OperationEvent>
}

const makeChannels: Effect.Effect<Channels> = Effect.all({
  fires: PubSub.sliding<Fire>(1_024),
  changes: PubSub.sliding<void>(1),
  operationEvents: PubSub.sliding<OperationEvent>(1_024),
})

/**
 * The one wake primitive. A trigger = source + filter + action; sources are contributions, so anything can wake an agent:
 * a timer, a run finishing, a message, a process, tests, an MCP or plugin event, a webhook, a poll, a script, a PR.
 */
export const triggersPlugin = (options: TriggersOptions = {}) => {
  // One supervisor per process across generations: a second `triggers.run` subscriber follows the first one's fires.
  const supervisorLock = Semaphore.makeUnsafe(1)
  // Operations some trigger observes; the tap is contributed only for them, so an unwatched operation stays on its fast path.
  const watchedOperations = new Set<string>()
  // The channels outlive generations like the supervisor: after a reload, the supervisor an earlier generation started
  // still reads them, so the next generation's operation tap and pipeline must publish into the same ones.
  let sharedChannels: Channels | undefined
  // A `gh event listen` listener a source started before a reload keeps running, and the next generation shares it.
  let sharedListeners: PullRequestListeners | undefined
  const maxDepth = options.maxDepth ?? defaultMaxDepth

  return definePlugin({
    id: 'triggers',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'triggers', migrations })
      const channels = sharedChannels ?? (yield* makeChannels)
      sharedChannels = channels
      const fires = channels.fires
      const changes = channels.changes
      const operationEvents = channels.operationEvents
      const store = yield* makeStore
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const listeners = sharedListeners ?? (yield* makePullRequestListeners({ spawner, retryDelay: options.pullRequestListenerRetryDelay }))
      sharedListeners = listeners
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const handle = yield* KernelHandle
      const scope: Scope.Scope = yield* Effect.scope

      for (const stored of yield* store.list({ enabled: true })) {
        if (stored.trigger.source.type === 'tests') watchedOperations.add('tests.run')
        if (stored.trigger.source.type === 'operation') {
          const operation = Template.fieldOf(stored.trigger.source.config, 'operation')
          if (typeof operation === 'string') watchedOperations.add(operation)
        }
      }

      const notify = Effect.asVoid(PubSub.publish(changes, undefined))
      const quietMillis = Duration.toMillis(Duration.fromInputUnsafe(options.quietLimit ?? SourceEnd.quietDefault))
      const pipeline = makePipeline({
        store,
        publish: fire => Effect.asVoid(PubSub.publish(fires, fire)),
        disabled: trigger =>
          Effect.andThen(store.setEnabled(trigger.id, false), notify).pipe(
            Effect.catchCause(cause =>
              Effect.logWarning(`trigger ${trigger.id} fired once but could not be disabled; disable it with triggers.disable`, cause),
            ),
          ),
        scope,
        maxDepth,
        quietMillis,
      })

      const load = (id: string) => Effect.flatMap(store.get(id), Option.match({ onNone: () => Effect.fail(notFound(id)), onSome: Effect.succeed }))

      const check = (source: Trigger['source']) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          return yield* kernel.invoke(triggersCheck, { type: source.type, config: source.config }).pipe(
            Effect.catchTag('ResolutionError', () =>
              Effect.flatMap(kernel.invoke(triggersSources, {}), known =>
                Effect.fail(
                  new InvalidTrigger({
                    message: `no plugin registers trigger source ${source.type}`,
                    hint: `Use one of ${known.map(entry => entry.type).join(', ')} (triggers.sources), or install the plugin that provides it.`,
                  }),
                ),
              ),
            ),
          )
        })

      /**
       * Whether a wake naming no agent or model has something to run on: the thread's own route, model or agent, or an
       * earlier turn whose agent and model the wake reuses. Nothing else picks one (plans/09-decisions.md).
       */
      /**
       * Council 2026-12-15: a wake runs on its thread's route alone, so creating one on a thread with none fills that route
       * from its creator (`agent.threadRoute`: a person's Use for new threads, an agent's own route), or is refused.
       */
      const threadNamesARoute = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // A process that boots without the agent loop (a CLI command narrowed to the triggers it needs) cannot read the
          // thread's settings: it lets the wake through, and a fire with nothing to run on is refused and recorded then.
          if (Option.isNone(yield* Effect.option(kernel.operation('agent.threadRoute')))) return true
          const settled = yield* Effect.result(kernel.invokeEncoded('agent.threadRoute', { threadId }))

          return settled._tag === 'Success'
        })

      const validateRest = (spec: { readonly where?: Trigger['where'] | undefined; readonly action: Trigger['action'] }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { refused } = yield* readClauses(spec.where ?? [])
          if (refused !== null) return yield* new InvalidTrigger({ message: `where.${refused.path}: ${refused.message}`, hint: refused.hint })
          type Wake = Extract<Trigger['action'], { _tag: 'Wake' }>
          const wakes: ReadonlyArray<Wake> =
            spec.action._tag === 'Steps'
              ? spec.action.steps.flatMap(step => (step._tag === 'Wake' ? [step] : []))
              : spec.action._tag === 'Wake'
                ? [spec.action]
                : []
          const onRuntime = new Map<Wake, Wake>()
          const invocation = yield* CurrentInvocation
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the first invalid wake ends the check
          for (const wake of wakes) {
            if (wake.queue && (wake.agent !== undefined || wake.model !== undefined))
              return yield* new InvalidTrigger({
                message: 'A wake that waits behind the thread’s live turn uses the thread’s route.',
                hint: 'Omit agent and model, or set `queue` to false.',
              })
            if (wake.threadId.includes('{{')) continue
            yield* kernel.invoke(threadsGet, { thread: wake.threadId }).pipe(
              Effect.mapError(
                () =>
                  new InvalidTrigger({
                    message: `wake target thread ${wake.threadId} does not exist`,
                    hint: 'Pick a thread from threads.list.',
                  }),
              ),
            )
            if (wake.agent !== undefined) continue
            const cli = yield* cliTurnsOf(wake.threadId)
            const runtime = cli.served
            if (wake.model !== undefined) {
              const [namespace, ...rest] = wake.model.split('/')
              const id = rest.length === 0 ? wake.model : rest.join('/')
              // An agent on a CLI's thread copies provider ids it saw elsewhere (`anthropic/…`), and a fire on a provider
              // with no account fails: only a person or a project file may move the thread off its CLI this way.
              const moved =
                rest.length === 0 ||
                (namespace !== undefined && !cli.runtimes.has(namespace) && (invocation.participant.kind === 'agent' || invocation.participant.kind === 'mcp'))
              if (runtime !== undefined && moved) {
                onRuntime.set(wake, { ...wake, model: `${runtime}/${id}` })
                continue
              }
              if (wake.model.includes('{{')) continue
              const unserved = yield* kernel.invoke(modelsUnserved, { model: wake.model }).pipe(Effect.orElseSucceed(() => null))
              if (unserved !== null)
                return yield* new InvalidTrigger({
                  message: `${unserved.message}, so every run of this wake would fail`,
                  hint: runtime === undefined ? unserved.hint : `${unserved.hint} Or run it on the CLI serving the thread: \`${runtime}/${id}\`.`,
                })
              continue
            }
            if (runtime !== undefined) {
              if (!wake.queue) onRuntime.set(wake, { ...wake, agent: runtime })
              continue
            }
            if (yield* threadNamesARoute(wake.threadId)) continue
            return yield* new InvalidTrigger({
              message: `the wake names no agent or model, and thread ${wake.threadId} has none to run on`,
              hint: wake.queue
                ? "A queued wake runs on the thread's own route: pick a model in that thread's composer first."
                : `Name one on the wake (\`agent\` or \`model\`, e.g. "model": "<provider/model>"), or pick a model in that thread's composer first.`,
            })
          }

          const filled = (wake: Wake) => onRuntime.get(wake) ?? wake
          if (spec.action._tag === 'Wake') return filled(spec.action)
          if (spec.action._tag === 'Steps') return { ...spec.action, steps: Array.map(spec.action.steps, step => (step._tag === 'Wake' ? filled(step) : step)) }
          return spec.action
        })

      /** The whole ids of the runs a wake names; one that names no run is refused, because it could never run. */
      const wholeRunIds = (target: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const ids = yield* Effect.forEach(
            target.split(',').map(id => id.trim()),
            runId =>
              kernel.invoke(runsGet, { runId }).pipe(
                Effect.map(run => run.runId),
                // Runs that cannot be read right now say nothing about this one: the wake keeps the id as it was given.
                Effect.catch(error =>
                  error._tag === 'RunNotFound'
                    ? Effect.fail(
                        new InvalidTrigger({
                          message: `run ${runId} does not exist, so this wake could never run`,
                          hint: 'Pass a run id from runs.list. For a fleet test run or a shell job, wake on `poll` with the command that prints its state.',
                        }),
                      )
                    : Effect.succeed(runId),
                ),
              ),
          )

          return ids.join(',')
        })

      /** The whole id of the thread a wake names: a short one would be saved as it is and never match a message. */
      const wholeThreadId = (given: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = given.trim().replace(/^thread:/u, '')
          if (threadId === '' || threadId.includes('{{')) return threadId

          return yield* kernel.invoke(threadsGet, { thread: threadId }).pipe(
            Effect.map(thread => thread.id),
            // A thread that cannot be read right now says nothing about this one: the wake keeps the id as it was given.
            Effect.catch(error =>
              error._tag === 'ThreadNotFound'
                ? Effect.fail(new InvalidTrigger({ message: `no thread ${threadId} here, so this wake could never run`, hint: error.hint }))
                : Effect.succeed(threadId),
            ),
          )
        })

      /** The trigger an id already names; a store that cannot be read answers none, so the call is judged as a new one. */
      const storedOf = (id: string | undefined) =>
        id === undefined
          ? Effect.succeed(Option.none<Trigger>())
          : store.get(id).pipe(
              Effect.map(Option.map(stored => stored.trigger)),
              Effect.orElseSucceed(() => Option.none<Trigger>()),
            )

      const wakeWithWholeThreads = (input: WakeInput) =>
        Effect.gen(function* () {
          const threadId = input.threadId === undefined ? undefined : yield* wholeThreadId(input.threadId)
          const target = input.on !== 'thread' || input.target === undefined ? undefined : yield* wholeThreadId(input.target)

          return { ...(threadId === undefined ? {} : { threadId }), ...(target === undefined ? {} : { target }) }
        }).pipe(
          // The same input when nothing was shortened: the guards then judge it once.
          Effect.map(whole =>
            (whole.threadId ?? input.threadId) === input.threadId && (whole.target ?? input.target) === input.target ? input : { ...input, ...whole },
          ),
        )

      /** A thread as a wake's answer names it: the whole id, and its title when the caller may read it. */
      const threadNamed = (threadId: string) =>
        Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(threadsGet, { thread: threadId })).pipe(
          Effect.map(thread => `${threadId} (${thread.title})`),
          Effect.orElseSucceed(() => threadId),
        )

      /** Refuses a template path this source's declared events cannot render, naming the paths that source sends. */
      const validateTemplates = (
        input: { readonly source: Trigger['source']; readonly action: Trigger['action']; readonly dedupKey?: string | undefined },
        eventData: Json | null,
      ) =>
        Effect.gen(function* () {
          const unknown = Template.unknownEventPaths([input.action, input.dedupKey ?? null], eventData)
          if (unknown.length === 0) return
          return yield* new InvalidTrigger({
            message: `template path {{${unknown[0]}}} is not part of the ${input.source.type} source's events: it carries ${Template.eventPathHint(eventData)}`,
            hint: 'Use one of those paths (triggers.sources lists each source), or drop the template path.',
          })
        })

      // A source config observes the same operations every time it is described: each one costs one `triggers.check`.
      const observedBy = new Map<string, ReadonlyArray<string>>()
      const observedKey = (source: Trigger['source']) => JSON.stringify([source.type, source.config])
      const observedOf = (source: Trigger['source']) =>
        Effect.gen(function* () {
          const key = observedKey(source)
          const known = observedBy.get(key)
          if (known !== undefined) return { key, operations: known }
          const described = yield* Effect.option(check(source))
          if (Option.isNone(described)) return { key, operations: [] }
          observedBy.set(key, described.value.operations)

          return { key, operations: described.value.operations }
        })

      /**
       * Taps exactly the operations the enabled triggers observe, refreshing the kernel in the background only when that set
       * changed: a disabled trigger taps nothing, so a project file holding one costs no rebuild at boot.
       */
      const rewatch = Effect.gen(function* () {
        const observed = yield* Effect.forEach(yield* store.list({ enabled: true }), stored => observedOf(stored.trigger.source))
        const wanted = new Set(observed.flatMap(entry => entry.operations))
        const current = new Set(observed.map(entry => entry.key))
        for (const key of observedBy.keys()) if (!current.has(key)) observedBy.delete(key)
        if (wanted.size === watchedOperations.size && [...wanted].every(id => watchedOperations.has(id))) return
        watchedOperations.clear()
        for (const id of wanted) watchedOperations.add(id)
        yield* Effect.forkIn(
          Effect.flatMap(handle.ready, kernel => kernel.refresh()).pipe(
            Effect.catchCause(cause =>
              Effect.logWarning(`could not change the observed operations to ${[...wanted].join(', ')}; restart the runtime to apply`, cause),
            ),
          ),
          scope,
        )
      })

      const save = (input: typeof triggersCreate.input.Type, origin: { readonly origin: 'api' | 'file'; readonly file: string | null }) =>
        Effect.gen(function* () {
          const described = yield* check(input.source)
          observedBy.set(observedKey(input.source), described.operations)
          yield* validateTemplates(input, described.eventData)
          const action = yield* validateRest(input)
          const invocation = yield* CurrentInvocation
          const at = yield* Clock.currentTimeMillis
          const id = input.id ?? `trg_${WallClock.randomId().slice(0, 8)}`
          const existing = yield* store.get(id)
          const base: Trigger = {
            id,
            name: input.name,
            source: input.source.type === 'landing' && Option.isNone(existing) ? yield* armLanding(input.source) : input.source,
            where: input.where ?? [],
            action,
            dedupKey: input.dedupKey ?? null,
            rateLimit: input.rateLimit ?? defaultRateLimit,
            onMissed: input.onMissed ?? Option.match(existing, { onNone: () => 'latest', onSome: stored => stored.trigger.onMissed }),
            once: input.once ?? described.once,
            enabled: input.enabled ?? true,
            origin: origin.origin,
            file: origin.file,
            createdBy: Option.match(existing, { onNone: () => invocation.participant.id, onSome: stored => stored.trigger.createdBy }),
            createdAt: Option.match(existing, { onNone: () => at, onSome: stored => stored.trigger.createdAt }),
            updatedAt: at,
            summary: described.summary,
            fires: Option.match(existing, { onNone: () => 0, onSome: stored => stored.trigger.fires }),
            lastFiredAt: Option.getOrNull(Option.map(existing, stored => stored.trigger.lastFiredAt)),
          }
          const creator = Option.match(existing, { onNone: () => invocation.participant, onSome: stored => stored.trigger.creator })
          const trigger: Trigger = creator === undefined ? base : { ...base, creator }
          yield* store.put(trigger)
          yield* rewatch
          yield* notify

          return trigger
        })

      /**
       * Thread cleanup's verdict on one declared trigger: only an API trigger whose action is exactly a wake of the
       * declaring thread is released, by disabling it. A trigger records no creating thread, so none is ever deleted.
       */
      const judgeRelease = (record: Releasable) =>
        Effect.map(store.get(record.key), found => {
          if (Option.isNone(found)) return { stored: undefined, blocker: null, action: `trigger ${record.key} is already gone` }
          const current = found.value.trigger
          const action = current.enabled ? `disable trigger ${current.name}` : `trigger ${current.name} is already disabled`
          if (current.origin !== 'api')
            return { stored: current, blocker: `trigger ${current.name} comes from a file; edit ${current.file ?? 'it'} instead.`, action }
          if (current.action._tag !== 'Wake' || current.action.threadId !== record.owner.thread)
            return {
              stored: current,
              blocker: `trigger ${current.name} does more than wake thread ${record.owner.thread}; disable it with triggers.disable if it should stop.`,
              action,
            }

          return { stored: current, blocker: null, action }
        })

      const release = (record: Releasable) =>
        Effect.gen(function* () {
          const verdict = yield* judgeRelease(record)
          if (verdict.blocker !== null) return { released: false, message: verdict.blocker }
          if (verdict.stored === undefined || !verdict.stored.enabled) return { released: true, message: verdict.action }
          const disabled = yield* store.disableIfUnchanged({ id: verdict.stored.id, updatedAt: verdict.stored.updatedAt })
          if (!disabled) return { released: false, message: `trigger ${verdict.stored.name} changed since the preview; run leftovers.preview again.` }
          yield* rewatch
          yield* notify

          return { released: true, message: `disabled trigger ${verdict.stored.name}` }
        })

      /**
       * The armed triggers that wake one thread, declared or not: its clean-up turns them off by the same rule as a declared
       * one. Asked without a thread there are none, because an armed trigger of an open thread is no leftover.
       */
      const scanWakes = (thread: string | null) =>
        Effect.gen(function* () {
          if (thread === null) return []
          const rows = yield* store.list({ enabled: true, threadId: thread })
          return yield* Effect.forEach(rows, ({ trigger }) =>
            Effect.map(judgeRelease({ key: trigger.id, owner: { thread } }), (verdict): Leftover => ({
              id: `trigger:${trigger.id}`,
              kind: 'trigger',
              title: wakeRowTitle(trigger),
              detail: `${trigger.summary}; ${verdict.action}`,
              since: trigger.createdAt,
              removable: verdict.blocker === null,
              blocker: verdict.blocker,
              action: verdict.action,
              owner: {
                thread,
                by: { id: trigger.createdBy, kind: TriggerIdentity.creator(trigger).kind },
                test: false,
                pid: null,
                since: trigger.createdAt,
              },
              ownerGone: false,
            })),
          )
        })

      const reapWakes = (input: { readonly ids: ReadonlyArray<string>; readonly thread?: string | null | undefined }) =>
        Effect.gen(function* () {
          const thread = input.thread ?? null
          const fresh = new Set((yield* scanWakes(thread)).filter(row => row.removable).map(row => row.id))
          return yield* Effect.forEach(
            input.ids,
            (id): Effect.Effect<Outcome, Effect.Error<ReturnType<typeof release>>, Effect.Services<ReturnType<typeof release>>> =>
              thread === null || !fresh.has(id)
                ? Effect.succeed({ id, removed: false, message: 'No longer an armed wake of this thread: run leftovers.list again.' })
                : Effect.map(release({ key: id.slice('trigger:'.length), owner: { thread } }), result => ({
                    id,
                    removed: result.released,
                    message: result.message,
                  })),
          )
        })

      /** A wake turned on for an archived thread would be used up by its first fire, which an archived thread never gets. */
      const refuseArchived = (trigger: Trigger) =>
        Effect.gen(function* () {
          const threadId = wakeThreadOf(trigger.action)
          if (threadId === null) return
          const kernel = yield* Kernel
          const thread = yield* Effect.option(kernel.invoke(threadsGet, { thread: threadId }))
          if (Option.isNone(thread) || thread.value.archivedAt === null) return
          return yield* new InvalidTrigger({
            message: `${trigger.name} wakes an archived thread, so it stays off`,
            hint: `Restore the thread first: notre threads unarchive ${threadId}`,
          })
        })

      const setEnabled = (id: string, enabled: boolean) =>
        Effect.gen(function* () {
          const stored = yield* load(id)
          if (enabled) yield* refuseArchived(stored.trigger)
          yield* store.setEnabled(id, enabled)
          yield* rewatch
          yield* notify

          return (yield* load(id)).trigger
        })

      /** Archiving a thread turns its wakes off: left on, each would fire once into a thread that takes no message. */
      const wakesOffWithThread = (threadId: string) =>
        Effect.gen(function* () {
          const off = yield* store.archiveWakes(threadId)
          if (off > 0) {
            yield* rewatch
            yield* notify
          }

          return off
        }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning(`the wakes of archived thread ${threadId} could not be turned off`, cause), 0)))

      /** Restoring a thread turns nothing on: its lists are read again, and offer the wakes back. */
      const offerWakesBack = (threadId: string) =>
        Effect.gen(function* () {
          const off = yield* store.offerWakes(threadId)
          if (off > 0) yield* notify

          return off
        }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning(`the wakes of restored thread ${threadId} could not be offered back`, cause), 0)))

      /** The archived or restored thread, saying what became of its wakes; as it was when it had none. */
      const alsoWakes = (thread: MovedThread, count: number, became: string): MovedThread =>
        count === 0
          ? thread
          : { ...thread, also: [...(thread.also ?? []), { by: 'triggers', text: `${count === 1 ? '1 trigger' : `${count} triggers`} ${became}` }] }

      // ── Sources that live in this plugin's process state ─────────────────────────────────────────────
      const operationEventsFor = (operation: string, outcome: string) =>
        Stream.fromPubSub(operationEvents).pipe(Stream.filter(event => event.operation === operation && (outcome === 'any' || event.outcome === outcome)))

      const ownSources = [
        ...triggerSource({
          type: 'operation',
          description:
            'An operation call finished (succeeded or failed), e.g. fs.write, workspaces.integrate. Observed only while a trigger watches it. `input` and `output` are null for a confidential operation (someone’s unsent text).',
          config: OperationConfig,
          eventData: Schema.Struct({ operation: Schema.String, outcome: Schema.Literals(['succeeded', 'failed']), input: Schema.Json, output: Schema.Json }),
          describe: config => ({ summary: `${config.operation} ${config.outcome ?? 'any'}`, operations: [config.operation] }),
          events: config =>
            operationEventsFor(config.operation, config.outcome ?? 'any').pipe(
              Stream.map((event): SourceEvent => ({
                key: `op:${event.operation}:${event.correlationId}:${event.at}`,
                subject: `correlation:${event.correlationId}`,
                summary: `${event.operation} ${event.outcome}`,
                data: { operation: event.operation, outcome: event.outcome, input: event.input, output: event.output },
              })),
            ),
        }),
        ...triggerSource({
          type: 'tests',
          description: 'tests.run finished (the fleet test runner): any outcome, succeeded (passed) or failed.',
          config: TestsConfig,
          eventData: Schema.Struct({
            outcome: Schema.String,
            tally: Schema.NullOr(Schema.Struct({ total: Schema.Number, failed: Schema.Number })),
            output: Schema.Json,
          }),
          describe: config => ({ summary: `tests.run ${config.outcome ?? 'finishes'}`, operations: ['tests.run'] }),
          events: config =>
            operationEventsFor('tests.run', 'any').pipe(
              Stream.map(event => ({ event, tally: testsTally(event.output) })),
              Stream.filter(({ event, tally }) => {
                const passed = event.outcome === 'succeeded' && (tally === null || tally.failed === 0)
                const wanted = config.outcome ?? 'any'
                return wanted === 'any' || (wanted === 'failed' ? !passed : passed)
              }),
              Stream.map(({ event, tally }): SourceEvent => ({
                key: `tests:${event.correlationId}:${event.at}`,
                subject: `correlation:${event.correlationId}`,
                summary:
                  tally === null
                    ? `tests.run ${event.outcome}`
                    : `tests.run ${tally.failed === 0 ? 'passed' : 'failed'}: ${tally.total - tally.failed}/${tally.total} files passed`,
                data: { outcome: event.outcome, tally, output: event.output },
              })),
            ),
        }),
        ...triggerSource({
          type: 'webhook',
          description: 'An HTTP delivery to POST /hooks/<trigger id> on the server profile, verified with an HMAC secret (GitHub, Linear or generic preset).',
          config: WebhookConfig,
          eventData: Schema.Struct({ event: Schema.String, action: Schema.optionalKey(Schema.Json), payload: Schema.Json }),
          describe: config => ({ summary: `webhook ${config.preset}${config.events === undefined ? '' : ` ${config.events.join(',')}`} at /hooks/<id>` }),
          // Deliveries arrive through triggers.webhook, which fires the trigger directly; the source itself never emits.
          events: () => Stream.never,
        }),
      ]

      // ── Supervisor ───────────────────────────────────────────────────────────────────────────────────
      const restartDelay = Duration.toMillis(Duration.fromInputUnsafe(options.restartDelay ?? '5 seconds'))
      const checkpointEvery = Duration.toMillis(Duration.fromInputUnsafe(options.checkpointInterval ?? '5 seconds'))
      const reconcileEvery = Duration.fromInputUnsafe(options.reconcileInterval ?? '5 seconds')

      const sourceFailure = (trigger: Trigger, message: string) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis
          const fire: Fire = {
            id: WallClock.randomId(),
            triggerId: trigger.id,
            triggerName: trigger.name,
            at,
            outcome: 'failed',
            reason: `the ${trigger.source.type} source stopped: ${message}; it restarts with backoff`,
            dedupKey: null,
            event: { key: null, subject: null, summary: 'source failed', data: { error: message } },
            result: null,
            depth: 0,
          }
          yield* store.settle(fire)
          yield* PubSub.publish(fires, fire)
        })

      const backoff = (tries: number) => Effect.sleep(Duration.millis(Math.min(300_000, restartDelay * 2 ** Math.max(0, tries - 1))))
      const serving = options.serving ?? Effect.succeed(true)
      const untilServing = Effect.gen(function* () {
        while (!(yield* serving)) yield* backoff(1)
      })

      /**
       * Handles one event, then runs `passed`, which moves the cursor past it. A one-shot has no later event to make up for
       * a fire that was refused or failed, so it keeps this one and tries again. The waits are interruptible and leave the
       * cursor where it was: a stop, or the server that takes over, replays the event.
       */
      const deliver = <E, R>(trigger: Trigger, event: SourceEvent, passed: Effect.Effect<void, E, R>) =>
        Effect.gen(function* () {
          let tries = 0
          while (true) {
            yield* untilServing
            const through = yield* Effect.gen(function* () {
              if (event.ended === true) {
                yield* pipeline.end(trigger, event)

                return true
              }
              const fire = yield* pipeline.handle({ trigger, event, mode: 'live' })
              if (trigger.once && Option.exists(fire, ({ outcome }) => outcome === 'failed' || outcome === 'skipped')) return false
              yield* passed

              return true
            }).pipe(
              // A fire runs to its record even when its own action disables or edits the trigger (which restarts this fiber).
              Effect.uninterruptible,
            )
            if (through) return
            tries += 1
            yield* backoff(tries)
            const stored = Option.getOrUndefined(yield* store.get(trigger.id))
            // Ended or edited meanwhile: the supervisor stops this fiber and starts the new version from the kept cursor. A
            // return would let the source's next position move past the event that did not go through.
            if (stored === undefined || !stored.trigger.enabled || stored.trigger.updatedAt !== trigger.updatedAt) return yield* Effect.never
          }
        })

      const runTrigger = (kernel: KernelShape, initial: StoredTrigger) =>
        Effect.gen(function* () {
          let failures = 0
          while (true) {
            const stored = Option.getOrUndefined(yield* store.get(initial.trigger.id))
            if (stored === undefined || !stored.trigger.enabled) return
            const trigger = stored.trigger
            let emitted = false
            // A checkpoint only says "nothing to fire up to here". A source that watches every run's events sends one per
            // event, so the newest waits here for one save per interval: a crash reads those events again and fires none.
            let savedAt = Number.NEGATIVE_INFINITY
            let waiting: SourceEvent['cursor']
            let scheduled = false
            const save = Effect.suspend(() => {
              scheduled = false
              if (waiting === undefined) return Effect.void
              // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: `waiting` is cleared on the next line
              const cursor = waiting
              waiting = undefined

              return Effect.andThen(
                store.saveCursor(trigger.id, cursor),
                Effect.map(Clock.currentTimeMillis, at => {
                  savedAt = at
                }),
              )
            })
            const passed = (event: SourceEvent) =>
              Effect.gen(function* () {
                if (event.cursor === undefined) return
                waiting = event.cursor
                const wait = event.checkpoint === true ? savedAt + checkpointEvery - (yield* Clock.currentTimeMillis) : 0
                if (wait <= 0) return yield* save
                if (scheduled) return
                scheduled = true
                yield* Effect.forkScoped(Effect.delay(save, Duration.millis(wait)))
              })
            const outcome = yield* kernel
              .stream(triggersSource, {
                triggerId: trigger.id,
                type: trigger.source.type,
                config: trigger.source.config,
                cursor: stored.cursor,
                createdAt: trigger.createdAt,
                onMissed: trigger.onMissed,
                once: trigger.once,
                quietMillis,
              })
              .pipe(
                // It watches as the automation, like its action runs: never with the rights of the server that holds it open.
                Stream.provideService(CurrentInvocation, {
                  participant: TriggerIdentity.participant(trigger),
                  scope: {},
                  correlationId: `trigger:${trigger.id}`,
                }),
                Stream.provideService(CallerOwner, false),
                Stream.runForEach(event =>
                  Effect.suspend(() => {
                    emitted = true
                    return deliver(trigger, event, passed(event))
                  }),
                ),
                Effect.provideService(Kernel, kernel),
                Effect.scoped,
                Effect.result,
              )
            yield* save
            if (outcome._tag === 'Failure') {
              failures = emitted ? 1 : failures + 1
              const error = outcome.failure
              yield* sourceFailure(trigger, 'hint' in error ? `${error.message} (${error.hint})` : String(error))
            } else failures = 0
            yield* backoff(failures)
          }
        }).pipe(Effect.withSpan('trigger source', { attributes: { triggerId: initial.trigger.id, source: initial.trigger.source.type } }))

      const supervise = Effect.gen(function* () {
        const kernel = yield* Kernel
        const subscription = yield* PubSub.subscribe(changes)
        yield* store.abandonFiring
        const running = new Map<string, { readonly version: number; readonly fiber: Fiber.Fiber<void, unknown> }>()
        // Only the triggers that are new or changed are read whole: the rest keep running on what they read.
        const reconcile = Effect.gen(function* () {
          const wanted = new Map((yield* store.versions).map(row => [row.id, row.updated_at]))
          const stale = [...running].filter(([id, entry]) => wanted.get(id) !== entry.version)
          yield* Effect.forEach(
            stale,
            ([id, entry]) =>
              Effect.andThen(
                Fiber.interrupt(entry.fiber),
                Effect.sync(() => running.delete(id)),
              ),
            { discard: true },
          )
          yield* Effect.forEach(
            [...wanted.keys()].filter(id => !running.has(id)),
            id =>
              Effect.gen(function* () {
                const stored = Option.getOrUndefined(yield* store.get(id))
                if (stored === undefined || !stored.trigger.enabled) return
                running.set(id, { version: stored.trigger.updatedAt, fiber: yield* Effect.forkChild(runTrigger(kernel, stored)) })
              }),
            { discard: true },
          )
        })
        while (true) {
          yield* reconcile
          yield* Effect.raceFirst(PubSub.take(subscription), Effect.sleep(reconcileEvery))
        }
      }).pipe(Effect.scoped, Effect.withSpan('triggers supervise'))

      // ── Config-as-data ───────────────────────────────────────────────────────────────────────────────
      /** Says once per process that this project's `.notrecode/` is not loaded, with the command that loads it. */
      const noticeUntrusted = Effect.gen(function* () {
        const project = options.project === undefined ? undefined : yield* options.project
        if (project === undefined || project.trusted) return
        const first = yield* Effect.sync(() => {
          if (noticedUntrusted.has(project.directory)) return false
          noticedUntrusted.add(project.directory)
          return true
        })
        if (first)
          yield* raiseNotice({
            id: `triggers:untrusted-project:${project.directory}`,
            line: untrustedLine(project),
          })
      })
      const syncFiles = Effect.gen(function* () {
        const project = options.project === undefined ? undefined : yield* options.project
        if (project === undefined) return
        if (!project.trusted) {
          yield* noticeUntrusted
          return
        }
        const directory = path.join(project.directory, '.notrecode', 'triggers')
        const listed = (yield* fs.exists(directory))
          ? (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.json')).map(name => path.join(directory, name))
          : []
        const single = path.join(project.directory, '.notrecode', 'triggers.json')
        const files = [...listed.toSorted(), ...((yield* fs.exists(single)) ? [single] : [])]
        const seen = new Set<string>()
        for (const file of files) {
          const relative = path.relative(project.directory, file)
          const decoded = yield* Effect.result(Effect.flatMap(Effect.flatMap(fs.readFileString(file), parseJsonText), decodeSpecs))
          if (decoded._tag === 'Failure') {
            // The record keeps the Schema detail; the person gets the file, the fact and the one next step.
            yield* Effect.logDebug(`${relative} is not a trigger or a list of triggers: ${String(decoded.failure)}`)
            yield* raiseNotice({
              id: `triggers:invalid-file:${relative}`,
              line: `${relative} is not a trigger or a list of triggers, so it was not loaded. Fix or remove it (triggers.sources lists the shape); this shows once.`,
            })
            continue
          }
          const specs = globalThis.Array.isArray(decoded.success) ? decoded.success : [decoded.success]
          for (const [index, spec] of specs.entries()) {
            const id = `file:${relative}${specs.length === 1 ? '' : `#${index}`}`
            seen.add(id)
            const saved = yield* Effect.result(save({ ...spec, id }, { origin: 'file', file: relative }))
            if (saved._tag === 'Failure') yield* Effect.logWarning(`${relative}${specs.length === 1 ? '' : ` #${index}`}: ${String(saved.failure)}`)
          }
        }
        for (const stored of yield* store.list({ origin: 'file' })) if (!seen.has(stored.trigger.id)) yield* store.remove(stored.trigger.id)
        yield* notify
      }).pipe(withProjectParticipant)

      // Before the fork: a one-shot command (`notre threads list`) closes the scope as soon as its query returns, and a
      // notice raised from the sync below would race the exit.
      yield* noticeUntrusted
      yield* Effect.forkIn(
        Effect.flatMap(handle.ready, kernel => Effect.provideService(syncFiles, Kernel, kernel)).pipe(
          Effect.catchCause(cause => Effect.logWarning('project triggers could not be loaded; fix the files under .notrecode/triggers', cause)),
        ),
        scope,
      )

      // ── Webhooks ─────────────────────────────────────────────────────────────────────────────────────
      const webhook = (input: typeof triggersWebhook.input.Type) =>
        Effect.gen(function* () {
          const respond = (status: number, message: string, fire: Fire | null = null): WebhookResult => ({ status, message, fire })
          const stored = Option.getOrUndefined(yield* store.get(input.id))
          if (stored === undefined || stored.trigger.source.type !== 'webhook') return respond(404, `no webhook trigger ${input.id}`)
          const trigger = stored.trigger
          if (!trigger.enabled) return respond(409, `trigger ${input.id} is disabled; enable it with triggers.enable`)
          const config = yield* decodeWebhookConfig(trigger.source.config).pipe(
            Effect.mapError(error => new InvalidTrigger({ message: error.message, hint: 'Fix the webhook source config with triggers.update.' })),
          )
          if (options.resolveSecret === undefined)
            return respond(500, 'this runtime resolves no secrets for webhooks; run it through the NOTREcode runtime (notre serve)')
          const secret = yield* Effect.result(options.resolveSecret(config.secret))
          if (secret._tag === 'Failure') return respond(500, `cannot resolve ${config.secret}: ${secret.failure}`)
          const now = yield* Clock.currentTimeMillis
          const verdict = yield* verifyDelivery({ config, secret: secret.success, headers: input.headers, body: input.body, now }).pipe(
            Effect.provide(macLayer),
            Effect.orElseSucceed(() => ({ _tag: 'Rejected' as const, status: 500, reason: 'the signature could not be computed' })),
          )
          if (verdict._tag === 'Rejected') {
            const fire: Fire = {
              id: WallClock.randomId(),
              triggerId: trigger.id,
              triggerName: trigger.name,
              at: now,
              outcome: 'rejected',
              reason: verdict.reason,
              dedupKey: null,
              event: { key: null, subject: null, summary: `rejected delivery (${verdict.status})`, data: { headers: Object.keys(input.headers).toSorted() } },
              result: null,
              depth: 0,
            }
            yield* store.settle(fire)
            yield* PubSub.publish(fires, fire)
            return respond(verdict.status, verdict.reason, fire)
          }
          if (config.events !== undefined && !verdict.names.some(name => config.events?.includes(name) === true))
            return respond(202, `ignored: ${verdict.names.join(' / ')} is not one of ${config.events.join(', ')}`)
          const fired = yield* pipeline.handle({
            trigger,
            event: {
              key: verdict.delivery === null ? null : `delivery:${verdict.delivery}`,
              subject: null,
              summary: verdict.summary,
              data: Template.bounded(verdict.data, 16_000),
            },
            mode: 'live',
          })

          return Option.match(fired, {
            onNone: () => respond(202, 'filtered: the event did not match the trigger’s where conditions'),
            onSome: fire => respond(webhookStatus[fire.outcome], `${fire.outcome}: ${fire.reason}`, fire),
          })
        })

      /** Read again on every change and fire, and said only when a trigger the filter finds is another one or reads another way. */
      const watchListed = (input: typeof triggersWatch.input.Type) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const changed = yield* PubSub.subscribe(changes)
            const fired = yield* PubSub.subscribe(fires)
            const listed = Effect.map(
              store.listed({ enabled: input.enabled, threadId: input.threadId, spentLimit: input.spentLimit ?? listedSpentTriggers }),
              rows => ({
                count: rows.length,
                state: JSON.stringify(rows),
              }),
            )

            return Stream.make(undefined).pipe(
              Stream.concat(Stream.merge(Stream.fromSubscription(changed), Stream.fromSubscription(fired))),
              Stream.mapEffect(() => listed),
              Stream.changesWith((left, right) => left.state === right.state),
              Stream.map(({ count }) => ({ count })),
            )
          }),
        )

      return [
        whenLoaded(exposeTools({ name: 'triggers-catalog', defaults: true, entries: catalogRows })),
        ...timerSource,
        ...cronSource,
        ...runSource,
        ...landingSource,
        ...guardSource,
        ...threadSource,
        ...eventSource,
        ...pluginSource,
        ...processSource,
        ...commandSources({
          spawner,
          listeners,
          pullRequestEvents: options.pullRequestEvents ?? defaultPullRequestEvents,
          pullRequestEventSettle: options.pullRequestEventSettle ?? '1 second',
        }),
        ...ownSources,
        contribute(triggersSources).impl({ name: 'registry', run: () => Effect.succeed([]) }),
        contribute(triggersCreate).impl({ name: 'store', run: input => save(input, { origin: 'api', file: null }) }),
        contribute(triggersList).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis
              const rows = yield* store.listed({ enabled: input.enabled, threadId: input.threadId, spentLimit: input.spentLimit ?? listedSpentTriggers })

              return yield* Effect.forEach(rows, stored => listedTrigger(stored, now))
            }),
        }),
        contribute(triggersWatch).impl({ name: 'store', run: watchListed }),
        contribute(triggersGet).impl({
          name: 'store',
          run: input => Effect.flatMap(Effect.all([load(input.id), Clock.currentTimeMillis]), ([stored, now]) => listedTrigger(stored, now)),
        }),
        contribute(triggersUpdate).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const current = (yield* load(input.id)).trigger
              const dedupKey = input.dedupKey === undefined ? current.dedupKey : input.dedupKey
              const optional: Writable<Pick<typeof triggersCreate.input.Type, 'dedupKey'>> = {}
              if (dedupKey !== null) optional.dedupKey = dedupKey
              return yield* save(
                {
                  id: current.id,
                  name: input.name ?? current.name,
                  source: input.source ?? current.source,
                  where: input.where ?? current.where,
                  action: input.action ?? current.action,
                  rateLimit: input.rateLimit ?? current.rateLimit,
                  onMissed: input.onMissed ?? current.onMissed,
                  once: input.once ?? current.once,
                  enabled: current.enabled,
                  ...optional,
                },
                { origin: current.origin, file: current.file },
              )
            }),
        }),
        ...[
          contribute(leftoversReleaseCheck).impl({
            name: 'triggers',
            match: { keys: ['trigger'] },
            run: input =>
              judgeRelease(input.record).pipe(
                Effect.map(verdict => ({ blocker: verdict.blocker, action: verdict.action })),
                Effect.mapError(leftoverFailure),
              ),
          }),
          contribute(leftoversRelease).impl({
            name: 'triggers',
            match: { keys: ['trigger'] },
            run: input => release(input.record).pipe(Effect.mapError(leftoverFailure)),
          }),
          contribute(leftoversScan).impl({
            name: 'triggers',
            match: { keys: ['trigger'] },
            run: input => scanWakes(input.thread ?? null).pipe(Effect.mapError(leftoverFailure)),
          }),
          contribute(leftoversReap).impl({
            name: 'triggers',
            match: { keys: ['trigger'] },
            run: input => reapWakes(input).pipe(Effect.mapError(leftoverFailure)),
          }),
        ].map(whenLoaded),
        ...[
          // Before the answer, not observed after it: a wake armed once the thread reads as archived is not one of these.
          contribute(threadsArchive).finalize({
            name: 'wakes-off',
            map: thread => Effect.map(wakesOffWithThread(thread.id), count => alsoWakes(thread, count, 'disabled')),
          }),
          contribute(threadsUnarchive).finalize({
            name: 'wakes-offered',
            map: thread => Effect.map(offerWakesBack(thread.id), count => alsoWakes(thread, count, 'still disabled')),
          }),
          contribute(threadsArchiveHolds).finalize({
            name: 'armed-wake',
            map: (output, input) =>
              store.list({ enabled: true, threadId: input.thread }).pipe(
                Effect.map(([armed]) =>
                  armed === undefined
                    ? output
                    : {
                        holds: [
                          ...output.holds,
                          {
                            by: 'triggers',
                            reason: `"${armed.trigger.name.slice(0, 300)}" will still wake it`,
                            hint: `Turn it off with notre triggers disable ${armed.trigger.id}, or archive the thread by hand.`,
                          },
                        ],
                      },
                ),
                Effect.mapError(error => new ThreadsStorageFailure({ message: error.message, hint: error.hint })),
              ),
          }),
        ].map(whenLoaded),
        contribute(triggersEnable).impl({ name: 'store', run: input => setEnabled(input.id, true) }),
        contribute(triggersDisable).impl({ name: 'store', run: input => setEnabled(input.id, false) }),
        contribute(triggersRemove).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const existing = yield* load(input.id)
              yield* store.remove(input.id)
              yield* rewatch
              yield* notify

              return existing.trigger
            }),
        }),
        contribute(triggersRunNow).impl({
          name: 'pipeline',
          run: input =>
            Effect.gen(function* () {
              const trigger = (yield* load(input.id)).trigger
              const event: SourceEvent = { key: input.key ?? null, subject: null, summary: input.summary ?? 'test fire', data: input.data ?? {} }
              const fired = yield* pipeline.handle({ trigger, event, mode: input.dryRun === true ? 'dryRun' : 'test' })
              return yield* Option.match(fired, {
                onNone: () => Effect.fail(new InvalidTrigger({ message: 'the test run was not recorded', hint: 'Check the server log, then retry.' })),
                onSome: Effect.succeed,
              })
            }),
        }),
        contribute(triggersHistory).impl({
          name: 'store',
          run: input => store.history({ id: input.id, threadId: input.threadId, outcomes: input.outcomes, limit: input.limit ?? 50 }),
        }),
        contribute(triggersAdmit).impl({ name: 'pipeline', strength: 'default', run: () => Effect.succeed({}) }),
        contribute(triggersWakeWords).impl({ name: 'pipeline', strength: 'default', run: ({ name, event }) => Effect.succeed({ name, event }) }),
        contribute(triggersRun).impl({
          name: 'supervisor',
          run: () => Stream.merge(Stream.fromPubSub(fires), Stream.fromEffect(supervisorLock.withPermit(supervise)).pipe(Stream.drain)),
        }),
        contribute(triggersWebhook).impl({ name: 'verify', run: webhook }),
        // Arming a command asks what running it asks; a stored trigger that keeps its command was asked for already.
        contribute(triggersCreate).admit({
          name: 'armed-calls',
          guard: input =>
            ArmingGuard.judge({ calls: ArmedCalls.ofTrigger(input), stored: storedOf(input.id), id: input.id, thread: wakeThreadOf(input.action) }),
        }),
        contribute(triggersUpdate).admit({
          name: 'armed-calls',
          guard: input =>
            ArmingGuard.judge({
              calls: ArmedCalls.ofTrigger(input),
              stored: storedOf(input.id),
              id: input.id,
              thread: input.action === undefined ? null : wakeThreadOf(input.action),
            }),
        }),
        contribute(wakeMe).admit({
          name: 'armed-calls',
          guard: input =>
            Effect.gen(function* () {
              const verdict = yield* ArmingGuard.judge({ calls: ArmedCalls.ofWake(input), stored: storedOf(undefined), id: undefined, thread: null })
              // A yes is for the exact call; a short id is replaced before the call runs, so that yes would not hold.
              // An id that names no one thread is refused before the call runs, with why.
              const shortened = verdict._tag === 'Ask' && (yield* wakeWithWholeThreads(input).pipe(Effect.orElseSucceed(() => input))) !== input

              return shortened
                ? Verdict.deny('this wake needs a yes, and a yes is for the exact call: give the whole thread id (threads.list shows it)')
                : verdict
            }),
        }),
        // Before the guards decide: they read the whole id, never the short one.
        contribute(wakeMe).prepare({ name: 'whole-ids', map: wakeWithWholeThreads }),
        contribute(wakeMe).impl({
          name: 'expand',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const threadId = input.threadId ?? invocation.scope.thread
              if (threadId === undefined)
                return yield* new InvalidTrigger({
                  message: 'wake.me needs a thread',
                  hint: 'Pass threadId, or call it from an agent turn (its thread is the default).',
                })
              const target = input.on === 'run' && input.target !== undefined && input.target.trim() !== '' ? yield* wholeRunIds(input.target) : input.target
              const expanded = expandWake(target === undefined ? input : { ...input, target }, threadId)
              if (expanded._tag === 'Invalid') return yield* new InvalidTrigger({ message: expanded.message, hint: expanded.hint })
              const trigger = yield* save(expanded.spec, { origin: 'api', file: null })

              const watched = input.on === 'thread' && target !== undefined && target !== threadId ? `, on messages in ${yield* threadNamed(target)}` : ''

              // A checks wait on a repository without checks can stay quiet for good: say so where the agent reads the answer.
              const noChecksYet =
                input.on === 'pr' &&
                (input.event ?? '')
                  .split(',')
                  .map(part => part.trim())
                  .includes('checks')
                  ? '. No checks yet is not an event: this wakes when the checks have finished, and stays quiet while the pull request has none.'
                  : ''

              return {
                trigger,
                summary: `${trigger.name}: ${trigger.summary}${trigger.once ? ' (once)' : ''} → wakes ${yield* threadNamed(threadId)}${watched}${noChecksYet}`,
              }
            }),
        }),
        // The observe tap exists only for operations a trigger watches (see rewatch).
        contributeEach({
          select: operation => watchedOperations.has(operation.id),
          build: operation => ({
            phase: 'observe',
            name: `watch-${operation.id}`,
            tap: event =>
              event._tag === 'Succeeded' || event._tag === 'Failed'
                ? Effect.gen(function* () {
                    const invocation = yield* CurrentInvocation
                    const at = yield* Clock.currentTimeMillis
                    const observed: OperationEvent = {
                      operation: operation.id,
                      outcome: event._tag === 'Succeeded' ? 'succeeded' : 'failed',
                      at,
                      correlationId: invocation.correlationId,
                      // An event reaches whoever armed the trigger, an agent too: a confidential call says only how it ended.
                      input: operation.confidential === true ? null : Template.bounded(asJson(event.input), 2_000),
                      output: operation.confidential === true ? null : Template.bounded(asJson(event._tag === 'Succeeded' ? event.output : event.error), 8_000),
                    }
                    yield* PubSub.publish(operationEvents, observed)
                  })
                : Effect.void,
          }),
        }),
        // The activity kind: contributed only when the activity plugin is in the generation too.
        ...triggerActivity,
        // A subagent parked on an armed wake reads waiting, not finished.
        ...ThreadWakes.contributions({ wakes: store.list({ enabled: true, wakes: true }), changes: Stream.fromPubSub(changes) }),
        // The page's "Remind me" rows and command: the shell lists them only while this plugin is on.
        contributeUi({
          plugin: 'triggers',
          entries: [
            remindCommand,
            runTriggerCommand,
            cancelTriggerCommand,
            ...threadAutomationsEntries(options.threadAutomations ?? 'both'),
            triggersPanel,
            triggerIdChip,
            triggerCodeChip,
            triggerFireCard,
          ],
        }),
        // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded.
        ...[
          exposeTools({
            name: 'triggers',
            entries: triggerExposures,
          }),
        ].map(whenLoaded),
      ]
    }),
  })
}

/** Config files act as the project, not as whoever booted the runtime. */
const withProjectParticipant = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, CurrentInvocation, { participant: { id: 'project', kind: 'service' }, scope: {}, correlationId: 'triggers:files' })
