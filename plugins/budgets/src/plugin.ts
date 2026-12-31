import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { ApprovedChanges } from '@notrecode/runtime-contracts/approved-changes'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { usageCorrectCopies, usageRecord, UsageStoreError } from '@notrecode/runtime-contracts/usage'
import { runsStart } from '@notrecode/runs/contracts'
import { Clock, Effect, Option, PubSub, Ref, type Schema, Stream } from 'effect'
import {
  type AlertRecipients,
  type Budget,
  BudgetNotFound,
  BudgetsRefused,
  budgetsGet,
  budgetsList,
  budgetsOverride,
  budgetsRemove,
  budgetsResume,
  budgetsSet,
  budgetsStatus,
  budgetsThreadOf,
  budgetsWatch,
  operations,
} from './contracts.ts'
import { decodeAccountViews, decodeQuota, makeEngine } from './engine.ts'
import { PaidCredit } from './paid-credit.ts'
import { BudgetRaise } from './raise.ts'
import { makeStore } from './store.ts'
import { budgetChipItem, budgetPageCommands, budgetStatusItem, budgetsPanel } from './ui-metadata.ts'

export interface BudgetsOptions {
  /** Budgets as config; `budgets.set` stores more (a stored budget shadows a config one with the same id). */
  readonly budgets?: ReadonlyArray<Budget>
  /** Operations the admit guard checks. Default: model calls, agent turns (native and external), code-mode programs and trigger fires. */
  readonly operations?: ReadonlyArray<string>
  /** Output ceiling of a model call whose request sets no `maxOutputTokens`: what its first call to a model is reserved at; later calls reserve the largest output seen. Default 4096. */
  readonly maxOutputTokens?: number
  /** How long cached totals, definitions and prices are trusted before they are read again. Default 5000 ms. */
  readonly cacheMillis?: number
  /**
   * The installation's owner: the runtime's configured participant (`participant` in config.json), where alerts for an
   * installation- or project-scoped budget also go. Default `local`.
   */
  readonly owner?: string
  /** Who gets an alert for an installation- or project-scoped budget: `caller`, `owner` or `both`. Default `both`. */
  readonly alertRecipients?: AlertRecipients
  /** Per budget id, the highest limit an agent may ask a person for. A budget not named here: agents cannot ask. */
  readonly askUpTo?: Readonly<Record<string, number>>
}

const defaultGuardedOperations = ['models.invoke', 'agent.run', 'codemode.run', 'triggers.admit'] as const

/** The operations whose results carry an ai-accounts quota reading: observed, never called for it. */
const quotaReadings = new Set(['accounts.quota', 'accounts.observeRateLimits'])
const quotaLists = new Set(['accounts.list', 'accounts.refresh'])

const humansOnly = Effect.fn('humans only')(function* (what: string) {
  const invocation = yield* CurrentInvocation
  if (Participants.actsAsPerson(invocation.participant)) return
  return yield* new BudgetsRefused({
    message: `only a person can ${what}; ${invocation.participant.id} is a ${invocation.participant.kind}`,
    hint: 'Ask the person to run `notre budgets …` or change it in the Budgets panel.',
  })
})

const notFound = (id: string) => new BudgetNotFound({ id, hint: 'List budgets with `notre budgets list` (budgets.list), or create it with budgets.set.' })

/**
 * Budgets: definitions as config and data, a projection of `usage.record` facts with run-tree and trigger attribution,
 * cached running totals, an admit guard that refuses before spending, one alert per window, and a pause of the runs in
 * scope once a budget is spent. Thresholds and actions are fields of each budget; the policy is replaceable as a plugin.
 */
