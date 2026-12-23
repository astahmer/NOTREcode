import { Verdict } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { ModelRequest, modelsList } from '@notrecode/models/contracts'
import { NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import type { UsageCorrection, UsageEntry } from '@notrecode/runtime-contracts/usage'
import { runsGet, runsPause, runsResume, runsRetry } from '@notrecode/runs/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { Clock, Effect, Option, Schema, type Scope } from 'effect'
import type { AlertRecipients, Budget, BudgetEntry, BudgetStatus } from './contracts.ts'
import { budgetAlertKey, budgetsExceededKind, budgetsProducer, budgetsThresholdKind } from './notification.ts'
import { type QuotaBaseline, type RunLink, scopeColumn, type SpendColumn, type Store, type Totals } from './store.ts'
import { BudgetWindows, type WindowSpan } from './windows.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

export interface EngineOptions {
  readonly store: Store
  /** Budgets from `plugins.builtin.budgets.config.budgets`; stored ones with the same id shadow them. */
  readonly configured: ReadonlyArray<Budget>
  /** Output ceiling of a model call whose request sets no `maxOutputTokens`; reserved only until a call to the model was seen. */
  readonly maxOutputTokens: number
  /** How long cached totals, definitions and prices are trusted before they are read again (another process may write). */
  readonly cacheMillis: number
  /** Where resumed runs are driven. */
  readonly scope: Scope.Scope
  /** The installation's owner: the runtime's configured participant (`participant` in config.json). */
  readonly owner: string
  /** Who gets an alert for an installation- or project-scoped budget. Default `both`. */
  readonly alertRecipients: AlertRecipients
}

/** Who and what a call or a recorded spend is attributed to. */
export interface Attribution {
  readonly participant: string
  readonly agent: string | null
  readonly thread: string | null
  readonly project: string | null
  readonly runId: string | null
  readonly rootRun: string | null
  readonly triggerId: string | null
}

/** The budget entries the store last returned, valid while they are newer than the cache window. */
interface DefinitionsCache {
  loadedAt: number
  entries: ReadonlyArray<BudgetEntry>
  /** The stored budgets' fingerprint when they were read (`store.revision`): another process's set or remove moves it. */
  fingerprint: string
}

/** A model's price per million tokens, in the engine's own units. */
interface ModelPrice {
  readonly input: number
  readonly output: number
}

/** Model prices by model id, valid while they are newer than the cache window. */
interface PricesCache {
  loadedAt: number
  byModel: ReadonlyMap<string, ModelPrice>
}

const installationKey = '*'
const maxSubjects = 20
const pausable = new Set(['running', 'queued'])

const QuotaWindowLite = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  usedPercent: Schema.NullOr(Schema.Number),
  resetsAt: Schema.NullOr(Schema.Number),
})
const QuotaLite = Schema.Struct({ account: Schema.String, windows: Schema.Array(QuotaWindowLite) })
const AccountViewLite = Schema.Struct({ account: Schema.Struct({ id: Schema.String }), quota: Schema.NullOr(QuotaLite) })
export const decodeQuota = Schema.decodeUnknownOption(QuotaLite)
export const decodeAccountViews = Schema.decodeUnknownOption(Schema.Array(AccountViewLite))
const decodeRequest = Schema.decodeUnknownOption(ModelRequest)
type QuotaWindowLite = typeof QuotaWindowLite.Type

/** dshfiles' pace model: a reset is a `resetsAt` that moved more than an hour later, never an exact match. */
const resetJitterMillis = 3_600_000

const planKinds = new Set(['session', 'weekly', 'monthly'])

/** The metrics that read an ai-accounts subscription window instead of the spend ledger. */
const quotaMetric = (budget: Budget) => budget.metric === 'quotaPercent' || budget.metric === 'quotaShare'

/** The person a call is made for: the caller when it is one, else whoever it acts on behalf of. */
const humanBehind = (participant: Participant | undefined): string | undefined =>
  participant === undefined ? undefined : participant.kind === 'human' ? participant.id : humanBehind(participant.onBehalfOf)

const triggerIn = (participant: Participant | undefined): string | undefined =>
  participant === undefined ? undefined : participant.id.startsWith('trigger:') ? participant.id.slice('trigger:'.length) : triggerIn(participant.onBehalfOf)

/** A trigger fire's calls carry `trigger:<id>:<fire>` as their correlation id; its runs act as `trigger:<id>`. */
const triggerOf = (invocation: Invocation): string | null => {
  const correlated = /^trigger:([^:]+):/.exec(invocation.correlationId)?.[1]
  return correlated ?? triggerIn(invocation.participant) ?? null
}

/** A run error's tag, its text (`message`, or a kernel refusal's `reason`) and its recovery hint. */
const describeFailure = (error: { readonly _tag: string }): string => {
  const text =
    'message' in error && typeof error.message === 'string' && error.message !== ''
      ? error.message
      : 'reason' in error && typeof error.reason === 'string'
        ? error.reason
        : ''
  const hint = 'hint' in error && typeof error.hint === 'string' ? ` ${error.hint}` : ''
  return `${error._tag}: ${text}${hint}`
}

/** Characters per token for estimates, the same rule the models plugin uses when a provider reports none. */
const charactersPerToken = 4

