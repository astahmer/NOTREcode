import { registerTrackerSources, trackerSources } from '@notrecode/outside-sync/sources'
import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { entries as catalogRows } from './exposures.ts'
import { backlogMentions } from './mentions.ts'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { usageCopyRows, usageCorrectCopies, UsageStoreError } from '@notrecode/runtime-contracts/usage'
import { reviewsAccept, reviewsMode, reviewsOpen, reviewsReject, reviewsRequestChanges } from '@notrecode/reviews/contracts'
import { messagesSend } from '@notrecode/threads/contracts'
import { workspacesIntegrate } from '@notrecode/workspace/contracts'
import { migrate } from '@notrecode/storage'
import { Effect, type Layer, Option, PubSub, Schema, Stream } from 'effect'
import { FetchHttpClient, type HttpClient } from 'effect/http'
import { SqlClient } from 'effect/sql'
import {
  BacklogFailure,
  backlogClaim,
  backlogComment,
  backlogCreate,
  backlogDone,
  backlogGet,
  backlogImport,
  backlogList,
  backlogMove,
  backlogRestore,
  backlogVersion,
  backlogReorder,
  backlogCapture,
  backlogTriage,
  backlogReconcile,
  backlogReady,
  backlogRelease,
  backlogRemove,
  backlogSources,
  backlogSplit,
  backlogStart,
  backlogStartSelection,
  backlogSuggestTitle,
  backlogTitling,
  backlogSync,
  backlogTrackerFetch,
  backlogTrackerPush,
  backlogUpdate,
  backlogWatch,
  operations,
} from './contracts.ts'
import { makeBacklog } from './service.ts'
import { defaultDshBacklogPath, readDshBacklog } from './import-dsh.ts'
import { BacklogSettings, defaultColumns } from './settings.ts'
import { backlogDispatchOrder, executorDispatchContributions } from './executor-dispatch.ts'
import { makeStore, migrations } from './store.ts'
import { titleContributions } from './titles.ts'
import { importTracker } from './tracker-import.ts'
import { backlogWorkSource } from './work-source.ts'
import { makeGithubTracker } from './github-tracker.ts'
import { makeLinearTracker, type ResolveSecret } from './linear-tracker.ts'
import {
  addCommand,
  addMessageMenuItem,
  backlogItemRowKind,
  backlogMentionSource,
  backlogPaletteScope,
  boardLauncher,
  boardPanel,
  boardWalkthrough,
  composeCommand,
  readyPanel,
  threadItemChip,
} from './ui-metadata.ts'

export interface BacklogPluginOptions extends BacklogSettings {
  /** Resolves `secret:ALIAS` tracker tokens; the runtime passes its Secrets service. */
  readonly resolveSecret?: ResolveSecret
  /** HTTP for API trackers (Linear). Default: the platform `fetch`. */
  readonly http?: Layer.Layer<HttpClient.HttpClient>
}