export const budgetsPlugin = (options: BudgetsOptions = {}) =>
  definePlugin({
    id: 'budgets',
    version: '1.0.0',
    operations,
    setup: Effect.gen(function* () {
      const store = yield* makeStore
      /** Where a raise an agent asks for is kept; absent on a bare kernel, where a yes covers the call itself. */
      const kept = Option.getOrUndefined(yield* Effect.serviceOption(ApprovedChanges))
      const engine = makeEngine({
        store,
        configured: options.budgets ?? [],
        maxOutputTokens: options.maxOutputTokens ?? 4_096,
        cacheMillis: options.cacheMillis ?? 5_000,
        owner: options.owner ?? 'local',
        alertRecipients: options.alertRecipients ?? 'both',
        scope: yield* Effect.scope,
      })
      const guarded = new Set(options.operations ?? defaultGuardedOperations)
      const changes = yield* PubSub.unbounded<{ readonly at: number }>()
      const now = Effect.map(Clock.currentTimeMillis, at => ({ at }))
      const changed = Effect.flatMap(now, change => PubSub.publish(changes, change))
      // A counted call or a quota reading announces only what a status view draws moving (a percent, a state, a held run):
      // live with no budget, every call and every accounts.list re-read the same empty budgets.status (29 in 5 min).
      const drawn = yield* Ref.make<string | null>(null)
      const fingerprint = Effect.map(engine.status({}), statuses =>
        JSON.stringify(statuses.map(status => [status.id, status.subject, status.percent, status.state, status.overrides, status.held.length])),
      )
      const drawnChanged = Effect.gen(function* () {
        const next = yield* fingerprint
        if ((yield* Ref.getAndSet(drawn, next)) !== next) yield* changed
      }).pipe(Effect.catchCause(() => changed))
      // A window rolls over with no call to announce it: a tick every 5 min lets a live view see the new window.
      const rollover = Stream.tick('5 minutes').pipe(
        Stream.drop(1),
        Stream.mapEffect(() => now),
      )
      // The first event answers the subscription itself, so a change between a view's first read and its subscribing is not lost.
      const watch = Stream.unwrap(
        Effect.map(
          Effect.tap(PubSub.subscribe(changes), () => Effect.ignore(Effect.flatMap(fingerprint, next => Ref.set(drawn, next)))),
          subscription => Stream.merge(Stream.concat(Stream.fromEffect(now), Stream.fromSubscription(subscription)), rollover),
        ),
      )

      const entryOf = (id: string) =>
        Effect.flatMap(engine.entries, all =>
          Option.match(Option.fromUndefinedOr(all.find(entry => entry.budget.id === id)), { onNone: () => Effect.fail(notFound(id)), onSome: Effect.succeed }),
        )

      /**
       * Who may set a budget: a person anything, an agent only a higher limit within the owner's ceiling, and that only
       * once a person said yes to this exact raise. The definitions are read afresh, so an older limit is never shown.
       */
      const setBudget = (input: typeof budgetsSet.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          if (Participants.actsAsPerson(invocation.participant)) return Verdict.allow
          const who = `${invocation.participant.kind} ${invocation.participant.id}`
          if (!BudgetRaise.byProgram(invocation)) return Verdict.deny(`only a person can change a budget; ${who} is not one`)
          yield* engine.invalidateDefinitions
          // Read as the caller: a budget it does not see is answered like one that is not there.
          const kernel = yield* Kernel
          const entry = (yield* kernel.invoke(budgetsList, {})).find(({ budget }) => budget.id === input.budget.id)
          const refused = BudgetRaise.refusal({ entry, next: input.budget, resume: input.resume, ceilings: options.askUpTo ?? {} })
          if (entry === undefined || refused !== undefined) return Verdict.deny(refused ?? 'only a person can create a budget')
          // Read again when a yes is used, so an account that got spend credit meanwhile stops the raise.
          const paid = yield* PaidCredit.reached(entry.budget)
          if (paid !== undefined)
            return Verdict.deny(
              `an agent cannot ask to raise budget ${entry.budget.id}: ${paid}, and only a person decides about money beyond a subscription. Ask the person to change it in the Budgets panel.`,
            )
          const subjects = yield* engine.subjectsOf(entry.budget, undefined)
          const statuses = yield* Effect.forEach(subjects, key => engine.statusOf(entry.budget, key))

          const change = BudgetRaise.change({ entry, next: input.budget, statuses })
          const asked = kept === undefined ? change : yield* kept.open({ operationId: budgetsSet.id, input, change, undo: BudgetRaise.undo(entry) })

          return Verdict.ask(`${who} wants a higher limit for budget ${entry.budget.id}; a person must approve`, asked)
        }).pipe(Effect.catchCause(() => Effect.succeed(Verdict.deny('the budget could not be read, so nothing was changed. Try again.'))))

      const grantCalls = (input: { readonly id: string; readonly subject?: string; readonly calls?: number }) =>
        Effect.gen(function* () {
          const calls = input.calls ?? 1
          yield* store.grant({ budgetId: input.id, subject: input.subject ?? '*', calls })

          return { count: calls, runs: [] }
        })

      /** One allowance per run tree: the given run's, or each run the budget holds (for `subject`, when given). */
      const grantRuns = (input: { readonly id: string; readonly subject?: string; readonly runId?: string }) =>
        Effect.gen(function* () {
          const targets =
            input.runId === undefined ? (yield* store.holds({ budgetId: input.id, subject: input.subject })).map(hold => hold.held.runId) : [input.runId]
          if (targets.length === 0)
            return yield* new BudgetsRefused({
              message: `budget ${input.id} holds no run, so there is no run to let through`,
              hint: `Pass the run with \`notre budgets override ${input.id} --scope run --run <runId>\` (runs.list), or use --scope call.`,
            })
          const roots = [...new Set(yield* Effect.forEach(targets, engine.rootOf))]
          const at = yield* Clock.currentTimeMillis
          yield* Effect.forEach(roots, rootRun => store.grantRun({ budgetId: input.id, rootRun, at }), { discard: true })

          return { count: roots.length, runs: roots }
        })

      return [
        contributeEach({
          select: operation => guarded.has(operation.id),
          build: operation => ({ phase: 'admit', name: 'spend', guard: (input: Schema.Json) => engine.admit(operation.id, input) }),
        }),
        // Contributions to other plugins' operations apply only while those plugins are loaded (contributeEach), so
        // budgets without runs or usage still boot. The run link lands before a run is driven, so its first call counts.
        ...[
          contribute(runsStart).prepare({
            name: 'link-run',
            map: input => Effect.as(input.runId === undefined ? Effect.void : engine.registerRun(input.runId), input),
          }),
          contribute(usageRecord).finalize({
            name: 'spend',
            map: entry =>
              entry.repeated === true
                ? Effect.succeed(entry)
                : Effect.as(
                    engine.recordSpend(entry).pipe(
                      Effect.andThen(drawnChanged),
                      Effect.catchCause(cause => Effect.logWarning('budgets did not count a usage entry', cause)),
                    ),
                    entry,
                  ),
          }),
          contribute(usageCorrectCopies).finalize({
            name: 'spend',
            // A failure is the caller's: it leaves the call uncorrected too.
            map: call =>
              engine.correctSpend(call).pipe(
                Effect.mapError(({ message, hint }) => new UsageStoreError({ reason: message, hint })),
                Effect.tap(changed => (changed ? drawnChanged : Effect.void)),
                Effect.as(call),
              ),
          }),
        ].map(whenLoaded),
        contributeEach({
          select: operation => quotaReadings.has(operation.id) || quotaLists.has(operation.id),
          build: operation => ({
            phase: 'finalize',
            name: 'quota',
            map: (output: Schema.Json) => {
              const readings = quotaReadings.has(operation.id)
                ? Option.toArray(decodeQuota(output))
                : Option.getOrElse(decodeAccountViews(output), () => []).flatMap(view => (view.quota === null ? [] : [view.quota]))
              return Effect.as(
                Effect.forEach(readings, engine.recordQuota, { discard: true }).pipe(
                  Effect.andThen(readings.length === 0 ? Effect.void : drawnChanged),
                  Effect.catchCause(cause => Effect.logWarning('budgets did not read a quota', cause)),
                ),
                output,
              )
            },
          }),
        }),
        contribute(budgetsList).impl({ name: 'store', run: () => engine.entries }),
        contribute(budgetsGet).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const entry = yield* entryOf(input.id)
              const subjects = yield* engine.subjectsOf(entry.budget, undefined)

              return { entry, statuses: yield* Effect.forEach(subjects, key => engine.statusOf(entry.budget, key)) }
            }),
        }),
        contribute(budgetsStatus).impl({ name: 'store', run: input => engine.status(input) }),
        contribute(budgetsWatch).impl({ name: 'store', run: () => watch }),
        contribute(budgetsThreadOf).impl({ name: 'nobody', run: () => Effect.succeed({ threadId: null }) }),
        contribute(budgetsSet).admit({ name: 'agents-ask-for-a-raise', guard: setBudget }),
        contribute(budgetsSet).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const asked = BudgetRaise.byProgram(yield* CurrentInvocation)
              const previous = Option.getOrNull(Option.fromUndefinedOr((yield* engine.entries).find(entry => entry.budget.id === input.budget.id)))
              const put = Effect.gen(function* () {
                yield* store.putDefinition(input.budget, yield* Clock.currentTimeMillis)
                yield* engine.invalidateDefinitions
              })
              const request = yield* kept?.covered ?? Effect.succeed(undefined)
              yield* kept === undefined || request === undefined
                ? put
                : Effect.mapError(kept.once(request, put), error => new BudgetsRefused({ message: error.message, hint: error.hint }))
              const outcome =
                asked || input.resume === false || input.budget.enabled === false
                  ? { resumed: [], failed: [] }
                  : yield* engine.resume({ budgetId: input.budget.id, onlyUnder: input.budget, wait: input.wait })

              return { entry: { budget: input.budget, source: 'stored' as const }, previous, resumed: outcome.resumed, failed: outcome.failed }
            }).pipe(Effect.tap(changed)),
        }),
        contribute(budgetsRemove).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              yield* humansOnly('remove a budget')
              const entry = yield* entryOf(input.id)
              if (entry.source === 'config')
                return yield* new BudgetsRefused({
                  message: `budget ${input.id} comes from config`,
                  hint: 'Remove it from plugins.builtin.budgets.config.budgets (notre config edit), or disable it with budgets.set { enabled: false }.',
                })
              yield* store.removeDefinition(input.id)
              yield* engine.invalidateDefinitions
              // Dogfooding F11: the runs it held stayed paused, and `budgets.resume` then failed BudgetNotFound.
              const outcome = input.resume === false ? { resumed: [], failed: [] } : yield* engine.resume({ budgetId: input.id, wait: input.wait })

              return { removed: entry, resumed: outcome.resumed, failed: outcome.failed }
            }).pipe(Effect.tap(changed)),
        }),
        contribute(budgetsOverride).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              yield* humansOnly('override a budget')
              yield* entryOf(input.id)
              const scope = input.scope ?? 'call'
              const granted = scope === 'call' ? yield* grantCalls(input) : yield* grantRuns(input)
              const outcome =
                input.resume === false ? { resumed: [], failed: [] } : yield* engine.resume({ budgetId: input.id, subject: input.subject, wait: input.wait })

              return { scope, granted: granted.count, runs: granted.runs, resumed: outcome.resumed, failed: outcome.failed }
            }).pipe(Effect.tap(changed)),
        }),
        contribute(budgetsResume).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              yield* humansOnly('resume held runs')
              // A removed budget (`budgets.remove --resume false`) still releases what it held.
              const holds = yield* store.holds({ budgetId: input.id, subject: input.subject })
              if (holds.length === 0) yield* entryOf(input.id)
              return yield* engine.resume({ budgetId: input.id, subject: input.subject, wait: input.wait })
            }).pipe(Effect.tap(changed)),
        }),
        ...[
          exposeTools({
            name: 'budgets',
            entries: [
              { _tag: 'Tool', operation: budgetsList.id },
              { _tag: 'Tool', operation: budgetsGet.id },
              { _tag: 'Tool', operation: budgetsStatus.id },
              { _tag: 'Tool', operation: budgetsSet.id },
              { _tag: 'Tool', operation: budgetsRemove.id, destructive: true },
              { _tag: 'Tool', operation: budgetsOverride.id },
              { _tag: 'Tool', operation: budgetsResume.id },
              {
                _tag: 'Internal',
                operation: budgetsWatch.id,
                reason: 'subscription: an open panel follows it to read budgets.status again; budgets.status is the exposed read',
              },
              {
                _tag: 'Internal',
                operation: budgetsThreadOf.id,
                reason: 'a seam: goals and plans say which thread their budget belongs to; budgets.get is the exposed read',
              },
            ],
          }),
        ].map(whenLoaded),
        contributeUi({ plugin: 'budgets', entries: [budgetsPanel, budgetChipItem, budgetStatusItem, ...budgetPageCommands] }),
      ]
    }),
  })