/** How far a `windows` rule has come: the windows it has passed, of how many it covers, and the latest reset time. */
interface WindowProgress {
  readonly seen: number
  readonly of: number
  readonly resetsAt: number | null
}

/** A rule's period end: its own `until`, the end its `windows` count computes once known (earliest wins), or null. */
const untilOf = (budget: Budget, progress: WindowProgress | null): number | null => {
  const computed = progress !== null && progress.seen >= progress.of - 1 ? progress.resetsAt : null
  const explicit = budget.until ?? null
  if (computed === null) return explicit
  return explicit === null ? computed : Math.min(explicit, computed)
}

export const makeEngine = (options: EngineOptions) => {
  const store = options.store
  const links = new Map<string, RunLink | null>()
  /** Running totals per subject and window, valid while the ledger's newest sequence number is `seq`. */
  const totalsCache = new Map<string, { seq: number; totals: Totals }>()
  const quotas = new Map<string, ReadonlyArray<QuotaWindowLite>>()
  /** The largest output, in tokens, a call to each model wrote in this process: what the next call is reserved at. */
  const observedOutput = new Map<string, number>()
  let quotasSeeded = false
  let definitions: DefinitionsCache = { loadedAt: -Infinity, entries: [], fingerprint: '' }
  let prices: PricesCache = {
    loadedAt: -Infinity,
    byModel: new Map(),
  }

  const entries = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    if (now - definitions.loadedAt < options.cacheMillis) return definitions.entries
    const [stored, revision] = yield* Effect.all([store.definitions, store.revision])

    const storedIds = new Set(stored.map(budget => budget.id))
    const merged: ReadonlyArray<BudgetEntry> = [
      ...options.configured.filter(budget => !storedIds.has(budget.id)).map(budget => ({ budget, source: 'config' as const })),
      ...stored.map(budget => ({ budget, source: 'stored' as const })),
    ].toSorted((left, right) => left.budget.id.localeCompare(right.budget.id))
    definitions = { loadedAt: now, entries: merged, fingerprint: revision.definitions }
    return merged
  })
  const invalidateDefinitions = Effect.sync(() => {
    definitions = { loadedAt: -Infinity, entries: [], fingerprint: '' }
  })
  /**
   * Read only on the way to a refusal, never on an allowed call: a budget another process set or removed since the
   * definitions were cached (`notre budgets set` beside a server, then Retry) drops the cache, and the caller decides again.
   */
  const definitionsMoved = Effect.gen(function* () {
    const latest = (yield* store.revision).definitions
    if (latest === definitions.fingerprint) return false
    yield* invalidateDefinitions

    return true
  })
  /** The rules that hold now: enabled, inside their `from`/`until` period, and with windows left to cover. */
  const active = Effect.gen(function* () {
    const all = yield* entries
    const now = yield* Clock.currentTimeMillis
    const inside = all.map(entry => entry.budget).filter(budget => budget.enabled !== false && (budget.from === undefined || now >= budget.from))
    return yield* Effect.filter(inside, budget =>
      Effect.gen(function* () {
        const progress = yield* progressOf(budget)

        const until = untilOf(budget, progress)
        if (until !== null && now >= until) return false
        return progress === null || progress.seen < progress.of
      }),
    )
  })

  /** A run's place in its tree, or `null` when the id is not a run (a CLI call's correlation id). Cached. */
  const linkOf = (id: string): Effect.Effect<RunLink | null, never, Kernel> =>
    Effect.gen(function* () {
      const cached = links.get(id)
      if (cached !== undefined) return cached
      const stored = yield* Effect.orElseSucceed(store.link(id), () => Option.none<RunLink>())
      if (Option.isSome(stored)) {
        links.set(id, stored.value)
        return stored.value
      }
      const kernel = yield* Kernel
      const run = yield* Effect.option(kernel.invoke(runsGet, { runId: id }))
      if (links.size > 10_000) links.clear()
      if (Option.isNone(run)) {
        links.set(id, null)
        return null
      }
      const link: RunLink = { runId: id, rootRun: id, parentRun: null, triggerId: null, createdAt: run.value.createdAt }
      yield* Effect.ignore(store.putLink(link))

      links.set(id, link)
      return link
    })

  /** The root of the run tree `runId` belongs to; a run budgets never saw is its own root. */
  const rootOf = (runId: string) => Effect.map(linkOf(runId), link => link?.rootRun ?? runId)

  /** Called before a run starts: its parent is the run (or trigger fire) whose call started it. */
  const registerRun = (runId: string) =>
    Effect.gen(function* () {
      if ((links.get(runId) ?? null) !== null) return
      const caller = yield* CurrentInvocation
      const parent = caller.correlationId === runId ? null : yield* linkOf(caller.correlationId)
      const link: RunLink = {
        runId,
        rootRun: parent?.rootRun ?? runId,
        parentRun: parent === null ? null : caller.correlationId,
        triggerId: parent?.triggerId ?? triggerOf(caller),
        createdAt: yield* Clock.currentTimeMillis,
      }
      yield* store.putLink(link)
      links.set(runId, link)
      // Spend recorded under this run before the link moved to its root: re-read the affected totals.
      for (const key of totalsCache.keys()) if (key.startsWith('root_run|') || key.startsWith('trigger_id|')) totalsCache.delete(key)
    }).pipe(Effect.catchCause(cause => Effect.logWarning('budgets could not link a run to its tree; it counts as its own root', cause)))

  const attribute = (input: { readonly invocation: Invocation; readonly thread?: string | undefined; readonly participant?: string | undefined }) =>
    Effect.gen(function* () {
      const invocation = input.invocation
      const link = yield* linkOf(invocation.correlationId)

      return {
        participant: input.participant ?? invocation.participant.id,
        agent: invocation.participant.kind === 'agent' ? invocation.participant.id : null,
        thread: input.thread ?? invocation.scope.thread ?? null,
        project: invocation.scope.project ?? null,
        runId: link === null ? null : link.runId,
        rootRun: link === null ? null : link.rootRun,
        triggerId: link?.triggerId ?? triggerOf(invocation),
      } satisfies Attribution
    })

  /** The subject a budget counts this attribution under, or undefined when the budget does not cover it. */
  const keyFor = (budget: Budget, attribution: Attribution): string | undefined => {
    const keys = {
      installation: installationKey,
      project: attribution.project,
      thread: attribution.thread,
      agent: attribution.agent,
      participant: attribution.participant,
      trigger: attribution.triggerId,
      run: attribution.rootRun,
    } satisfies Record<Budget['scope'], string | null>
    const key = keys[budget.scope]
    if (key === null) return undefined
    if (budget.subject === undefined) return key
    return key === budget.subject || key === `agent:${budget.subject}` ? key : undefined
  }

  const columnOf = (budget: Budget): SpendColumn | null => scopeColumn[budget.scope]

  /** Calendar windows key on their start; a rolling window moves every call, so it is summed again each time. */
  const cacheKeyOf = (budget: Budget, key: string, span: WindowSpan) => `${columnOf(budget) ?? '*'}|${key}|${span.start}`

  const totalsFor = (input: { readonly column: SpendColumn | null; readonly key: string; readonly span: WindowSpan; readonly budget: Budget }) =>
    Effect.gen(function* () {
      // One primary-key lookup validates the cache against every writer (another process, a run pinned to an older
      // generation of this plugin); the sum is read again only when spend landed that this copy did not count.
      const seq = (yield* store.revision).seq
      const cacheKey = cacheKeyOf(input.budget, input.key, input.span)
      const cached = totalsCache.get(cacheKey)
      if (cached !== undefined && cached.seq === seq && input.budget.window !== 'rolling') return cached.totals
      const totals = yield* store.totals({ column: input.column, key: input.column === null ? null : input.key, from: input.span.start })

      if (totalsCache.size > 5_000) totalsCache.clear()
      totalsCache.set(cacheKey, { seq, totals })
      return totals
    })

  const seedQuotas = Effect.gen(function* () {
    if (quotasSeeded) return
    quotasSeeded = true
    const kernel = yield* Kernel
    const views = yield* Effect.option(kernel.invokeEncoded('accounts.list', {}))
    Option.flatMap(views, decodeAccountViews).pipe(
      Option.map(found => {
        for (const view of found) if (view.quota !== null && !quotas.has(view.account.id)) quotas.set(view.account.id, view.quota.windows)
      }),
    )
  })

  const quotaPercent = (budget: Budget) =>
    Effect.gen(function* () {
      yield* seedQuotas

      const counted = quotaWindowsFor(budget)
      return Math.round(Math.max(0, ...counted.map(window => window.usedPercent ?? 0)))
    })

  /** The windows a quota rule reads: one id or kind, else every plan kind the account reported. */
  const quotaWindowsFor = (budget: Budget) => {
    const windows = quotas.get(budget.account ?? '') ?? []
    return windows.filter(window =>
      budget.quotaWindow === undefined ? planKinds.has(window.kind) : window.id === budget.quotaWindow || window.kind === budget.quotaWindow,
    )
  }

  /** No reading at all (or no usable percent): the rule cannot say what it spent, and never pretends it spent nothing. */
  const quotaUnknown = (budget: Budget) =>
    Effect.gen(function* () {
      yield* seedQuotas

      return !quotaWindowsFor(budget).some(window => window.usedPercent !== null)
    })

  const writeBaseline = (baseline: QuotaBaseline) =>
    store
      .putBaseline(baseline)
      .pipe(Effect.withSpan('budgets baseline', { attributes: { budget: baseline.budgetId, window: baseline.windowId, resetsSeen: baseline.resetsSeen } }))

  /** A new window: its reset moved over an hour later, or a reading with no reset time dropped its used percent. */
  const isReset = (baseline: QuotaBaseline, usedPercent: number, resetsAt: number | null) => {
    if (resetsAt !== null && baseline.resetsAt !== null) return resetsAt > baseline.resetsAt + resetJitterMillis
    return resetsAt === null && baseline.resetsAt === null && usedPercent < baseline.lastUsed
  }

  /** Advances one rule's baseline for one window: a reset carries what the window spent and starts the next at 0. */
  const advanceBaseline = (budget: Budget, window: QuotaWindowLite) =>
    Effect.gen(function* () {
      const usedPercent = window.usedPercent
      if (usedPercent === null) return
      const from = budget.from ?? 0
      const resetsAt = window.resetsAt ?? null
      const found = yield* store.baseline({ budgetId: budget.id, from, windowId: window.id })
      if (Option.isNone(found)) {
        yield* writeBaseline({
          budgetId: budget.id,
          from,
          windowId: window.id,
          usedAtStart: usedPercent,
          resetsAt,
          carried: 0,
          lastUsed: usedPercent,
          resetsSeen: 0,
        })
        return
      }
      const baseline = found.value
      if (isReset(baseline, usedPercent, resetsAt))
        yield* writeBaseline({
          ...baseline,
          usedAtStart: usedPercent,
          resetsAt,
          carried: baseline.carried + Math.max(0, baseline.lastUsed - baseline.usedAtStart),
          lastUsed: usedPercent,
          resetsSeen: baseline.resetsSeen + 1,
        })
      else yield* writeBaseline({ ...baseline, resetsAt: resetsAt ?? baseline.resetsAt, lastUsed: usedPercent })
    })

  /** How many provider windows a `windows` rule has passed since `from`: the one current at `from` counts as the first. */
  const progressOf = (budget: Budget) =>
    Effect.gen(function* () {
      const of = budget.windows
      if (of === undefined) return null
      yield* seedQuotas
      const from = budget.from ?? 0
      const found = (yield* Effect.forEach(quotaWindowsFor(budget), window => store.baseline({ budgetId: budget.id, from, windowId: window.id }))).flatMap(
        Option.toArray,
      )

      if (found.length === 0) return { seen: 0, of, resetsAt: null }
      const latest = found.reduce((left, right) => (right.resetsSeen > left.resetsSeen ? right : left))
      return { seen: latest.resetsSeen, of, resetsAt: latest.resetsAt }
    })

  /** The share a `quotaShare` rule spent: what it carried across resets, plus the window's own spend since its baseline. */
  const quotaShare = (budget: Budget) =>
    Effect.gen(function* () {
      yield* seedQuotas
      const from = budget.from ?? 0
      const windows = quotaWindowsFor(budget).filter(window => window.usedPercent !== null)
      if (windows.length === 0) return { spent: 0, unknown: true }
      const spends = yield* Effect.forEach(windows, window =>
        Effect.gen(function* () {
          const found = yield* store.baseline({ budgetId: budget.id, from, windowId: window.id })
          if (Option.isSome(found)) return found.value.carried + Math.max(0, found.value.lastUsed - found.value.usedAtStart)
          // The rule was set after this reading: it starts counting here, never from before it existed.
          const usedPercent = window.usedPercent ?? 0
          yield* writeBaseline({
            budgetId: budget.id,
            from,
            windowId: window.id,
            usedAtStart: usedPercent,
            resetsAt: window.resetsAt ?? null,
            carried: 0,
            lastUsed: usedPercent,
            resetsSeen: 0,
          })

          return 0
        }),
      )

      return { spent: Math.round(Math.max(0, ...spends)), unknown: false }
    })

  /** Spend in the budget's current window for one subject, from cached running totals. */
  const spentFor = (budget: Budget, key: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const span = BudgetWindows.at(budget, now)
      switch (budget.metric) {
        case 'quotaPercent':
          return { spent: yield* quotaPercent(budget), span, unknown: yield* quotaUnknown(budget) }
        case 'quotaShare': {
          const share = yield* quotaShare(budget)
          return { spent: share.spent, span, unknown: share.unknown }
        }
        case 'wallMillis': {
          const root = yield* linkOf(key)
          return { spent: root === null ? 0 : Math.max(0, now - root.createdAt), span, unknown: false }
        }
        case 'costMicros':
        case 'tokens':
        case 'calls': {
          const totals = yield* totalsFor({ column: columnOf(budget), key, span, budget })
          return { spent: totals[budget.metric], span, unknown: false }
        }
      }
    })

  const priceOf = (model: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      if (now - prices.loadedAt >= options.cacheMillis * 12) {
        const kernel = yield* Kernel
        const listed = yield* kernel.invoke(modelsList, {}).pipe(Effect.orElseSucceed(() => []))
        prices = {
          loadedAt: now,
          byModel: new Map(
            listed.flatMap(info =>
              info.price === null ? [] : [[info.id, { input: info.price.inputPerMillion, output: info.price.outputPerMillion }] as const],
            ),
          ),
        }
      }

      return prices.byModel.get(model)
    })

  /**
   * What the next call would add, before it runs. A model call: its prompt at four characters per token plus the output
   * earlier calls to the model wrote (their largest), at the model's price. The output ceiling (`maxOutputTokens`) is only
   * a bound: reserving it on every call refused the last calls of runs that would have ended well under a tight cap.
   * Until a call to the model was seen, the ceiling stands. A call that writes more than expected lands past the limit
   * by at most its ceiling; the overshoot is recorded in the pause alert, and the next call is refused. Anything else (starting a turn, a code program, a trigger fire) adds nothing
   * itself and is refused only once the budget is spent.
   */
  const estimate = (budget: Budget, operationId: string, input: Schema.Json) =>
    Effect.gen(function* () {
      if (operationId !== 'models.invoke') return 0
      const request = decodeRequest(input)
      if (Option.isNone(request)) return 0
      if (budget.metric === 'calls') return 1
      if (budget.metric !== 'costMicros' && budget.metric !== 'tokens') return 0
      const characters = (request.value.system?.length ?? 0) + JSON.stringify(request.value.messages).length + JSON.stringify(request.value.tools ?? []).length
      const inputTokens = Math.ceil(characters / charactersPerToken)
      const ceiling = request.value.maxOutputTokens ?? options.maxOutputTokens
      const outputTokens = Math.min(ceiling, observedOutput.get(request.value.model) ?? ceiling)
      if (budget.metric === 'tokens') return inputTokens + outputTokens
      const price = yield* priceOf(request.value.model)

      return price === undefined ? 0 : Math.ceil((inputTokens * price.input + outputTokens * price.output) / 1_000_000)
    })

  const describeSpend = (budget: Budget, key: string, spent: number) =>
    `budget ${budget.id} (${budget.scope}${budget.scope === 'installation' ? '' : ` ${key}`}): ${spent}${BudgetWindows.unit(budget)} of ${budget.limit}${BudgetWindows.unit(budget)} spent in ${BudgetWindows.words(budget)}`

  const recovery = (budget: Budget) =>
    `Raise it with \`notre budgets set ${budget.id} --limit <n>\` or allow one call with \`notre budgets override ${budget.id}\`; held runs continue with \`notre budgets resume ${budget.id}\`.`

  /**
   * Who an alert goes to. A budget scoped to one participant, agent, trigger, thread or run belongs to the person it
   * covers. An installation or project budget spends the installation's money, so its owner hears about it too, unless
   * `alertRecipients` narrows that (`caller`, `owner`); one person never gets the same row twice.
   */
  const recipientsOf = (input: { readonly budget: Budget; readonly invocation?: Invocation | undefined }): ReadonlyArray<string> => {
    if (input.budget.notify !== undefined) return [input.budget.notify]
    const caller = humanBehind(input.invocation?.participant)
    const scoped = input.budget.scope === 'installation' || input.budget.scope === 'project'
    if (!scoped) return [caller ?? options.owner]
    if (options.alertRecipients === 'owner') return [options.owner]
    if (options.alertRecipients === 'caller') return [caller ?? options.owner]
    return [...new Set([caller ?? options.owner, options.owner])]
  }

  /**
   * Who an alert is published for: the budgets producer, in-process, so the center accepts its kinds from nobody else.
   */
  const asProducer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      withInvocation({ participant: budgetsProducer, scope: {}, correlationId: 'budgets-notification' }),
      Effect.provideService(CallerGrant, undefined),
    )

  /**
   * One neutral event per recipient, published under the budgets producer: the center stores it if one is loaded, and
   * nothing happens if it is not. `level` and `window` make the event idempotent: the same crossing of the same window
   * updates one row instead of stacking another.
   */
  const notify = (input: {
    readonly budget: Budget
    readonly key: string
    readonly window: number
    readonly level: 'alert' | 'pause' | 'refused'
    readonly percent: number
    readonly title: string
    readonly body: string
    readonly invocation?: Invocation
  }) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const dedupeKey = budgetAlertKey({ budgetId: input.budget.id, subject: input.key, window: input.window, level: input.level })
      yield* Effect.forEach(
        recipientsOf(input),
        recipient =>
          asProducer(
            NotificationKinds.publish({
              kind: input.level === 'alert' ? budgetsThresholdKind : budgetsExceededKind,
              payload: { budgetId: input.budget.id, scope: input.budget.scope, subject: input.key, percent: input.percent },
              audience: { _tag: 'Participant', participant: recipient },
              eventId: `${dedupeKey}:${recipient}`.slice(0, 200),
              dedupeKey,
              subject: {
                kind: 'budget',
                id: input.budget.id,
                label: input.budget.id,
                ...(input.budget.scope === 'thread' && input.key !== installationKey ? { thread: input.key } : {}),
              },
              title: input.title,
              body: input.body,
              occurredAt: at,
            }),
          ),
        { discard: true },
      )
    }).pipe(Effect.withSpan('budgets notify', { attributes: { budget: input.budget.id, level: input.level } }))

  /** Running runs the budget covers: the run tree, or the runs that spent under this subject in the window. */
  const runsInScope = (budget: Budget, key: string, span: WindowSpan, current: string | null) =>
    Effect.gen(function* () {
      const column = columnOf(budget)
      const candidates =
        budget.scope === 'run'
          ? [key, ...(yield* store.treeRuns(key))]
          : yield* store.runsIn({ column, key: column === null ? null : key, from: budget.window === 'run' ? 0 : span.start })

      return [...new Set(current === null ? candidates : [...candidates, current])]
    })

  const pauseRuns = (input: {
    readonly budget: Budget
    readonly key: string
    readonly span: WindowSpan
    readonly current: string | null
    readonly reason: string
  }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const now = yield* Clock.currentTimeMillis
      const candidates = yield* runsInScope(input.budget, input.key, input.span, input.current)
      const paused = yield* Effect.forEach(candidates, runId =>
        Effect.gen(function* () {
          const run = yield* Effect.option(kernel.invoke(runsGet, { runId }))
          if (Option.isNone(run) || !pausable.has(run.value.state)) return []
          // A run tree a person let through with a run-scoped override keeps going.
          if (yield* store.hasRunOverride({ budgetId: input.budget.id, rootRun: yield* rootOf(runId) })) return []
          // The guard pauses as itself, so the run says the budget stopped it, not the agent whose call crossed the limit.
          const result = yield* Effect.option(
            kernel
              .invoke(runsPause, { runId })
              .pipe(withInvocation({ participant: { id: `budgets/${input.budget.id}`, kind: 'service' }, scope: {}, correlationId: `budgets-pause:${runId}` })),
          )
          if (Option.isNone(result)) return []
          yield* store.hold({ runId, budgetId: input.budget.id, subject: input.key, mode: 'paused', reason: input.reason, at: now })

          return [runId]
        }),
      )

      return paused.flat()
    })

  /** After spend landed: one alert per window at `alertPercent`, and at `pausePercent` the runs in scope pause once. */
  const thresholds = (input: { readonly budget: Budget; readonly key: string; readonly current: string | null; readonly invocation?: Invocation }) =>
    Effect.gen(function* () {
      const { budget, key } = input
      const { spent, span } = yield* spentFor(budget, key)
      const percent = budget.limit === 0 ? (spent > 0 ? 100 : 0) : Math.floor((spent * 100) / budget.limit)
      const now = yield* Clock.currentTimeMillis
      const claim = (level: string) => store.claimAlert({ budgetId: budget.id, subject: key, windowStart: span.bucket, level, at: now })
      const pauseAt = budget.pausePercent ?? 100
      const alertAt = budget.alertPercent ?? 80
      if (percent >= pauseAt) {
        if (!(yield* claim('pause'))) return
        yield* claim('alert')
        const overshoot = spent - budget.limit
        yield* Effect.annotateCurrentSpan({ budget: budget.id, overshoot: Math.max(0, overshoot) })
        const reason = `${describeSpend(budget, key, spent)} (${percent}%)${overshoot > 0 ? `, ${overshoot}${BudgetWindows.unit(budget)} over its limit` : ''}`
        const paused = yield* pauseRuns({ budget, key, span, current: input.current, reason })
        yield* notify({
          budget,
          key,
          window: span.bucket,
          level: 'pause',
          percent,
          title: `Budget ${budget.id} reached ${percent}%`,
          body: `${reason}. ${paused.length === 0 ? 'No run was running.' : `Paused ${TextKit.plural({ count: paused.length, one: 'run' })} at the next step: ${paused.join(', ')}.`} ${recovery(budget)}`,
          ...(input.invocation === undefined ? {} : { invocation: input.invocation }),
        })
        return
      }
      if (percent >= alertAt && (yield* claim('alert')))
        yield* notify({
          budget,
          key,
          window: span.bucket,
          level: 'alert',
          percent,
          title: `Budget ${budget.id} at ${percent}%`,
          body: `${describeSpend(budget, key, spent)}. Work continues; at ${pauseAt}% running runs pause. ${recovery(budget)}`,
          ...(input.invocation === undefined ? {} : { invocation: input.invocation }),
        })
    })

  /** `usage.record` finalize: append the attributed spend, bump the cached totals, then check thresholds. */
  const recordSpend = (entry: UsageEntry) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const attribution = yield* attribute({ invocation, thread: entry.thread, participant: entry.participant })
      const tokens = entry.inputTokens + entry.outputTokens
      if (observedOutput.size > 1_000) observedOutput.clear()
      observedOutput.set(entry.model, Math.max(observedOutput.get(entry.model) ?? 0, entry.outputTokens))
      const seq = yield* store.record({
        at: entry.at,
        runId: attribution.runId,
        rootRun: attribution.rootRun,
        triggerId: attribution.triggerId,
        project: attribution.project,
        thread: attribution.thread,
        participant: attribution.participant,
        agent: attribution.agent,
        model: entry.model,
        costMicros: entry.costMicros,
        tokens,
      })
      const budgets = yield* active
      const bumped = new Set<string>()
      for (const budget of budgets) {
        const key = keyFor(budget, attribution)
        if (key === undefined || quotaMetric(budget) || budget.metric === 'wallMillis') continue
        const cacheKey = cacheKeyOf(budget, key, BudgetWindows.at(budget, entry.at))
        const cached = totalsCache.get(cacheKey)
        // Only a total that was current just before this row can absorb it; any other is re-read on its next use.
        if (cached === undefined || bumped.has(cacheKey) || cached.seq !== seq - 1) continue
        bumped.add(cacheKey)
        cached.seq = seq
        cached.totals = { costMicros: cached.totals.costMicros + entry.costMicros, tokens: cached.totals.tokens + tokens, calls: cached.totals.calls + 1 }
      }
      yield* Effect.forEach(
        budgets.flatMap(budget => {
          const key = keyFor(budget, attribution)
          return key === undefined || quotaMetric(budget) ? [] : [{ budget, key }]
        }),
        ({ budget, key }) => thresholds({ budget, key, current: attribution.runId, invocation }),
        { discard: true },
      )
    }).pipe(Effect.withSpan('budgets record'))

  /** `usage.correctCopies` finalize: the call's fact gets the new amounts, and every total is read again. */
  const correctSpend = (call: UsageCorrection) =>
    Effect.gen(function* () {
      const changed = yield* store.correct(call)
      // The totals are kept by the newest fact's number, which a correction does not move.
      if (changed) totalsCache.clear()

      return changed
    }).pipe(Effect.withSpan('budgets correct'))

  /** A fresh quota reading from ai-accounts: cache it, advance the rules that count windows, then check their thresholds. */
  const recordQuota = (quota: typeof QuotaLite.Type) =>
    Effect.gen(function* () {
      quotas.set(quota.account, quota.windows)
      const budgets = (yield* active).filter(budget => quotaMetric(budget) && budget.account === quota.account)
      yield* Effect.forEach(
        budgets.filter(budget => budget.metric === 'quotaShare' || budget.windows !== undefined),
        budget => Effect.forEach(quotaWindowsFor(budget), window => advanceBaseline(budget, window), { discard: true }),
        { discard: true },
      )
      yield* Effect.forEach(budgets, budget => thresholds({ budget, key: budget.subject ?? installationKey, current: null }), { discard: true })
    })

  /** The admit guard: refuses (or asks) before a call that would take a covered subject over its limit. */
  const admit = (operationId: string, input: Schema.Json) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const thread = operationId === 'triggers.admit' ? threadOfAdmit(input) : undefined
      const attribution = yield* attribute({ invocation, thread })
      let budgets = yield* active
      let verdict: Verdict = Verdict.allow
      let reread = false
      decide: for (;;) {
        for (const budget of budgets) {
          const key = keyFor(budget, attribution)
          if (key === undefined) continue
          const { spent, span } = yield* spentFor(budget, key)
          const next = yield* estimate(budget, operationId, input)
          const over = next > 0 ? spent + next > budget.limit : spent >= budget.limit
          if (!over) continue
          // Once per call, before an override is spent: decide again on budgets another process changed since.
          if (!reread && (yield* definitionsMoved)) {
            reread = true
            budgets = yield* active
            verdict = Verdict.allow
            continue decide
          }
          if (attribution.rootRun !== null && (yield* store.hasRunOverride({ budgetId: budget.id, rootRun: attribution.rootRun }))) continue
          // A model call spends against every metric, including the two no estimate can size (a subscription's quota and a
          // run tree's clock), so it spends the override. Starting a turn or a program spends nothing itself: it only
          // checks that an override exists, and the model call it leads to spends it.
          const spends = next > 0 || operationId === 'models.invoke'
          if (spends ? yield* store.consumeOverride({ budgetId: budget.id, subject: key }) : yield* hasOverride(budget.id, key)) continue
          const reason = `${describeSpend(budget, key, spent)}${next > 0 ? `; this call needs about ${next}${BudgetWindows.unit(budget)}` : ''}. ${recovery(budget)}`
          const now = yield* Clock.currentTimeMillis
          if (attribution.runId !== null && operationId !== 'triggers.admit')
            yield* store.hold({ runId: attribution.runId, budgetId: budget.id, subject: key, mode: 'refused', reason, at: now })
          if (yield* store.claimAlert({ budgetId: budget.id, subject: key, windowStart: span.bucket, level: 'refused', at: now }))
            yield* notify({
              budget,
              key,
              window: span.bucket,
              level: 'refused',
              percent: budget.limit === 0 ? 100 : Math.floor((spent * 100) / budget.limit),
              title: `Budget ${budget.id} refused a call`,
              body: `${operationId}: ${reason}`,
              invocation,
            })
          verdict = budget.onExceed === 'ask' ? Verdict.ask(reason) : Verdict.deny(reason)
          if (verdict._tag === 'Deny') return verdict
        }
        return verdict
      }
    }).pipe(
      Effect.withSpan('budgets admit', { attributes: { operation: operationId } }),
      // Fail closed: an unknown spend must not let a paid call through.
      Effect.catchCause(cause =>
        Effect.as(
          Effect.logWarning('budget check failed', cause),
          Verdict.deny('the budget check failed; check the installation database, or disable the budgets plugin (notre plugins disable budgets).'),
        ),
      ),
    )

  const hasOverride = (budgetId: string, key: string) =>
    Effect.map(store.overrides(budgetId), granted => (granted.get(key) ?? 0) + (granted.get(installationKey) ?? 0) > 0)

  /** The state a spend and its percent mean; `unknown` when the account reported no reading at all. */
  const stateOf = (input: { readonly unknown: boolean; readonly percent: number; readonly alertPercent: number }): BudgetStatus['state'] => {
    if (input.unknown) return 'unknown'
    if (input.percent >= 100) return 'exhausted'
    return input.percent >= input.alertPercent ? 'alert' : 'ok'
  }

  const statusOf = (budget: Budget, key: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const { spent, span, unknown } = yield* spentFor(budget, key)
      const progress = yield* progressOf(budget)
      const overrides = yield* store.overrides(budget.id)
      const held = yield* store.holds({ budgetId: budget.id, subject: key })

      const percent = budget.limit === 0 ? (spent > 0 ? 100 : 0) : Math.floor((spent * 100) / budget.limit)
      const status: BudgetStatus = {
        id: budget.id,
        scope: budget.scope,
        metric: budget.metric,
        window: budget.window,
        subject: budget.scope === 'installation' ? null : key,
        spent,
        limit: budget.limit,
        remaining: Math.max(0, budget.limit - spent),
        percent,
        state: stateOf({ unknown, percent, alertPercent: budget.alertPercent ?? 80 }),
        windowStart: span.start,
        windowEnd: span.end,
        forecast: quotaMetric(budget) ? null : BudgetWindows.forecast({ spent, span, now }),
        until: untilOf(budget, progress),
        windows: progress === null ? null : { seen: progress.seen, of: progress.of },
        overrides: (overrides.get(key) ?? 0) + (overrides.get(installationKey) ?? 0),
        held: held.map(row => row.held),
      }
      return status
    })

  const subjectsOf = (budget: Budget, thread: string | undefined) =>
    Effect.gen(function* () {
      if (budget.scope === 'installation' || quotaMetric(budget)) return [budget.subject ?? installationKey]
      if (budget.subject !== undefined) return [budget.subject]
      const column = columnOf(budget)
      if (column === null) return [installationKey]
      const span = BudgetWindows.at(budget, yield* Clock.currentTimeMillis)
      const seen = yield* store.subjects({ column, from: budget.window === 'run' ? 0 : span.start, limit: maxSubjects, thread })
      const held = (yield* store.holds({ budgetId: budget.id })).map(row => row.subject)

      return [...new Set([...seen, ...(thread === undefined ? held : [])])]
    })

  const status = (input: { readonly id?: string | undefined; readonly thread?: string | undefined }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const project =
        input.thread === undefined
          ? null
          : Option.getOrNull(Option.map(yield* Effect.option(kernel.invoke(threadsGet, { thread: input.thread })), thread => thread.project))
      const budgets = (yield* active).filter(budget => input.id === undefined || budget.id === input.id)
      const statuses = yield* Effect.forEach(budgets, budget =>
        Effect.gen(function* () {
          if (input.thread !== undefined) {
            if (budget.scope === 'thread' && budget.subject !== undefined && budget.subject !== input.thread) return []
            if (budget.scope === 'project' && (project === null || (budget.subject !== undefined && budget.subject !== project))) return []
          }
          const subjects =
            input.thread !== undefined && budget.scope === 'thread'
              ? [input.thread]
              : input.thread !== undefined && budget.scope === 'project' && project !== null
                ? [project]
                : yield* subjectsOf(budget, input.thread)
          return yield* Effect.forEach(subjects, key => statusOf(budget, key))
        }),
      )

      return statuses.flat().toSorted((left, right) => right.percent - left.percent || left.id.localeCompare(right.id))
    })

  /**
   * Resumes what a budget held: paused runs continue, refused (failed) ones retry. Driven in the background. The
   * definitions are read again first: a limit another process raised (`notre budgets set` beside a server) would otherwise
   * refuse the resumed call against the cached one.
   */
  const resume = (input: {
    readonly budgetId: string
    readonly subject?: string | undefined
    readonly onlyUnder?: Budget
    readonly wait?: boolean | undefined
  }) =>
    Effect.gen(function* () {
      yield* invalidateDefinitions
      const kernel = yield* Kernel
      const now = yield* Clock.currentTimeMillis
      const holds = yield* store.holds({ budgetId: input.budgetId, subject: input.subject })
      const resumed: Array<string> = []
      const released: Array<string> = []
      const failed: Array<{ readonly runId: string; readonly error: string }> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each run is read, then released, once
      for (const { subject, held } of holds) {
        if (input.onlyUnder !== undefined) {
          const { spent } = yield* spentFor(input.onlyUnder, subject)
          if (spent >= input.onlyUnder.limit) continue
        }
        const run = yield* Effect.option(kernel.invoke(runsGet, { runId: held.runId }))
        yield* store.release({ runId: held.runId, budgetId: input.budgetId, at: now })
        const state = Option.match(run, { onNone: () => 'missing', onSome: found => found.state })
        if (state !== 'paused' && state !== 'failed') {
          released.push(held.runId)
          continue
        }
        const restart = state === 'paused' ? kernel.invoke(runsResume, { runId: held.runId }) : kernel.invoke(runsRetry, { runId: held.runId })
        if (input.wait === true) {
          const outcome = yield* Effect.result(restart)
          if (outcome._tag === 'Failure') {
            const error = outcome.failure
            failed.push({ runId: held.runId, error: describeFailure(error) })
            continue
          }
        } else
          yield* Effect.forkIn(
            restart.pipe(Effect.catchCause(cause => Effect.logWarning(`budgets could not resume run ${held.runId}; resume it with runs.resume`, cause))),
            options.scope,
          )
        resumed.push(held.runId)
      }

      return { resumed, released, failed }
    })

  return { entries, invalidateDefinitions, registerRun, rootOf, recordSpend, correctSpend, recordQuota, admit, status, statusOf, subjectsOf, resume, spentFor }
}

const AdmitInput = Schema.Struct({ threadId: Schema.optionalKey(Schema.String) })
const decodeAdmit = Schema.decodeUnknownOption(AdmitInput)
const threadOfAdmit = (input: Schema.Json) => Option.getOrUndefined(Option.flatMap(decodeAdmit(input), value => Option.fromUndefinedOr(value.threadId)))
