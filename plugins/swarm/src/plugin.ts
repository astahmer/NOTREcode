import { agentContext } from '@notrecode/agent-loop/context'
import { backlogGet } from '@notrecode/backlog/contracts'
import { firstModelResponse, makeStagger, startChildren } from '@notrecode/fanout'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { usageRequests } from '@notrecode/usage/contracts'
import { reviewsMode } from '@notrecode/reviews/contracts'
import { runKind } from '@notrecode/runs/authoring'
import { RunStates, runsGet, runsStart, runsWatch } from '@notrecode/runs/contracts'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { migrate } from '@notrecode/storage'
import { threadsCreate } from '@notrecode/threads/contracts'
import {
  vcsLog,
  workspacesCreate,
  workspacesGet,
  workspacesPaths,
  workspacesRevision,
  workspacesStack,
  workspacesStackDrop,
  workspacesStackLand,
} from '@notrecode/workspace/contracts'
import { workstreamBoard } from '@notrecode/workstream/contracts'
import { Clock, Context, Effect, Layer, Option, Schema, Stream } from 'effect'
import { Digest } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import {
  defaultSwarmAgents,
  operations,
  prefixShareThreshold,
  SwarmClaimEscaped,
  SwarmLand,
  type SwarmLayer,
  type SwarmLanding,
  SwarmOptions,
  swarmPlan,
  SwarmRefused,
  SwarmStart,
  type SwarmPacket,
  SwarmPacketRecord,
  SwarmStatusQuery,
  type SwarmTaskState,
} from './contracts.ts'
import { exposures } from './exposures.ts'
import { SwarmPlan } from './plan.ts'
import { joinRunIdOf, SwarmRun } from './run-kind.ts'
import { makeStore, migrations, type AcceptanceRecord, type LandingRecord } from './store.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** The bytes a digest hashes: UTF-8 text, so the encoding is the same on every runtime. */
const encoder = new TextEncoder()

/** The canonical JSON of the packet the digest covers: field order fixed by the Schema, equal data is equal bytes. */
const encodeCanonical = Schema.encodeSync(Schema.toCodecJson(SwarmPacketRecord))

/** A failure another plugin answered, read for the one line a refusal can show without its whole cause. */
const FailureShape = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
const decodeFailure = Schema.decodeUnknownOption(FailureShape)

const describeFailure = (error: unknown): string => {
  const named = Option.getOrUndefined(decodeFailure(error))
  if (named === undefined) return 'the read failed'
  return named.message ?? named._tag ?? 'the read failed'
}

const hintOf = (error: unknown): string | undefined => Option.map(decodeFailure(error), named => named.hint).pipe(Option.getOrUndefined)

/** `reviews.open`'s answer: a gate that waits for a decision, or `Off` when the reviews plugin's mode is off. */
const GateOutcome = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal('Off') }),
  Schema.Struct({ _tag: Schema.Literal('Gated'), reviewId: Schema.String, event: Schema.String }),
])
const decodeGate = Schema.decodeUnknownOption(GateOutcome)

/** One review as `reviews.list` summarises it: enough to know the one gate exists and how many files it covers. */
const ReviewSummary = Schema.Struct({ id: Schema.String, threadId: Schema.String, files: Schema.Int })
const decodeReviews = Schema.decodeUnknownOption(Schema.Array(ReviewSummary))

/** The scratch bookmark one layer stacks on: local, never pushed, dropped after the landing. */
const layerBookmarkOf = (runId: string, index: number) => `swarm/staging-${runId}/l${index}`

/** The paths outside a task's `own`: a rename names both endpoints, and a duplicate path is reported once. */
const escapedOf = (own: ReadonlyArray<string>, changed: ReadonlyArray<{ readonly path: string; readonly previousPath: string | null }>) => {
  const escaped = new Set<string>()
  for (const change of changed)
    for (const path of change.previousPath === null ? [change.path] : [change.path, change.previousPath]) if (!own.includes(path)) escaped.add(path)
  return [...escaped].sort()
}

type MutableRunStart = { -readonly [Key in keyof typeof runsStart.input.Type]: (typeof runsStart.input.Type)[Key] }

type MutablePacket = { -readonly [Key in keyof SwarmPacket]: SwarmPacket[Key] }

/** The packet fields a start input carries beside its own options. */
const packetOf = (input: typeof SwarmStart.input.Type): SwarmPacket => {
  const packet: MutablePacket = {
    version: input.version,
    repository: input.repository,
    landing: input.landing,
    base: input.base,
    spec: input.spec,
    tasks: input.tasks,
  }
  if (input.join !== undefined) packet.join = input.join
  if (input.itemId !== undefined) packet.itemId = input.itemId
  if (input.workItems !== undefined) packet.workItems = input.workItems
  return packet
}

/** The run's input as the run row stored it: what `swarm.status` reads the tasks and the spec from. */
const decodeRunInput = Schema.decodeUnknownOption(SwarmRun.input)

/** One usage page's oldest request: a thread's **first** model call is the one a cache proof reads. */
const oldestOf = (entries: ReadonlyArray<{ readonly at: number; readonly cachedTokens: number; readonly inputTokens: number }>) =>
  entries.reduce<(typeof entries)[number] | undefined>((oldest, entry) => (oldest === undefined || entry.at < oldest.at ? entry : oldest), undefined)

/**
 * Swarm (`swarm.*`). S1 shipped the plan; S2 starts one layer: every task on its own thread and workspace off the
 * packet's base, its first message the packet's `spec` byte for byte then `task <key>: <prompt>`, its run journaled as a
 * child of one `swarm.run` run, spaced on the previous task's first model response so the shared prefix is cached. The
 * claim is read after the fact from `workspaces.paths` (G10): a path outside a task's `own` is reported, never blocked.
 * The plugin is off until an installation enables it (`plugins.builtin.swarm.enabled`).
 */