const exposures = exposeTools({
  name: 'backlog',
  entries: [
    ...[
      backlogList,
      backlogGet,
      backlogReady,
      backlogSplit,
      backlogCreate,
      backlogUpdate,
      backlogMove,
      backlogReorder,
      backlogCapture,
      backlogTriage,
      backlogComment,
      backlogClaim,
      backlogRelease,
      backlogStart,
      backlogStartSelection,
      backlogSync,
      backlogSources,
    ].map(operation => ({ _tag: 'Tool' as const, operation: operation.id })),
    // `backlog.reconcile` printed its whole report as JSON, so `notre backlog reconcile` answered a first-time user with
    // `{"runs":[],"expired":[],"sources":[]}` and no next step (dogfood B29, golden rule 11). One line per thing it
    // settled: an attempt that needs a person, a claim it released, a tracker it synced.
    {
      _tag: 'Tool' as const,
      operation: backlogReconcile.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'runs', lines: ['b:{id}\tneeds a person: {reason}'], empty: 'no attempt is waiting for a person.' },
          { when: '{expired|count|unless:0}', lines: ['released {expired|count} expired claim(s): {expired|join}'] },
          {
            each: 'sources',
            lines: ['{source}\timported {imported|count} · updated {updated|count} · pushed {pushed|count} · flagged {flagged|count}[[ · error: {error}]]'],
            empty: 'no tracker configured; add one under plugins.builtin.backlog.config.sources.',
          },
          '`notre backlog` shows the board; `notre backlog get <id>` opens one item.',
        ],
      },
    },
    { _tag: 'Tool' as const, operation: backlogRemove.id, destructive: true },
    {
      _tag: 'Tool' as const,
      operation: backlogRestore.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          '{applied|map:true=restored · }b:{item.id}\t{field}: {from|default:nothing} → {to|default:nothing}[[ · {pushes}]]',
          '`notre backlog get <id>` lists every earlier version of it.',
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: backlogVersion.id,
      render: {
        _tag: 'Text' as const,
        lines: ['{field}: {before|default:nothing} → {after|default:nothing}'],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: backlogImport.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          '[[{dryRun|map:true=dry run · }}]]imported {imported} item(s) from {source}, {skipped} already there ({offered} offered)',
          { each: 'items', lines: ['  {ref}\t{state}\t{item|default:-}'] },
          { when: '{missing|count}', lines: ['missing: {missing|join}'] },
          '{path}',
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: backlogDispatchOrder.id,
      render: {
        _tag: 'Text' as const,
        lines: ['{lane} {orderKey|default:-}: {state} ({starts} start(s))', 'reason: {reason|default:none}'],
      },
    },
    {
      _tag: 'Internal' as const,
      operation: backlogSuggestTitle.id,
      reason: "a model spend the capture observer or the item page's Generate title starts when the owner configured title routes, never an agent tool",
    },
    {
      _tag: 'Internal' as const,
      operation: backlogTitling.id,
      reason: "the item page's Generate title asks it to show the action disabled until title routes are configured",
    },
    {
      _tag: 'Internal' as const,
      operation: backlogDone.id,
      reason:
        "The done rule's attributed branch: a plugin that verified the work moves the item for the person accountable for it (task-collab); an agent never calls it directly.",
    },
  ],
})

const textOf = (parts: ReadonlyArray<{ readonly _tag: string }>) =>
  parts.flatMap(part => (part._tag === 'Text' && 'text' in part && typeof part.text === 'string' ? [part.text] : [])).join('\n')

/** The operations this plugin provides: the board and item seams plus the reviewed-order dispatch. */
export const backlogOperations = [...operations, backlogDispatchOrder, trackerSources] as const

/**
 * The backlog: items on a configurable board, claims so two agents never take the same item, item → thread + workspace
 * + agent run → review → done, `b:<id>` references, receipts, and two-way tracker sync (GitHub via `gh`, Linear).
 * Setup needs the `SqlClient` the entry point provides; the reviews, threads and runs seams are optional.
 */
export const backlogPlugin = (options: BacklogPluginOptions = {}) =>
  definePlugin({
    id: 'backlog',
    version: '0.1.0',
    operations: backlogOperations,
    setup: Effect.gen(function* () {
      const { resolveSecret, http, ...rest } = options
      const settings = yield* Schema.decodeUnknownEffect(BacklogSettings)(rest)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'backlog', migrations })
      const backlog = yield* makeBacklog({ store: makeStore(sql), settings })
      const github = yield* makeGithubTracker
      const linear = yield* makeLinearTracker({ resolveSecret }).pipe(Effect.provide(http ?? FetchHttpClient.layer))

      const sync = (only: string | undefined) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const sources = (yield* kernel.invoke(trackerSources, {})).filter(row => row.backlog).map(row => row.source)
          const chosen = sources.filter(source => only === undefined || source.id === only)
          if (only !== undefined && chosen.length === 0)
            return yield* new BacklogFailure({
              message: `no tracker source "${only}"`,
              hint: `configure it under plugins.builtin.backlog.config.sources, or use one of: ${sources.map(source => source.id).join(', ') || 'none'}`,
            })
          return yield* Effect.forEach(chosen, source => importTracker(backlog, source))
        })

      const reconcile = (withSources: boolean) =>
        Effect.gen(function* () {
          const local = yield* backlog.reconcileRuns
          const synced = withSources ? yield* sync(undefined) : []

          return { runs: local.runs, expired: local.expired, sources: synced }
        }).pipe(Effect.withSpan('backlog reconcile'))

      if (settings.pollMinutes !== undefined) {
        // Through the kernel, as an automation: guards, budgets and observers see the scheduled reconcile like any call.
        const handle = yield* KernelHandle
        const poll = Effect.flatMap(handle.ready, kernel =>
          kernel
            .invoke(backlogReconcile, {})
            .pipe(withInvocation({ participant: { id: 'automation:backlog-poll', kind: 'automation' }, scope: {}, correlationId: 'backlog-poll' })),
        )
        yield* Effect.forkScoped(
          poll.pipe(
            Effect.catchCause(cause => Effect.logWarning('backlog: a scheduled reconcile failed; the next one retries', { cause: String(cause) })),
            repeatWhileCurrent(handle, `${settings.pollMinutes} minutes`),
          ),
        )
      }

      // Each configured lane with a timer invokes the dispatch through the kernel, as an automation: guards, observers
      // and the journal see the tick like any call, and no process polls on the side.
      for (const lane of settings.dispatch ?? []) {
        if (lane.tickMinutes === undefined) continue
        const handle = yield* KernelHandle
        const tick = Effect.flatMap(handle.ready, kernel =>
          kernel.invoke(backlogDispatchOrder, { lane: lane.lane }).pipe(
            withInvocation({
              participant: { id: `automation:backlog-dispatch:${lane.lane}`, kind: 'automation' },
              scope: {},
              correlationId: `backlog-dispatch-${lane.lane}`,
            }),
          ),
        )
        yield* Effect.forkScoped(
          tick.pipe(
            Effect.catchCause(cause => Effect.logWarning(`backlog: the ${lane.lane} dispatch tick failed; the next one retries`, { cause: String(cause) })),
            repeatWhileCurrent(handle, `${lane.tickMinutes} minutes`),
          ),
        )
      }

      const logged = (what: string) =>
        Effect.catchCause((cause: unknown) => Effect.logWarning(`backlog: ${what}; the observed operation is unaffected`, { cause: String(cause) }))

      // A landing change says a thread's queue moved: which entry it was is the queue's own history to answer, not the
      // event's, so only the thread is read here.
      const WatchedLanding = Schema.Struct({ thread: Schema.String })
      const decodeWatchedLanding = Schema.decodeUnknownOption(WatchedLanding)
      const watchHandle = yield* KernelHandle
      const watchLandings = Effect.flatMap(watchHandle.ready, kernel =>
        Effect.gen(function* () {
          if (Option.isNone(yield* Effect.option(kernel.operation('integrations.watch')))) return
          yield* kernel.streamEncoded('integrations.watch', {}).pipe(
            Stream.runForEach(element =>
              Effect.gen(function* () {
                const watched = Option.getOrUndefined(decodeWatchedLanding(element))
                if (watched === undefined) return
                // The settle reads the queue through the kernel, and this fiber is the plugin's own, so hand it the one it watches.
                yield* backlog.settleLanding(watched.thread).pipe(Effect.provideService(Kernel, kernel), logged('a landing change did not update its item'))
              }),
            ),
            Effect.catchCause(cause => Effect.logWarning('backlog: the landing watch stopped', { cause: String(cause) })),
          )
        }),
      )
      yield* Effect.forkScoped(watchLandings)

      // `@backlog:<id>` in a person's message: the item reaches the thread's turns (`mentions.ts`).
      const mentions = yield* backlogMentions(id => backlog.get(id))

      const reviewDecided = (review: typeof reviewsReject.output.Type, decision: 'accepted' | 'changes-requested' | 'rejected') =>
        backlog
          .onReviewDecided({
            threadId: review.threadId,
            runId: review.runId,
            reviewId: review.id,
            decision,
            note: review.note,
            integration: review.integration,
          })
          .pipe(logged('a review decision did not move its item'))

      return [
        // The harness catalog's rows moved here (composition wave 6c): `defaults: true` keeps `mcp.defaultExposures: false` dropping them.
        whenLoaded(exposeTools({ name: 'backlog-catalog', defaults: true, entries: catalogRows })),
        DecisionCallers.declare({
          plugin: 'backlog',
          callers: [
            {
              id: 'readiness',
              operation: 'backlog.start',
              question: 'Is this backlog item specified enough to start?',
              setting: 'backlog.readinessAdvice',
              active: settings.readinessAdvice === 'decide',
            },
          ],
        }),
        ...mentions,
        ...backlogWorkSource.map(whenLoaded),
        ...titleContributions(settings.titleRoutes ?? []),
        contribute(backlogList).impl({ name: 'sqlite', strength: 'default', run: backlog.list }),
        contribute(backlogGet).impl({ name: 'sqlite', strength: 'default', run: input => backlog.get(input.id) }),
        contribute(backlogReady).impl({ name: 'sqlite', strength: 'default', run: backlog.ready }),
        contribute(backlogSplit).impl({ name: 'sqlite', strength: 'default', run: backlog.split }),
        contribute(backlogCreate).impl({ name: 'sqlite', strength: 'default', run: backlog.create }),
        contribute(backlogImport).impl({
          name: 'dsh',
          run: Effect.fn('backlog import')(function* (input) {
            const path = input.path ?? (yield* defaultDshBacklogPath)
            const read = yield* readDshBacklog({ path, ids: input.ids })
            const dryRun = input.dryRun === true
            const stored = yield* backlog.importBatch({ source: input.source, records: read.records, dryRun })
            yield* Effect.annotateCurrentSpan({ 'backlog.imported': stored.imported, 'backlog.source': input.source })

            return {
              source: input.source,
              path,
              dryRun,
              offered: read.records.length,
              imported: stored.imported,
              skipped: stored.skipped,
              missing: read.missing,
              items: stored.items,
            }
          }),
        }),
        contribute(backlogUpdate).impl({ name: 'sqlite', strength: 'default', run: backlog.update }),
        contribute(backlogRestore).impl({ name: 'sqlite', strength: 'default', run: backlog.restore }),
        contribute(backlogVersion).impl({ name: 'sqlite', strength: 'default', run: backlog.version }),
        contribute(backlogMove).impl({ name: 'sqlite', strength: 'default', run: backlog.moveTo }),
        contribute(backlogReorder).impl({ name: 'sqlite', strength: 'default', run: backlog.reorder }),
        contribute(backlogCapture).impl({ name: 'sqlite', strength: 'default', run: backlog.capture }),
        contribute(backlogTriage).impl({ name: 'default', strength: 'default', run: backlog.triage }),
        contribute(backlogDone).impl({ name: 'sqlite', strength: 'default', run: backlog.doneOnBehalf }),
        contribute(backlogComment).impl({ name: 'sqlite', strength: 'default', run: backlog.comment }),
        contribute(backlogRemove).impl({ name: 'sqlite', strength: 'default', run: backlog.remove }),
        contribute(backlogClaim).impl({ name: 'sqlite', strength: 'default', run: backlog.claim }),
        contribute(backlogRelease).impl({ name: 'sqlite', strength: 'default', run: backlog.release }),
        contribute(backlogStart).impl({ name: 'default', strength: 'default', run: backlog.start }),
        contribute(backlogStartSelection).impl({ name: 'default', strength: 'default', run: backlog.startSelection }),
        contribute(backlogReconcile).impl({ name: 'default', strength: 'default', run: input => reconcile(input.sources !== false) }),
        contribute(backlogSync).impl({ name: 'default', strength: 'default', run: input => sync(input.source) }),
        contribute(trackerSources).impl({ name: 'empty-board', strength: 'normal', run: () => Effect.succeed([]) }),
        registerTrackerSources('configured', 'backlog', settings.sources ?? []),
        contribute(backlogSources).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const sources = yield* kernel.invoke(trackerSources, {})
              const state = yield* backlog.store.sourceState()

              return sources.map(({ source }) => ({
                source,
                lastSync: state.get(source.id)?.last_sync ?? null,
                lastError: state.get(source.id)?.last_error ?? null,
              }))
            }),
        }),
        contribute(backlogWatch).impl({
          name: 'pubsub',
          strength: 'default',
          run: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                const subscription = yield* PubSub.subscribe(backlog.changes)

                return Stream.concat(Stream.succeed({ _tag: 'Subscribed' as const }), Stream.fromSubscription(subscription))
              }),
            ),
        }),
        contribute(backlogTrackerFetch).impl({ name: 'github', match: { keys: ['github'] }, run: input => github.fetch(input.source) }),
        contribute(backlogTrackerPush).impl({ name: 'github', match: { keys: ['github'] }, run: input => github.push(input.source, input.key, input.change) }),
        contribute(backlogTrackerFetch).impl({ name: 'linear', match: { keys: ['linear'] }, run: input => linear.fetch(input.source) }),
        contribute(backlogTrackerPush).impl({ name: 'linear', match: { keys: ['linear'] }, run: input => linear.push(input.source, input.key, input.change) }),
        // Dogfooding F9: `review accept --integrate` moved `main` to an attempt with `(no description set)`.
        whenLoaded(
          contribute(workspacesIntegrate).prepare({
            name: 'item-description',
            map: input =>
              input.description !== undefined
                ? Effect.succeed(input)
                : backlog.store.byLink('thread', input.thread).pipe(
                    Effect.map(items => {
                      const item = items.find(each =>
                        each.links.some(link => link.type === 'thread' && link.target === input.thread && link.relation === 'attempt'),
                      )
                      return item === undefined ? input : { ...input, description: `b:${item.id} ${item.title}` }
                    }),
                    Effect.orElseSucceed(() => input),
                  ),
          }),
        ),
        whenLoaded(
          contribute(usageCopyRows).finalize({
            name: 'receipts',
            map: ({ rows }) =>
              backlog.receiptCount.pipe(
                Effect.mapError(({ message, hint }) => new UsageStoreError({ reason: message, hint })),
                Effect.map(receipts => ({ rows: rows + receipts })),
              ),
          }),
        ),
        whenLoaded(
          contribute(usageCorrectCopies).finalize({
            name: 'receipts',
            // A failure is the caller's: it leaves the call uncorrected too.
            map: call =>
              backlog.correctReceipts(call).pipe(
                Effect.mapError(({ message, hint }) => new UsageStoreError({ reason: message, hint })),
                Effect.as(call),
              ),
          }),
        ),
        // Item runs always end in a review unless config says `reviewMode: off`: the review is raised for their threads only.
        whenLoaded(
          contribute(reviewsMode).finalize({
            name: 'item-runs',
            map: (output, input) =>
              output.mode !== 'off' || (settings.reviewMode ?? 'human') === 'off'
                ? Effect.succeed(output)
                : backlog.store.byLink('thread', input.threadId).pipe(
                    Effect.map(items =>
                      items.some(item => item.links.some(link => link.type === 'thread' && link.target === input.threadId && link.relation === 'attempt'))
                        ? { mode: settings.reviewMode ?? 'human' }
                        : output,
                    ),
                    Effect.orElseSucceed(() => output),
                  ),
          }),
        ),
        whenLoaded(
          contribute(reviewsOpen).observe({
            name: 'item-review',
            tap: event =>
              event._tag !== 'Succeeded'
                ? Effect.void
                : event.output._tag === 'Gated'
                  ? backlog
                      .onReviewOpened({ threadId: event.input.threadId, runId: event.input.runId, reviewId: event.output.reviewId })
                      .pipe(logged('a review did not move its item'))
                  : backlog
                      .onReviewSkipped({ threadId: event.input.threadId, runId: event.input.runId })
                      .pipe(logged('a skipped review did not settle its item')),
          }),
        ),
        whenLoaded(
          contribute(reviewsAccept).observe({
            name: 'item-decision',
            tap: event =>
              event._tag === 'Succeeded'
                ? Effect.forEach(event.output.outcomes, outcome => (outcome._tag === 'Accepted' ? reviewDecided(outcome.review, 'accepted') : Effect.void), {
                    discard: true,
                  })
                : Effect.void,
          }),
        ),
        ...(
          [
            [reviewsRequestChanges, 'changes-requested'],
            [reviewsReject, 'rejected'],
          ] as const
        ).map(([operation, decision]) =>
          whenLoaded(
            contribute(operation).observe({
              name: 'item-decision',
              tap: event => (event._tag === 'Succeeded' ? reviewDecided(event.output, decision) : Effect.void),
            }),
          ),
        ),
        whenLoaded(
          contribute(messagesSend).observe({
            name: 'item-refs',
            tap: event =>
              event._tag === 'Succeeded'
                ? backlog.onMessage({ thread: event.output.thread, text: textOf(event.output.parts) }).pipe(logged('b: references were not linked'))
                : Effect.void,
          }),
        ),
        whenLoaded(exposures),
        // One reviewed packet per configured lane: the operation and the durable run its intents are journaled as.
        ...executorDispatchContributions({ lanes: settings.dispatch ?? [] }),
        // A dockable panel (an Effect UI island from `./ui-metadata.ts`): it reads readiness through the same operation,
        // nothing else. And the rail foot's Board, a command item the page draws.
        contributeUi({
          plugin: 'backlog',
          entries: [
            readyPanel,
            boardPanel,
            boardWalkthrough,
            boardLauncher,
            backlogMentionSource,
            backlogPaletteScope(settings.columns ?? defaultColumns),
            backlogItemRowKind,
            addCommand,
            composeCommand(settings.columns ?? defaultColumns),
            addMessageMenuItem,
            threadItemChip,
          ],
        }),
      ]
    }),
  })