export const swarmPlugin = (options: SwarmOptions = {}) =>
  definePlugin({
    id: 'swarm',
    version: '0.2.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(SwarmOptions)(options)
      const maxAgents = settings.maxAgents ?? defaultSwarmAgents
      const executor = settings.executor ?? 'executor'
      // The cache entry exists once the previous task's call finishes: measured on the gateway, spacing on its first
      // element started the next task before the prefix was committed (see `@notrecode/fanout`'s `releaseOn`).
      const stagger = yield* makeStagger({ ...settings.stagger, releaseOn: 'call-completed' })
      // A digest hashes the packet's canonical bytes: WebCrypto when the runtime provides it, the same implementation the
      // plugin host records content hashes with otherwise.
      const provided = yield* Effect.serviceOption(Digest.Digest)
      const digest = Option.isSome(provided) ? provided.value : Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest)
      // The landing receipt is the only state outside the run tree: the scratch bookmarks are gone after the move, and a
      // resumed `swarm.land` must read that the base moved instead of moving it a second time.
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'swarm', migrations })
      const store = makeStore(sql)

      /** The backlog item a packet names, read once; a missing or unreadable one refuses the packet by name. */
      const readItem = (kernel: KernelShape, itemId: string) =>
        kernel.invoke(backlogGet, { id: itemId }).pipe(
          Effect.map(detail => ({ id: detail.item.id, title: detail.item.title })),
          Effect.mapError(
            error =>
              new SwarmRefused({
                message: `the packet names backlog item ${itemId}, which could not be read: ${describeFailure(error)}`,
                hint: 'Check the id with `notre backlog list`, or drop `itemId` from the packet: a swarm attaches to an item that exists.',
              }),
          ),
        )

      /** The work ids the packet serves, refused together when a work file holds none of them. */
      const readWork = (kernel: KernelShape, repository: string, ids: ReadonlyArray<string>) =>
        kernel.invoke(workstreamBoard, { roots: [repository] }).pipe(
          Effect.flatMap(view => {
            const byId = new Map(view.rows.map(row => [row.id, row]))
            const missing = ids.filter(id => !byId.has(id))
            if (missing.length > 0)
              return Effect.fail(
                new SwarmRefused({
                  message: `no work file of ${repository} holds ${missing.join(', ')}`,
                  hint: 'Check each id (`^id` on a checklist line or an ask): `notre workstream board` lists the rows the work files hold.',
                }),
              )
            return Effect.succeed(
              ids.flatMap(id => {
                const row = byId.get(id)
                return row === undefined ? [] : [{ id: row.id, kind: row.kind, title: row.text, path: row.path }]
              }),
            )
          }),
          Effect.mapError(error =>
            error instanceof SwarmRefused
              ? error
              : new SwarmRefused({
                  message: `the work ids could not be read in ${repository}: ${describeFailure(error)}`,
                  hint: 'Check that the workstream plugin is enabled and the repository holds `plans/`, then plan again.',
                }),
          ),
        )

      /** The landing bookmark's live tip, or the refusal that says the packet is stale or the bookmark unreadable. */
      const liveTip = (kernel: KernelShape, input: SwarmPacket) =>
        kernel.invoke(vcsLog, { root: input.repository, revset: input.landing, limit: 1 }).pipe(
          Effect.flatMap(read => {
            const head = read.revisions.at(0)
            if (head === undefined)
              return Effect.fail(
                new SwarmRefused({
                  message: `landing ${input.landing} names no revision in ${input.repository}`,
                  hint: `Create it (\`jj bookmark create ${input.landing} -r ${input.base}\`) or name the bookmark the swarm lands on.`,
                }),
              )
            if (head.conflict)
              return Effect.fail(
                new SwarmRefused({
                  message: `landing ${input.landing} is conflicted`,
                  hint: `Resolve the bookmark's conflict (\`jj bookmark set ${input.landing} -r <revision>\`), then plan again.`,
                }),
              )
            if (head.commitId !== input.base)
              return Effect.fail(
                new SwarmRefused({
                  message: `the packet is stale: landing ${input.landing} is at ${head.commitId}, not ${input.base}`,
                  hint: `Plan again against ${head.commitId} (base ${head.commitId}), or move \`${input.landing}\` back to ${input.base}: a packet planned on another tip lands on files nobody planned.`,
                }),
              )
            return Effect.succeed(head.commitId)
          }),
          Effect.mapError(error =>
            error instanceof SwarmRefused
              ? error
              : new SwarmRefused({
                  message: `landing ${input.landing} could not be read in ${input.repository}: ${describeFailure(error)}`,
                  hint: 'Check the repository path and the bookmark name, or plan again with `--repository <path> --landing <bookmark>`.',
                }),
          ),
        )

      /** The packet validated and planned, live reads included: what both `swarm.plan` and `swarm.start` answer. */
      const plan = (input: SwarmPacket) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const refusal = SwarmPlan.refusalOf(input, maxAgents)
          if (refusal !== null) return yield* refusal
          const shape = SwarmPlan.plannedOf(input)
          // The live reads come after the packet's own refusals: nothing is read for a packet that cannot run anyway.
          yield* liveTip(kernel, input)
          const item = input.itemId === undefined ? null : yield* readItem(kernel, input.itemId)
          const work = input.workItems === undefined || input.workItems.length === 0 ? [] : yield* readWork(kernel, input.repository, input.workItems)
          const hash = yield* digest.digestHex(Digest.sha256, encoder.encode(JSON.stringify(encodeCanonical(shape.packet))))

          return {
            ...shape.packet,
            digest: hash,
            layers: [...shape.layers],
            startOrder: [...shape.startOrder],
            estimate: shape.estimate,
            item,
            work,
          }
        }).pipe(
          Effect.withSpan('swarm plan', {
            attributes: { tasks: input.tasks.length, maxAgents },
          }),
        )

      const start = (input: typeof SwarmStart.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const packet = packetOf(input)
          const planned = yield* plan(packet)
          const defaultAgent = input.agent ?? executor
          const runInput: typeof SwarmRun.input.Type = {
            digest: planned.digest,
            repository: packet.repository,
            landing: packet.landing,
            base: packet.base,
            spec: packet.spec,
            executor: defaultAgent,
            layers: planned.layers.map(layer => [...layer]),
            tasks: packet.tasks.map(task => ({
              key: task.key,
              // The planner's own layers are the one authority: a task's `dependsOn` is never re-derived here.
              layer: planned.layers.findIndex(layer => layer.includes(task.key)),
              title: `swarm ${planned.digest.slice(0, 8)} ${task.key}`,
              text: SwarmRun.taskTextOf(packet.spec, task),
              own: [...task.own],
              agent: task.agent ?? null,
              model: task.model ?? input.model ?? null,
            })),
            join: packet.join === undefined ? null : { prompt: packet.join.prompt, own: [...(packet.join.own ?? [])] },
          }
          const startInput: MutableRunStart = { kind: SwarmRun.kind, input: runInput, runId: WallClock.randomId() }
          if (input.threadId !== undefined) startInput.threadId = input.threadId
          const run = yield* kernel.invoke(runsStart, startInput).pipe(
            Effect.mapError(
              error =>
                new SwarmRefused({
                  message: `the swarm run could not start: ${describeFailure(error)}`,
                  hint:
                    hintOf(error) ?? 'Check the runs plugin is loaded (`notre ops list`), and that the coordinator thread exists when `threadId` names one.',
                }),
            ),
          )
          // The run's fan-out is one journaled activity: wait until the run parks on its children (or settles), so the
          // child runs are committed before this call reads them. Reading at the start-return raced that commit with one
          // child, and `runs.children` answered empty for a fan-out that had started.
          yield* kernel.stream(runsWatch, { runId: run.runId }).pipe(
            Stream.filter(event => event.event._tag === 'Lifecycle' && (event.event.state === 'waiting' || RunStates.isTerminal(event.event.state))),
            Stream.runHead,
            Effect.timeout('30 seconds'),
            Effect.ignore,
          )
          // Each child is found by the id this call named for it: `runs.children` lists a tree, and a single-child
          // fan-out was seen to answer empty right after the start, while `runs.get` on the deterministic id sees it.
          const firstLayer = planned.layers[0] ?? []
          const tasks = yield* Effect.forEach(
            packet.tasks.filter(task => firstLayer.includes(task.key)),
            task =>
              Effect.gen(function* () {
                const childRunId = SwarmRun.taskRunIdOf(run.runId, task.key)
                const child = yield* awaitRunOf(kernel, childRunId)
                const workspace = child === null || child.threadId === null ? null : yield* readWorkspace(kernel, child.threadId)

                return {
                  key: task.key,
                  threadId: child?.threadId ?? '',
                  runId: childRunId,
                  workspace: workspace?.path ?? null,
                  base: workspace?.base ?? null,
                }
              }),
            { concurrency: 2 },
          )

          return {
            runId: run.runId,
            digest: planned.digest,
            layers: planned.layers,
            startOrder: planned.startOrder,
            tasks,
            note:
              `${tasks.length === 1 ? '1 task' : `${tasks.length} tasks`} started, each in its own workspace off ${packet.landing}; ` +
              (planned.layers.length > 1
                ? `swarm.land accepts this layer and starts the next, one call per layer, then lands once.`
                : 'read them with swarm.status, then call swarm.land to accept, join and land them.'),
          }
        }).pipe(Effect.withSpan('swarm start', { attributes: { tasks: input.tasks.length } }))

      /** A task's workspace, or null when it has none (or the workspace plugin is not loaded): the status degrades. */
      const readWorkspace = (kernel: KernelShape, thread: string) =>
        Effect.option(kernel.invoke(workspacesGet, { thread })).pipe(
          Effect.map(option => Option.getOrNull(option)),
          Effect.catch(() => Effect.succeed(null)),
        )

      /** The paths a task actually changed against its input revision, exactly (a rename keeps both endpoints). */
      const readChangedPaths = (kernel: KernelShape, thread: string, from?: string) =>
        Effect.option(kernel.invoke(workspacesPaths, from === undefined ? { thread } : { thread, from })).pipe(
          Effect.map(option => Option.map(option, read => read.paths).pipe(Option.getOrElse(() => []))),
          Effect.catch(() => Effect.succeed([])),
        )

      const readUsageOf = (kernel: KernelShape, thread: string) =>
        Effect.option(kernel.invoke(usageReport, { groupBy: 'thread', thread })).pipe(
          Effect.map(option =>
            Option.flatMap(option, report =>
              Option.fromUndefinedOr(report.groups.find(group => group.key === thread) ?? (report.groups.length === 1 ? report.groups[0] : undefined)),
            ),
          ),
          Effect.map(option =>
            Option.getOrNull(
              Option.map(option, group => ({
                calls: group.calls,
                inputTokens: group.inputTokens,
                outputTokens: group.outputTokens,
                cachedTokens: group.cachedTokens,
                cacheWriteTokens: group.cacheWriteTokens,
                costMicros: group.costMicros,
              })),
            ),
          ),
          Effect.catch(() => Effect.succeed(null)),
        )

      /** The thread's first model call: the request a cross-child cache hit is proven on. */
      const readFirstCall = (kernel: KernelShape, thread: string) =>
        Effect.option(kernel.invoke(usageRequests, { thread, limit: 200 })).pipe(
          Effect.map(option => Option.flatMap(option, page => Option.fromUndefinedOr(oldestOf(page.requests)))),
          Effect.map(option =>
            Option.getOrNull(Option.map(option, entry => ({ cachedTokens: entry.cachedTokens, inputTokens: entry.inputTokens, at: entry.at }))),
          ),
          Effect.catch(() => Effect.succeed(null)),
        )

      /**
       * The frozen prefix `agent.context` reports: system prompt plus tools, the part equal hashes attest. Asked without
       * `summary`: that form reads the newest messages only, so on a thread a CLI took over it misses the tools our own
       * loop had loaded before, and its hash differs from the full one.
       */
      const readPrefix = (kernel: KernelShape, thread: string) =>
        Effect.option(kernel.invoke(agentContext, { threadId: thread })).pipe(
          Effect.map(option => Option.map(option, report => ({ hash: report.prefix.hash, tokens: report.prefix.tokens }))),
          Effect.map(option => Option.getOrNull(option)),
          Effect.catch(() => Effect.succeed(null)),
        )

      /** The peak number of tasks whose recorded run lifetimes overlapped: what actually ran at once. */
      const peakOf = (intervals: ReadonlyArray<{ readonly start: number; readonly end: number }>): number => {
        const events = intervals.flatMap(interval => [
          { at: interval.start, delta: 1 },
          { at: interval.end, delta: -1 },
        ])
        events.sort((left, right) => left.at - right.at || left.delta - right.delta)
        let running = 0
        let peak = 0
        for (const event of events) {
          running += event.delta
          peak = Math.max(peak, running)
        }
        return peak
      }

      /** A scratch bookmark's tip: the accepted stacked commit of one layer, or null when the layer is not accepted. */
      const readBookmark = (kernel: KernelShape, repository: string, bookmark: string) =>
        Effect.option(kernel.invoke(vcsLog, { root: repository, revset: bookmark, limit: 1 })).pipe(
          Effect.map(option =>
            Option.flatMap(option, read => Option.fromUndefinedOr(read.revisions[0])).pipe(
              Option.map(revision => ({ commitId: revision.commitId, changeId: revision.changeId })),
            ),
          ),
          Effect.map(option => Option.getOrNull(option)),
          Effect.catch(() => Effect.succeed(null)),
        )

      /** A run's packet, or the refusal that says why it cannot be driven: not a swarm, or an input this slice cannot read. */
      const swarmRunOf = (kernel: KernelShape, runId: string) =>
        Effect.gen(function* () {
          const detail = yield* kernel.invoke(runsGet, { runId }).pipe(
            Effect.mapError(
              error =>
                new SwarmRefused({
                  message: `swarm run ${runId} could not be read: ${describeFailure(error)}`,
                  hint: 'List runs with `notre runs list`, or pass the run id `swarm.start` answered.',
                }),
            ),
          )
          if (detail.kind !== SwarmRun.kind)
            return yield* new SwarmRefused({
              message: `run ${runId} is a ${detail.kind} run, not a swarm`,
              hint: 'Pass the `swarm.run` run id `swarm.start` answered; `notre runs list --kind swarm.run` lists them.',
            })
          const runInput = Option.getOrNull(decodeRunInput(detail.input))
          if (runInput === null)
            return yield* new SwarmRefused({
              message: `run ${runId} has an unreadable input`,
              hint: 'Start the swarm again with `notre swarm start`: a run whose input cannot be read holds no tasks to read.',
            })

          return { detail, runInput }
        })

      /**
       * Every layer with the acceptance its scratch bookmark or its stored row attests; after a landing, all of them are
       * accepted. The stored row is what keeps the layer order readable once the landing dropped the bookmarks.
       */
      const layerStatesOf = (kernel: KernelShape, runId: string, runInput: typeof SwarmRun.input.Type, landed: boolean) =>
        Effect.gen(function* () {
          const stored = yield* store.layersOf(runId).pipe(Effect.catch(() => Effect.succeed(new Map<number, { top_commit: string; top_change_id: string }>())))
          const states: Array<SwarmLayer> = []
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a layer's input revision is the layer before it
          for (const [index, keys] of runInput.layers.entries()) {
            const inputRevision = index === 0 ? runInput.base : (states[index - 1]?.topCommit ?? null)
            const bookmark = layerBookmarkOf(runId, index)
            const tip = yield* readBookmark(kernel, runInput.repository, bookmark)
            const known = stored.get(index)
            states.push({
              index,
              keys: [...keys],
              accepted: landed || tip !== null || known !== undefined,
              bookmark,
              inputRevision,
              topCommit: tip?.commitId ?? known?.top_commit ?? null,
              topChangeId: tip?.changeId ?? known?.top_change_id ?? null,
              conflicts: [],
            })
          }

          return states
        })

      /** The reviews `reviews.list` holds for one run: the one gate, once it opened. Empty when the plugin is absent. */
      const noReviews: ReadonlyArray<{ readonly id: string; readonly threadId: string; readonly files: number }> = []
      const reviewsOf = (kernel: KernelShape, runId: string) =>
        Effect.option(kernel.invokeEncoded('reviews.list', { runId, limit: 10 })).pipe(
          Effect.map(option => Option.flatMap(option, payload => decodeReviews(payload))),
          Effect.map(option => Option.getOrElse(option, () => noReviews)),
          Effect.catch(() => Effect.succeed(noReviews)),
        )

      /**
       * Opens the one review gate on everything that landed: a fresh workspace at the packet base, its working copy moved
       * onto the landed commit so its diff is the whole swarm, then `reviews.open` (the seam a held run calls). An existing
       * gate for this run is reused, so a resumed call never opens a second one.
       */
      const openReviewOf = (kernel: KernelShape, runId: string, runInput: typeof SwarmRun.input.Type, landedCommit: string) =>
        Effect.gen(function* () {
          const existing = yield* reviewsOf(kernel, runId)
          const first = existing.at(0)
          if (first !== undefined) return { id: first.id, threadId: first.threadId, files: first.files }
          if (Option.isNone(yield* Effect.option(kernel.operation('reviews.open')))) return null
          const created = yield* kernel.invoke(threadsCreate, { title: `swarm ${runInput.digest.slice(0, 8)} review`, project: runInput.repository })
          yield* kernel.invoke(workspacesCreate, { thread: created.id, project: runInput.repository, base: runInput.base })
          yield* kernel.invokeEncoded('vcs.rebase', { thread: created.id, revision: '@', onto: landedCommit, what: 'source' })
          const answer = decodeGate(
            yield* kernel.invokeEncoded('reviews.open', {
              runId,
              threadId: created.id,
              agent: 'swarm',
              startedBy: { id: 'service:swarm', kind: 'service' },
              project: runInput.repository,
              round: 1,
            }),
          )
          if (Option.isNone(answer)) return null
          const gate = answer.value
          if (gate._tag === 'Off') return null
          const reviews = yield* reviewsOf(kernel, runId)

          const summary = reviews.find(review => review.id === gate.reviewId)
          return summary === undefined ? { id: gate.reviewId, threadId: created.id, files: 0 } : summary
        }).pipe(Effect.catch(() => Effect.succeed(null)))

      /** The tasks of one layer, started on the layer before it accepted as their base: the fan-out loop, not a copy. */
      const startLayer = (runId: string, runInput: typeof SwarmRun.input.Type, index: number, base: string) =>
        Effect.gen(function* () {
          const tasks = runInput.tasks.filter(task => task.layer === index)
          const started = yield* startChildren({
            children: tasks.map(task => {
              const child = {
                title: task.title,
                text: task.text,
                runId: SwarmRun.taskRunIdOf(runId, task.key),
                parentRunId: runId,
                agent: task.agent ?? runInput.executor,
              }
              return task.model === null ? child : { ...child, model: task.model }
            }),
            project: runInput.repository,
            isolated: true,
            base,
            stagger,
            suffixNoun: 'task',
          }).pipe(
            Effect.mapError(
              error =>
                new SwarmRefused({
                  message: `layer ${index} could not start: ${describeFailure(error)}`,
                  hint: hintOf(error) ?? 'Check the threads and workspace plugins, then retry `swarm.land`.',
                }),
            ),
          )

          return started.map(child => {
            const task = tasks[child.index]
            return {
              key: task?.key ?? child.runId,
              threadId: child.threadId,
              runId: child.runId,
              workspace: child.workspace,
              base: child.base,
            }
          })
        })

      /** The join: one child on the assembled candidate (a writing one) or on the landed base (a read-only one). */
      const startJoin = (runId: string, runInput: typeof SwarmRun.input.Type, base: string) =>
        Effect.gen(function* () {
          const join = runInput.join
          if (join === null) return []
          const started = yield* startChildren({
            children: [
              {
                title: `swarm ${runInput.digest.slice(0, 8)} join`,
                text: SwarmRun.joinTextOf(runInput.spec, join),
                runId: joinRunIdOf(runId),
                parentRunId: runId,
                agent: runInput.executor,
              },
            ],
            project: runInput.repository,
            isolated: true,
            base,
            stagger,
            suffixNoun: 'join',
          }).pipe(
            Effect.mapError(
              error =>
                new SwarmRefused({
                  message: `the join could not start: ${describeFailure(error)}`,
                  hint: hintOf(error) ?? 'Check the threads and workspace plugins, then retry `swarm.land`.',
                }),
            ),
          )

          return started.map(child => ({ key: 'join', threadId: child.threadId, runId: child.runId, workspace: child.workspace, base: child.base }))
        })

      /** The landing state to report: the packet's base, the landed commit and the review, read from the receipt. */
      const landingOf = (runInput: typeof SwarmRun.input.Type, record: Option.Option<LandingRecord>): SwarmLanding =>
        Option.match(record, {
          onNone: () => ({
            state: 'open' as const,
            base: runInput.landing,
            baseCommit: runInput.base,
            landedCommit: null,
            reviewId: null,
            readOnlyJoinRunId: null,
          }),
          onSome: landed => ({
            state: 'landed' as const,
            base: runInput.landing,
            baseCommit: runInput.base,
            landedCommit: landed.landedCommit,
            reviewId: landed.reviewId,
            readOnlyJoinRunId: landed.readOnlyJoinRun,
          }),
        })

      /** One run of this swarm's tree, by its deterministic id: the id is the evidence, `runs.children` only a list. */
      const runOf = (kernel: KernelShape, runId: string) =>
        Effect.option(kernel.invoke(runsGet, { runId })).pipe(
          Effect.map(option => Option.getOrNull(option)),
          Effect.catch(() => Effect.succeed(null)),
        )

      /**
       * A child run this call just named: the runs plugin journals the row on the child's own drive, so a read right after
       * the start can miss it (seen with a single-child fan-out). Bounded, 2 s at most, and never a claim the row is new.
       */
      const awaitRunOf = (kernel: KernelShape, runId: string) =>
        Effect.gen(function* () {
          let attempts = 100
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one bounded wait on one row
          while (attempts > 0) {
            const run = yield* runOf(kernel, runId)
            if (run !== null) return run
            attempts -= 1
            yield* Effect.sleep('20 millis')
          }
          return yield* runOf(kernel, runId)
        })

      const land = (input: typeof SwarmLand.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { runInput } = yield* swarmRunOf(kernel, input.runId)
          const record = yield* store.landingOf(input.runId).pipe(Effect.catch(() => Effect.succeed(Option.none<LandingRecord>())))
          const landing = landingOf(runInput, record)
          const taskRunOf = (key: string) => runOf(kernel, SwarmRun.taskRunIdOf(input.runId, key))
          const taskRunsOf = (index: number) => Effect.forEach(runInput.layers[index] ?? [], taskRunOf, { concurrency: 3 })
          const threadsOfLayer = (index: number) =>
            Effect.map(taskRunsOf(index), runs => runs.flatMap(run => (run === null || run.threadId === null ? [] : [run.threadId])))
          const joinRunOf = () => runOf(kernel, joinRunIdOf(input.runId))

          // A landed swarm: a resumed call starts the read-only join it may not have started, and moves nothing again.
          if (Option.isSome(record)) {
            const landed = record.value
            const layers = yield* layerStatesOf(kernel, input.runId, runInput, true)
            if (runInput.join !== null && runInput.join.own.length === 0 && landed.readOnlyJoinRun === null) {
              const started = yield* startJoin(input.runId, runInput, runInput.landing)
              const joinRun = started.at(0)
              if (joinRun !== undefined)
                yield* store.setReadOnlyJoin(input.runId, joinRun.runId).pipe(
                  Effect.mapError(
                    error =>
                      new SwarmRefused({
                        message: `the read-only join started but its receipt could not be recorded: ${describeFailure(error)}`,
                        hint: `Read it with \`notre runs get ${joinRun.runId}\`; the landing itself is recorded.`,
                      }),
                  ),
                )
              return {
                runId: input.runId,
                stage: 'already-landed' as const,
                layers,
                started,
                landing: { ...landing, readOnlyJoinRunId: joinRun?.runId ?? null },
                review: null,
                note: `the swarm already landed at ${landed.landedCommit.slice(0, 12)}; the read-only join now runs on it.`,
              }
            }
            return {
              runId: input.runId,
              stage: 'already-landed' as const,
              layers,
              started: [],
              landing,
              review: null,
              note: `the swarm already landed at ${landed.landedCommit.slice(0, 12)}; nothing moved twice.`,
            }
          }

          const layers = yield* layerStatesOf(kernel, input.runId, runInput, false)
          const firstOpen = layers.findIndex(layer => !layer.accepted)
          let accepted: ReadonlyArray<SwarmLayer> = layers

          /**
           * A layer is accepted only once every one of its tasks settled and its changed paths are inside `own`; then one
           * `workspaces.stack` call puts its revisions on the run's scratch bookmark. Nothing here lands.
           */
          const acceptLayer = (index: number) =>
            Effect.gen(function* () {
              const layer = layers[index]
              if (layer === undefined) return yield* new SwarmRefused({ message: `layer ${index} is not in the packet`, hint: 'Plan the swarm again.' })
              const runs = yield* taskRunsOf(index)
              const missing = layer.keys.filter((_key, position) => runs[position] === null || runs[position] === undefined)
              if (missing.length > 0)
                return yield* new SwarmRefused({
                  message: `layer ${index} has not started (${missing.join(', ')})`,
                  hint: 'Start the swarm with `swarm.start`, or accept the layer before this one first: `swarm.land` starts a layer only after accepting the one before it.',
                })
              const present = runs.flatMap(run => (run === null ? [] : [run]))
              const unsettled = present.filter(run => !RunStates.isTerminal(run.state)).map(run => `${run.runId} (${run.state})`)
              if (unsettled.length > 0)
                return {
                  runId: input.runId,
                  stage: 'awaiting' as const,
                  layers,
                  started: [],
                  landing,
                  review: null,
                  note: `layer ${index}: waiting for ${unsettled.length} task run(s): ${unsettled.join(', ')}`,
                }
              const failed = present.filter(run => run.state !== 'completed').map(run => `${run.runId} (${run.state})`)
              if (failed.length > 0)
                return yield* new SwarmRefused({
                  message: `layer ${index} is not accepted: ${failed.join(', ')} did not complete`,
                  hint: 'Fix or cancel the failed task, then call `swarm.land` again: a failed task refuses the layer, it never lands half a swarm.',
                })
              const runsByKey = new Map(layer.keys.map((key, position) => [key, runs[position]]))
              const tasks = runInput.tasks.filter(task => task.layer === index)
              const escaped: Array<{ key: string; paths: Array<string> }> = []
              const claims = new Map<string, ReadonlyArray<{ path: string; previousPath: string | null; status: string }>>()
              // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each task's claim read is its own thread
              for (const task of tasks) {
                const child = runsByKey.get(task.key)
                if (child === null || child === undefined || child.threadId === null) continue
                // The claim is compared with the task's input revision: the packet base for layer 0, the layer before's
                // stacked tip after. A predecessor's file is below that input, so it is never this task's escape.
                const changed = yield* readChangedPaths(kernel, child.threadId, layer.inputRevision ?? undefined)
                claims.set(task.key, changed)
                const paths = escapedOf(task.own, changed)
                if (paths.length > 0) escaped.push({ key: task.key, paths })
              }
              if (escaped.length > 0)
                return yield* new SwarmClaimEscaped({
                  runId: input.runId,
                  layer: index,
                  tasks: escaped,
                  message: `claim-escaped in layer ${index}: ${escaped.map(entry => `${entry.key} wrote ${entry.paths.join(', ')}`).join('; ')}`,
                  hint: 'Nothing was stacked or landed. Extend the task’s `own` to the files it needs, or fix the task and start a fresh swarm: a claim is declared before the work and checked after it.',
                })
              const stacked = yield* kernel
                .invoke(workspacesStack, {
                  bookmark: layer.bookmark,
                  units: tasks.flatMap(task => {
                    const child = runsByKey.get(task.key)
                    return child === null || child === undefined || child.threadId === null
                      ? []
                      : [{ thread: child.threadId, description: `swarm ${runInput.digest.slice(0, 8)} ${task.key}` }]
                  }),
                })
                .pipe(
                  Effect.mapError(
                    error =>
                      new SwarmRefused({
                        message: `layer ${index} could not stack: ${describeFailure(error)}`,
                        hint: hintOf(error) ?? 'Check that every task of the layer branched from one revision, then retry `swarm.land`.',
                      }),
                  ),
                )
              const conflicts = stacked.units.flatMap(unit => unit.conflicts.map(conflict => `${unit.thread} ${conflict.changeId}: ${conflict.description}`))
              if (conflicts.length > 0) {
                const threads = yield* threadsOfLayer(index)
                if (threads[0] !== undefined) yield* kernel.invoke(workspacesStackDrop, { thread: threads[0], bookmark: layer.bookmark }).pipe(Effect.ignore)
                return yield* new SwarmRefused({
                  message: `layer ${index} stacked with ${conflicts.length} conflict(s): ${conflicts.join('; ')}`,
                  hint: 'Nothing landed. Resolve the conflict in the task workspace and start a fresh swarm, or split the two tasks that touch the same lines.',
                })
              }
              if (stacked.topChangeId === null)
                return yield* new SwarmRefused({
                  message:
                    `layer ${index} stacked but reported no tip: ` +
                    (stacked.units.length === 0
                      ? 'no unit was passed to the stack'
                      : stacked.units
                          .map(
                            unit =>
                              `${unit.thread} (${unit.upToDate ? 'up to date' : 'changed'}, ${unit.conflicts.length} conflicts, ${unit.revisions.length} revisions)`,
                          )
                          .join('; ')),
                  hint: 'A task that wrote nothing has nothing to accept: make its prompt write the files it claims, or drop it from the packet and start a fresh swarm.',
                })
              const acceptedAt = yield* Clock.currentTimeMillis
              // Frozen at acceptance: after the stack rebases a unit onto its predecessor's tip, a live diff from the
              // layer's input would read the predecessor's files as that unit's own changes.
              yield* Effect.forEach(
                tasks,
                task =>
                  store.saveAcceptance({
                    runId: input.runId,
                    key: task.key,
                    layer: index,
                    inputRevision: layer.inputRevision ?? runInput.base,
                    changedPaths: claims.get(task.key) ?? [],
                    escaped: [],
                    acceptedAt,
                  }),
                { discard: true, concurrency: 1 },
              ).pipe(
                Effect.mapError(
                  error =>
                    new SwarmRefused({
                      message: `layer ${index} stacked but its claim receipt could not be recorded: ${describeFailure(error)}`,
                      hint: 'Check that the installation database is writable, then read it with `swarm.status`; the revisions are stacked already.',
                    }),
                ),
              )
              yield* store.saveLayer({ runId: input.runId, layer: index, topCommit: stacked.topCommit, topChangeId: stacked.topChangeId, acceptedAt }).pipe(
                Effect.mapError(
                  error =>
                    new SwarmRefused({
                      message: `layer ${index} stacked but its receipt could not be recorded: ${describeFailure(error)}`,
                      hint: 'Check that the installation database is writable, then retry `swarm.land`: the stack itself did not move the base.',
                    }),
                ),
              )

              accepted = [...accepted.slice(0, index), { ...layer, accepted: true, topCommit: stacked.topCommit, topChangeId: stacked.topChangeId }]
              return null
            })

          if (firstOpen >= 0) {
            const outcome = yield* acceptLayer(firstOpen)
            if (outcome !== null) return outcome
            const layer = accepted[firstOpen]
            if (firstOpen + 1 < runInput.layers.length) {
              const stackedTip = layer?.topCommit ?? null
              if (stackedTip === null)
                return yield* new SwarmRefused({
                  message: `layer ${firstOpen} has no stacked tip, so layer ${firstOpen + 1} cannot start`,
                  hint: 'Accept the layer with `swarm.land` again: a dependent starts on its predecessor’s stacked commit.',
                })
              const started = yield* startLayer(input.runId, runInput, firstOpen + 1, stackedTip)
              return {
                runId: input.runId,
                stage: 'layer-started' as const,
                layers: accepted,
                started,
                landing,
                review: null,
                note: `layer ${firstOpen} accepted on ${layer?.bookmark ?? ''} at ${stackedTip.slice(0, 12)}; layer ${firstOpen + 1} now runs on it.`,
              }
            }
          }

          // Every layer is accepted: the writing join runs on the assembled candidate, then the single landing.
          const last = accepted.at(-1)
          const lastCommit = last?.topCommit ?? ''
          const lastChangeId = last?.topChangeId ?? ''
          if (lastCommit === '' || lastChangeId === '')
            return yield* new SwarmRefused({
              message: 'no stacked layer was found to land',
              hint: 'Start the swarm and accept each layer with `swarm.land`; the last layer’s scratch bookmark is what lands.',
            })
          let candidate = { changeId: lastChangeId, commitId: lastCommit }
          const join = runInput.join
          if (join !== null && join.own.length > 0) {
            const joinRun = yield* joinRunOf()
            if (joinRun === null) {
              const started = yield* startJoin(input.runId, runInput, lastCommit)
              return {
                runId: input.runId,
                stage: 'join-started' as const,
                layers: accepted,
                started,
                landing,
                review: null,
                note: `every layer is accepted; the writing join now runs on the assembled candidate at ${lastCommit.slice(0, 12)}.`,
              }
            }
            if (!RunStates.isTerminal(joinRun.state))
              return {
                runId: input.runId,
                stage: 'awaiting' as const,
                layers: accepted,
                started: [],
                landing,
                review: null,
                note: `waiting for the join run ${joinRun.runId} (${joinRun.state}).`,
              }
            if (joinRun.state !== 'completed')
              return yield* new SwarmRefused({
                message: `the join ${joinRun.runId} did not complete (${joinRun.state})`,
                hint: 'Read it with `notre runs get <run>`, fix what it reported, and start a fresh swarm: a failed join refuses the landing.',
              })
            if (joinRun.threadId === null)
              return yield* new SwarmRefused({
                message: `the join run ${joinRun.runId} has no thread`,
                hint: 'Read it with `notre runs get <run>` and start a fresh swarm: a join without a thread owns no workspace.',
              })
            const changed = yield* readChangedPaths(kernel, joinRun.threadId, lastCommit)
            const escaped = escapedOf(join.own, changed)
            if (escaped.length > 0)
              return yield* new SwarmClaimEscaped({
                runId: input.runId,
                layer: accepted.length,
                tasks: [{ key: 'join', paths: escaped }],
                message: `claim-escaped in the join: join wrote ${escaped.join(', ')}`,
                hint: 'Nothing landed. Give the join’s `own` the files it needs, or fix the join and start a fresh swarm.',
              })
            const revision = yield* Effect.option(kernel.invoke(workspacesRevision, { thread: joinRun.threadId })).pipe(
              Effect.map(option => Option.getOrNull(option)),
              Effect.catch(() => Effect.succeed(null)),
            )
            if (revision === null)
              return yield* new SwarmRefused({
                message: `the join workspace of ${joinRun.threadId} could not be read`,
                hint: 'Read it with `workspaces.revision`, then retry `swarm.land`.',
              })
            candidate = { changeId: revision.changeId, commitId: revision.commitId }
            yield* store
              .saveAcceptance({
                runId: input.runId,
                key: 'join',
                layer: accepted.length,
                inputRevision: lastCommit,
                changedPaths: changed,
                escaped: [],
                acceptedAt: yield* Clock.currentTimeMillis,
              })
              .pipe(
                Effect.mapError(
                  error =>
                    new SwarmRefused({
                      message: `the join passed its claim but its receipt could not be recorded: ${describeFailure(error)}`,
                      hint: 'Check that the installation database is writable, then retry `swarm.land`: nothing landed yet.',
                    }),
                ),
              )
          }

          // One landing: the landing bookmark moves to the whole chain, refused when it moved since the packet was made.
          const before = yield* readBookmark(kernel, runInput.repository, runInput.landing)
          const alreadyLanded = before !== null && before.commitId === candidate.commitId
          if (!alreadyLanded) {
            const landingThread = (yield* threadsOfLayer(0)).at(0)
            if (landingThread === undefined)
              return yield* new SwarmRefused({
                message: 'the first layer’s workspace is gone, so the landing bookmark cannot be moved',
                hint: 'The landing uses the layer-0 workspace that branched from the packet’s `landing` bookmark; start the swarm again.',
              })
            const landed = yield* kernel
              .invoke(workspacesStackLand, {
                thread: landingThread,
                revision: candidate.changeId,
                expectedBaseCommit: runInput.base,
              })
              .pipe(
                Effect.mapError(
                  error =>
                    new SwarmRefused({
                      message: `the landing could not advance ${runInput.landing}: ${describeFailure(error)}`,
                      hint: hintOf(error) ?? `Check \`${runInput.landing}\` and the workspace, then retry \`swarm.land\`.`,
                    }),
                ),
              )
            if (!landed.baseAdvanced)
              return yield* new SwarmRefused({
                message: landed.baseMoved
                  ? `${runInput.landing} moved since the packet was planned; nothing landed`
                  : `the landing bookmark did not advance: ${landed.pushNote ?? 'the stack was not accepted by the repository'}`,
                hint: landed.baseMoved
                  ? 'Plan the swarm again against the bookmark’s live tip: a packet planned on another tree lands on files nobody planned.'
                  : 'Read `workspaces.stackLand` with the same revision, then retry `swarm.land`.',
              })
          }

          const review = yield* openReviewOf(kernel, input.runId, runInput, candidate.commitId)
          const landedAt = yield* Clock.currentTimeMillis
          yield* store
            .saveLanding({
              runId: input.runId,
              base: runInput.landing,
              baseCommit: runInput.base,
              topCommit: candidate.commitId,
              topChangeId: candidate.changeId,
              landedCommit: candidate.commitId,
              reviewId: review?.id ?? null,
              reviewThread: review?.threadId ?? null,
              readOnlyJoinRun: null,
              landedAt,
            })
            .pipe(
              Effect.mapError(
                error =>
                  new SwarmRefused({
                    message: `the landing receipt could not be recorded: ${describeFailure(error)}`,
                    hint: 'Check that the installation database is writable, then retry `swarm.land`: the base already moved, and the receipt is what stops a second move.',
                  }),
              ),
            )
          // The base moved, so the scratch bookmarks go: every revision stays where it stands, reachable from the landing.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each layer owns its own bookmark
          for (const layer of accepted) {
            const threads = yield* threadsOfLayer(layer.index)
            if (threads[0] !== undefined) yield* kernel.invoke(workspacesStackDrop, { thread: threads[0], bookmark: layer.bookmark }).pipe(Effect.ignore)
          }
          // A read-only join reports after the landing, on the landed tree, and never writes into it.
          const readJoin = join !== null && join.own.length === 0 ? yield* startJoin(input.runId, runInput, runInput.landing) : []
          const readJoinRun = readJoin.at(0)
          if (readJoinRun !== undefined)
            yield* store.setReadOnlyJoin(input.runId, readJoinRun.runId).pipe(
              Effect.mapError(
                error =>
                  new SwarmRefused({
                    message: `the read-only join started but its receipt could not be recorded: ${describeFailure(error)}`,
                    hint: `Read it with \`notre runs get ${readJoinRun.runId}\`; the landing itself succeeded.`,
                  }),
              ),
            )

          return {
            runId: input.runId,
            stage: 'landed' as const,
            layers: accepted.map(layer => ({ ...layer })),
            started: readJoin,
            landing: {
              state: 'landed' as const,
              base: runInput.landing,
              baseCommit: runInput.base,
              landedCommit: candidate.commitId,
              reviewId: review?.id ?? null,
              readOnlyJoinRunId: readJoinRun?.runId ?? null,
            },
            review,
            note:
              `${runInput.landing} landed once at ${candidate.commitId.slice(0, 12)}` +
              (review === null ? '; the reviews plugin is off, so no review gate opened.' : `; review ${review.id} covers ${review.files} file(s).`),
          }
        }).pipe(Effect.withSpan('swarm land', { attributes: { runId: input.runId } }))

      const status = (input: typeof SwarmStatusQuery.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { detail, runInput } = yield* swarmRunOf(kernel, input.runId)
          const record = yield* store.landingOf(input.runId).pipe(Effect.catch(() => Effect.succeed(Option.none<LandingRecord>())))
          const landing = landingOf(runInput, record)
          const layerStates = yield* layerStatesOf(kernel, input.runId, runInput, Option.isSome(record))
          const layers = runInput.layers.map(layer => [...layer])
          const startOrder = [...layers.flat(), ...(runInput.join === null ? [] : ['join'])]
          const taskRuns = yield* Effect.forEach(runInput.tasks, task => runOf(kernel, SwarmRun.taskRunIdOf(input.runId, task.key)), { concurrency: 3 })
          const joinRun = runInput.join === null ? null : yield* runOf(kernel, joinRunIdOf(input.runId))
          const acceptances = yield* store.acceptancesOf(input.runId).pipe(Effect.catch(() => Effect.succeed(new Map<string, AcceptanceRecord>())))
          const tasks: ReadonlyArray<SwarmTaskState> = yield* Effect.forEach(
            runInput.tasks,
            (task, position) =>
              Effect.gen(function* () {
                const run = taskRuns[position] ?? null
                const thread = run?.threadId ?? null
                const layer = layerStates[task.layer]
                const acceptedClaim = acceptances.get(task.key)
                const inputRevision = acceptedClaim?.inputRevision ?? layer?.inputRevision ?? null
                const changed =
                  acceptedClaim !== undefined
                    ? acceptedClaim.changedPaths
                    : thread === null
                      ? []
                      : yield* readChangedPaths(kernel, thread, inputRevision ?? undefined)
                const escaped = acceptedClaim !== undefined ? acceptedClaim.escaped : escapedOf(task.own, changed)
                const workspace = thread === null ? null : yield* readWorkspace(kernel, thread)
                const [usage, prefix, firstCall] =
                  thread === null
                    ? [null, null, null]
                    : yield* Effect.all([readUsageOf(kernel, thread), readPrefix(kernel, thread), readFirstCall(kernel, thread)], { concurrency: 3 })

                return {
                  key: task.key,
                  own: task.own,
                  layer: task.layer,
                  accepted: acceptedClaim !== undefined || (layer?.accepted ?? false),
                  inputRevision,
                  threadId: thread,
                  runId: run?.runId ?? null,
                  state: run?.state ?? 'missing',
                  attempt: 1,
                  workspace: workspace?.path ?? null,
                  base: workspace?.base ?? null,
                  changedPaths: changed.map(change => ({ path: change.path, previousPath: change.previousPath, status: change.status })),
                  escaped,
                  usage,
                  prefix,
                  firstCall,
                } satisfies SwarmTaskState
              }),
            { concurrency: 3 },
          )
          const prefixes = tasks.flatMap(task => (task.prefix === null ? [] : [task.prefix]))
          const hashes = [...new Set(prefixes.map(prefix => prefix.hash))]
          const second = tasks[1]
          const atLeast = (prefixes[0]?.tokens ?? 0) + SwarmPlan.tokensOf(runInput.spec)
          const secondCall =
            second === undefined || second.firstCall === null || second.prefix === null
              ? null
              : (() => {
                  const cachedShare =
                    second.firstCall.inputTokens === 0 ? 0 : Math.round((second.firstCall.cachedTokens / second.firstCall.inputTokens) * 1000) / 1000
                  return {
                    key: second.key,
                    cachedTokens: second.firstCall.cachedTokens,
                    inputTokens: second.firstCall.inputTokens,
                    cachedShare,
                    passes: hashes.length === 1 && cachedShare >= prefixShareThreshold,
                  }
                })()
          const intervals = [...taskRuns, joinRun].flatMap(run => (run === null ? [] : [{ start: run.createdAt, end: run.updatedAt }]))
          const running = tasks.filter(task => task.state === 'running' || task.state === 'queued' || task.state === 'waiting').length
          const lastLayer = layerStates.at(-1)
          const joinInput =
            runInput.join !== null && runInput.join.own.length > 0 ? (lastLayer?.topCommit ?? null) : (landing.landedCommit ?? lastLayer?.inputRevision ?? null)
          const joinClaim = acceptances.get('join')
          const joinChanged =
            joinClaim !== undefined
              ? joinClaim.changedPaths
              : joinRun === null || joinRun.threadId === null
                ? []
                : yield* readChangedPaths(kernel, joinRun.threadId, joinInput ?? undefined)

          return {
            runId: input.runId,
            state: detail.state,
            digest: runInput.digest,
            layers,
            startOrder,
            tasks,
            prefixProof:
              prefixes.length < 2
                ? null
                : {
                    shared: hashes.length === 1,
                    hashes,
                    atLeast,
                    secondCall,
                  },
            concurrency: { running, peak: peakOf(intervals) },
            layerStates,
            join:
              runInput.join === null
                ? null
                : {
                    writing: runInput.join.own.length > 0,
                    threadId: joinRun?.threadId ?? null,
                    runId: joinRun?.runId ?? null,
                    state: joinRun?.state ?? 'not-started',
                    inputRevision: joinInput,
                    changedPaths: joinChanged.map(change => change.path),
                    escaped: joinClaim !== undefined ? joinClaim.escaped : runInput.join.own.length === 0 ? [] : escapedOf(runInput.join.own, joinChanged),
                    accepted: joinClaim !== undefined || (runInput.join.own.length === 0 && joinRun?.state === 'completed'),
                  },
            landing,
          }
        }).pipe(Effect.withSpan('swarm status', { attributes: { runId: input.runId } }))

      return [
        contribute(swarmPlan).impl({ name: 'packet', strength: 'default', run: plan }),
        contribute(SwarmStart).impl({ name: 'swarm', strength: 'default', run: start }),
        contribute(SwarmLand).impl({ name: 'swarm', strength: 'default', run: land }),
        contribute(SwarmStatusQuery).impl({ name: 'swarm', strength: 'default', run: status }),
        // The one gate this plugin opens on what landed is a human's, whatever the reviews mode is: a swarm lands a whole
        // packet, and the seam is `reviews.open`, not a second review system. Only the swarm's own review call is raised.
        whenLoaded(
          contribute(reviewsMode).finalize({
            name: 'swarm-landing',
            map: (output, input) =>
              output.mode !== 'off' || input.agent !== 'swarm' || input.startedBy.id !== 'service:swarm'
                ? Effect.succeed(output)
                : Effect.succeed({ mode: 'human' as const }),
          }),
        ),
        ...runKind({
          kind: SwarmRun.kind,
          description:
            'One swarm: its tasks fanned out once, each in its own thread and workspace, each journaled as a child run of this run and awaited here. Starts nothing else and lands nothing.',
          startOperation: SwarmStart.id,
          input: SwarmRun.input,
          output: SwarmRun.output,
          run: input => SwarmRun.run(stagger, input),
        }),
        firstModelResponse(stagger),
        whenLoaded(exposures),
      ]
    }),
  })
