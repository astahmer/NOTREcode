import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { runsCancel, runsGet } from '@notrecode/runs'
import { type Migration, migrate } from '@notrecode/storage'
import { type ChildSpec, FanoutStepFailed, firstModelResponse, makeStagger, type StartChildrenOptions, startChildren } from '@notrecode/fanout'
import { threadsGet } from '@notrecode/threads/contracts'
import { Clock, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { comparisonNote, rank } from './compare.ts'
import {
  type BestOfBatch,
  BestOfCandidate,
  type BestOfCandidateInput,
  type BestOfComparison,
  type BestOfDiscard,
  type BestOfEvidence,
  BestOfNotFound,
  BestOfOptions,
  BestOfRefused,
  BestOfStorageFailure,
  bestofCancel,
  bestofCompare,
  bestofDiscard,
  bestofGet,
  bestofList,
  bestofStart,
  operations,
} from './contracts.ts'
import { diffstatOf } from './diffstat.ts'
import { exposures } from './exposures.ts'
import { bestOfPanel } from './ui-metadata.ts'
import { RunStates } from '@notrecode/runs/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** The states in which nothing drives a run any more: a batch holding only these is settled, not open. */

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-best-of',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE best_of_batches (
          id TEXT PRIMARY KEY,
          thread TEXT NOT NULL,
          project TEXT NOT NULL,
          task TEXT NOT NULL,
          base TEXT,
          created_at INTEGER NOT NULL,
          cancelled_at INTEGER
        )`,
        Effect.andThen(
          sql`CREATE INDEX best_of_batches_thread ON best_of_batches (thread, created_at)`,
          Effect.andThen(
            sql`CREATE TABLE best_of_candidates (
              batch TEXT NOT NULL,
              idx INTEGER NOT NULL,
              label TEXT NOT NULL,
              thread TEXT NOT NULL,
              run_id TEXT NOT NULL,
              agent TEXT,
              model TEXT,
              workspace TEXT,
              base TEXT,
              created_at INTEGER NOT NULL,
              PRIMARY KEY (batch, idx)
            )`,
            sql`CREATE INDEX best_of_candidates_run ON best_of_candidates (run_id)`,
          ),
        ),
      ),
    ),
  },
]

const BatchRow = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  project: Schema.String,
  task: Schema.String,
  base: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  cancelled_at: Schema.NullOr(Schema.Number),
})
type BatchRow = typeof BatchRow.Type

const CandidateRow = Schema.Struct({
  batch: Schema.String,
  idx: Schema.Number,
  label: Schema.String,
  thread: Schema.String,
  run_id: Schema.String,
  agent: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  workspace: Schema.NullOr(Schema.String),
  base: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
})
type CandidateRow = typeof CandidateRow.Type

const decodeBatches = Schema.decodeUnknownEffect(Schema.Array(BatchRow))
const decodeCandidates = Schema.decodeUnknownEffect(Schema.Array(CandidateRow))
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))

const TurnInput = Schema.Struct({ agent: Schema.String, model: Schema.String })
const decodeTurnInput = Schema.decodeUnknownOption(TurnInput)
const DiffOutput = Schema.Struct({ patch: Schema.String, truncated: Schema.Boolean })
const decodeDiff = Schema.decodeUnknownOption(DiffOutput)
const ChecksOutput = Schema.Struct({ done: Schema.Boolean, freshness: Schema.String, reason: Schema.String })
const decodeChecks = Schema.decodeUnknownOption(ChecksOutput)
const UsageGroup = Schema.Struct({
  key: Schema.NullOr(Schema.String),
  calls: Schema.Number,
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  cachedTokens: Schema.Number,
  costMicros: Schema.Number,
  estimatedCalls: Schema.Number,
})
const UsageOutput = Schema.Struct({ groups: Schema.Array(UsageGroup) })
const decodeUsage = Schema.decodeUnknownOption(UsageOutput)
const Signalled = Schema.Struct({ recorded: Schema.Boolean, run: Schema.Struct({ runId: Schema.String, state: Schema.String }) })
const decodeSignalledOption = Schema.decodeUnknownOption(Signalled)
const decodeSignalled = (value: unknown): string | undefined =>
  Option.getOrUndefined(Option.map(decodeSignalledOption(value), signalled => signalled.run.state))

const InnerFailure = Schema.Struct({ _tag: Schema.String, message: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) })
const decodeInner = Schema.decodeUnknownOption(InnerFailure)

const storage =
  (what: string) =>
  (cause: unknown): BestOfStorageFailure =>
    new BestOfStorageFailure({ message: `${what}: ${String(cause)}`, hint: 'Check the installation database, then retry.' })

type MutableChildSpec = { -readonly [Key in keyof ChildSpec]: ChildSpec[Key] }
type MutableStartOptions = { -readonly [Key in keyof StartChildrenOptions]: StartChildrenOptions[Key] }

/** A by-id call fails with `OperationFailed` wrapping the operation's own error: name that one, and its recovery. */
const describeFailure = (
  what: string,
  error: { readonly _tag: string; readonly error?: unknown; readonly hint?: unknown },
  fallbackHint: string,
): BestOfRefused => {
  const inner = decodeInner(error.error)
  const detail = Option.isSome(inner) ? `${inner.value._tag}${inner.value.message === undefined ? '' : `: ${inner.value.message}`}` : error._tag
  const hint = Option.isSome(inner) && inner.value.hint !== undefined ? inner.value.hint : typeof error.hint === 'string' ? error.hint : fallbackHint
  return new BestOfRefused({ message: `${what} failed: ${detail}`, hint })
}

const toCandidate = (row: CandidateRow): BestOfCandidate => ({
  batch: row.batch,
  index: row.idx,
  label: row.label,
  threadId: row.thread,
  runId: row.run_id,
  agent: row.agent,
  model: row.model,
  workspace: row.workspace,
  base: row.base,
  createdAt: row.created_at,
})

const toBatch = (row: BatchRow, candidates: ReadonlyArray<CandidateRow>): BestOfBatch => ({
  id: row.id,
  threadId: row.thread,
  project: row.project,
  task: row.task,
  base: row.base,
  createdAt: row.created_at,
  cancelledAt: row.cancelled_at,
  candidates: candidates.map(toCandidate),
})

/**
 * Best-of-N: one task, N attempts, each in its own thread and JJ workspace branched from one base, compared on the
 * evidence they leave (diffstat, checks, cost, tokens). The harness ranks and a person decides; nothing here merges,
 * lands or deletes on its own, and discarding a loser goes through `workspaces.remove` without `force`, so a workspace
 * still holding an unkept change is refused with the plugin's own recovery.
 */
export const bestOfPlugin = (options: BestOfOptions = {}) =>
  definePlugin({
    id: 'best-of',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'best-of', migrations })
      const sql = yield* SqlClient.SqlClient
      const maxCandidates = options.maxCandidates ?? 4
      const maxOpenPerThread = options.maxOpenPerThread ?? 1
      const stagger = yield* makeStagger(options.stagger)
      const maxPatchBytes = options.maxPatchBytes ?? 60_000

      const candidatesOf = (batch: string) =>
        Effect.flatMap(sql`SELECT * FROM best_of_candidates WHERE batch = ${batch} ORDER BY idx`, decodeCandidates).pipe(
          Effect.mapError(storage('read candidates')),
        )

      const batchesOf = (thread: string) =>
        Effect.flatMap(sql`SELECT * FROM best_of_batches WHERE thread = ${thread} ORDER BY created_at DESC LIMIT 20`, decodeBatches).pipe(
          Effect.mapError(storage('read batches')),
        )

      /**
       * What a batch id, or the unique prefix a person copies out of `notre best-of list`, names. The list prints the first
       * eight characters, so every read accepts them back.
       */
      const resolveBatch = (raw: string) =>
        Effect.gen(function* () {
          const resolution = yield* resolveIdPrefix({
            raw,
            candidates: prefix =>
              Effect.flatMap(sql`SELECT id FROM best_of_batches WHERE id >= ${prefix} AND id < ${`${prefix}\uffff`}`, decodeIds).pipe(
                Effect.mapError(storage('read batch')),
                Effect.map(rows => rows.map(row => row.id)),
              ),
          })
          if (resolution._tag === 'Found') return resolution.id
          return yield* new BestOfNotFound({
            batch: raw,
            hint:
              resolution._tag === 'TooShort'
                ? 'Pass at least eight characters of the batch id, as `notre best-of list` prints it.'
                : resolution._tag === 'Ambiguous'
                  ? `That prefix names ${resolution.candidates.length} batches: pass more of the id (notre best-of list prints each).`
                  : 'List this thread’s batches with `notre best-of list`, or start one with `notre best-of start`.',
          })
        })

      const batchOf = (given: string): Effect.Effect<BestOfBatch, BestOfNotFound | BestOfStorageFailure> =>
        Effect.gen(function* () {
          const id = yield* resolveBatch(given)
          const rows = yield* Effect.flatMap(sql`SELECT * FROM best_of_batches WHERE id = ${id}`, decodeBatches).pipe(Effect.mapError(storage('read batch')))
          const row = rows[0]
          if (row === undefined)
            return yield* new BestOfNotFound({
              batch: given,
              hint: 'List this thread’s batches with `notre best-of list`, or start one with `notre best-of start`.',
            })

          return toBatch(row, yield* candidatesOf(id))
        })

      /** The calling turn's agent and model: an agent's tool call carries its run id as the correlation id. */
      const callerTurn = Effect.gen(function* () {
        const kernel = yield* Kernel
        const invocation = yield* CurrentInvocation
        const run = yield* Effect.option(kernel.invoke(runsGet, { runId: invocation.correlationId }))

        return Option.flatMap(run, detail => (detail.kind === 'agent.turn' ? decodeTurnInput(detail.input) : Option.none()))
      })

      const stateOf = (runId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* Effect.option(kernel.invoke(runsGet, { runId }))

          return Option.match(run, { onNone: () => 'unknown', onSome: detail => detail.state })
        })

      /** Batches of a thread that still have a run moving: an open batch is one attempt away from spending tokens. */
      const openCount = (thread: string) =>
        Effect.gen(function* () {
          const rows = (yield* batchesOf(thread)).filter(row => row.cancelled_at === null)
          const flags = yield* Effect.forEach(
            rows,
            row =>
              Effect.gen(function* () {
                const candidates = yield* candidatesOf(row.id)
                const states = yield* Effect.forEach(candidates, candidate => stateOf(candidate.run_id), { concurrency: 4 })

                return states.length === 0 || states.some(state => !RunStates.isTerminal(state))
              }),
            { concurrency: 2 },
          )

          return flags.filter(Boolean).length
        })

      const start = (input: typeof bestofStart.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const parentId = input.threadId ?? invocation.scope.thread
          if (parentId === undefined)
            return yield* new BestOfRefused({ message: 'bestof.start needs a coordinator thread', hint: 'Pass threadId, or call it from an agent turn.' })
          const parent = yield* kernel
            .invoke(threadsGet, { thread: parentId })
            .pipe(Effect.mapError(error => describeFailure('threads.get', error, 'Create the thread first with `notre threads create`.')))
          const project = input.project ?? parent.project
          const projectPath = project ?? undefined
          const isolated = (input.workspace ?? 'isolated') === 'isolated'
          if (isolated && projectPath === undefined)
            return yield* new BestOfRefused({
              message: `coordinator thread ${parentId} has no project, so there is no repository to branch N workspaces from`,
              hint: 'Pass project with an absolute repository path, or pass workspace: "shared".',
            })
          const candidates: ReadonlyArray<BestOfCandidateInput> = input.candidates ?? Array.from({ length: input.count ?? 2 }, () => ({}))
          if (candidates.length > maxCandidates)
            return yield* new BestOfRefused({
              message: `${candidates.length} attempts exceed the limit of ${maxCandidates} per batch`,
              hint: 'Start fewer attempts, or raise plugins.builtin.best-of.config.maxCandidates (at most 8).',
            })
          const open = yield* openCount(parentId)
          if (open >= maxOpenPerThread)
            return yield* new BestOfRefused({
              message: `thread ${parentId} already has ${TextKit.plural({ count: open, one: 'open batch', many: 'open batches' })}`,
              hint: 'Cancel it with `notre best-of cancel <batch>` (bestof.cancel), then start this one.',
            })
          const turn = yield* callerTurn
          const agent = input.agent ?? Option.getOrUndefined(Option.map(turn, value => value.agent))
          const model = input.model ?? Option.getOrUndefined(Option.map(turn, value => value.model))
          const batchId = WallClock.randomId()
          const at = yield* Clock.currentTimeMillis
          const title = input.title ?? parent.title.slice(0, 80)
          const childRows: Array<CandidateRow> = []

          // The one child-start loop (`@notrecode/fanout`): a thread, a workspace off the recorded base, the task message
          // and its turn, spaced on the previous attempt's first model response. The batch's own rows ride the hook, so
          // a start that fails half-way leaves neither a thread nor a row behind.
          const children: ReadonlyArray<ChildSpec> = candidates.map(attempt => {
            const child: MutableChildSpec = { title, text: input.task }
            if (attempt.agent !== undefined) child.agent = attempt.agent
            if (attempt.model !== undefined) child.model = attempt.model
            return child
          })
          const options: MutableStartOptions = { children, isolated, stagger, suffixNoun: 'candidate' }
          if (project !== null) options.project = project
          if (input.base !== undefined) options.base = input.base
          if (agent !== undefined) options.callerAgent = agent
          yield* startChildren({
            ...options,
            onSpawned: child =>
              Effect.gen(function* () {
                const attempt = candidates[child.index] ?? {}
                const row: CandidateRow = {
                  batch: batchId,
                  idx: child.index,
                  label: attempt.label ?? `candidate ${child.index + 1}`,
                  thread: child.threadId,
                  run_id: child.runId,
                  agent: attempt.agent ?? agent ?? null,
                  model: attempt.model ?? model ?? null,
                  workspace: child.workspace,
                  base: child.base,
                  created_at: at,
                }
                yield* sql`INSERT INTO best_of_candidates (batch, idx, label, thread, run_id, agent, model, workspace, base, created_at)
                  VALUES (${row.batch}, ${row.idx}, ${row.label}, ${row.thread}, ${row.run_id}, ${row.agent}, ${row.model}, ${row.workspace}, ${row.base}, ${row.created_at})`.pipe(
                  Effect.mapError(
                    error =>
                      new FanoutStepFailed({
                        step: 'record candidate',
                        message: error.message,
                        hint: 'Check the installation database, then start the batch again.',
                      }),
                  ),
                )
                if (child.index === 0)
                  yield* sql`INSERT INTO best_of_batches (id, thread, project, task, base, created_at)
                    VALUES (${batchId}, ${parentId}, ${project ?? ''}, ${input.task}, ${child.base}, ${at})`.pipe(
                    Effect.mapError(
                      error =>
                        new FanoutStepFailed({
                          step: 'record batch',
                          message: error.message,
                          hint: 'Check the installation database, then start the batch again.',
                        }),
                    ),
                  )
                childRows.push(row)
              }),
            onAbort: () =>
              Effect.ignore(
                Effect.andThen(sql`DELETE FROM best_of_candidates WHERE batch = ${batchId}`, sql`DELETE FROM best_of_batches WHERE id = ${batchId}`),
              ),
          }).pipe(Effect.mapError(error => new BestOfRefused({ message: error.message, hint: error.hint })))
          const batch = yield* batchOf(batchId)

          return {
            batch,
            note:
              `${TextKit.plural({ count: childRows.length, one: 'attempt' })} started` +
              `${isolated ? ', each in its own workspace branched from the same base' : ' in the coordinator’s workspace'}. ` +
              'Read the evidence with best-of.compare; nothing is merged, you pick.',
          }
        }).pipe(Effect.withSpan('bestof start', { attributes: { candidates: input.candidates?.length ?? input.count ?? 2 } }))

      const get = (input: typeof bestofGet.input.Type) => batchOf(input.batch)

      const list = (input: typeof bestofList.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const thread = input.threadId ?? invocation.scope.thread
          if (thread === undefined) return []
          const rows = yield* batchesOf(thread)
          return yield* Effect.forEach(rows, row => Effect.map(candidatesOf(row.id), candidates => toBatch(row, candidates)))
        })

      /** Every attempt's evidence, side by side; each read degrades to `null` when its plugin is not loaded. */
      const evidenceOf = (candidate: BestOfCandidate) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [run, diff, checks, usage] = yield* Effect.all(
            [
              Effect.option(kernel.invoke(runsGet, { runId: candidate.runId })),
              Effect.option(kernel.invokeEncoded('workspaces.diff', { thread: candidate.threadId, maxBytes: maxPatchBytes })),
              Effect.option(kernel.invokeEncoded('checks.done', { threadId: candidate.threadId })),
              Effect.option(kernel.invokeEncoded('usage.report', { groupBy: 'thread', thread: candidate.threadId })),
            ],
            { concurrency: 3 },
          )

          const patch = Option.flatMap(diff, decodeDiff)
          const group = Option.flatMap(usage, decoded =>
            Option.flatMap(decodeUsage(decoded), parsed =>
              Option.fromUndefinedOr(parsed.groups.find(entry => entry.key === candidate.threadId) ?? parsed.groups[0]),
            ),
          )
          const evidence: BestOfEvidence = {
            ...candidate,
            state: Option.match(run, { onNone: () => 'unknown', onSome: detail => detail.state }),
            reason: Option.getOrNull(Option.map(run, detail => detail.reason)),
            diffstat: Option.getOrNull(
              Option.map(patch, value => {
                const stat = diffstatOf(value.patch, value.truncated)
                return { files: [...stat.files], added: stat.added, removed: stat.removed, truncated: stat.truncated }
              }),
            ),
            checks: Option.getOrNull(
              Option.map(Option.flatMap(checks, decodeChecks), value => ({ done: value.done, freshness: value.freshness, reason: value.reason })),
            ),
            usage: Option.getOrNull(
              Option.map(group, value => ({
                calls: value.calls,
                inputTokens: value.inputTokens,
                outputTokens: value.outputTokens,
                cachedTokens: value.cachedTokens,
                costMicros: value.costMicros,
                estimatedCalls: value.estimatedCalls,
              })),
            ),
          }
          return evidence
        })

      const compare = (input: typeof bestofCompare.input.Type) =>
        Effect.gen(function* () {
          const batch = yield* batchOf(input.batch)
          const candidates = yield* Effect.forEach(batch.candidates, evidenceOf, { concurrency: 2 })

          const ranked = rank(candidates)
          const comparison: BestOfComparison = {
            batch,
            candidates,
            ranking: [...ranked.ranking],
            recommended: ranked.recommended,
            note: comparisonNote(candidates, ranked.recommended),
          }
          return comparison
        })

      const cancel = (input: typeof bestofCancel.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const batch = yield* batchOf(input.batch)
          const outcomes = yield* Effect.forEach(
            batch.candidates,
            candidate =>
              Effect.map(
                Effect.option(
                  kernel.invoke(runsCancel, input.reason === undefined ? { runId: candidate.runId } : { runId: candidate.runId, reason: input.reason }),
                ),
                done => (Option.isSome(done) && decodeSignalled(done.value) === 'cancelled' ? candidate.runId : undefined),
              ),
            { concurrency: 2 },
          )
          const at = yield* Clock.currentTimeMillis
          yield* sql`UPDATE best_of_batches SET cancelled_at = ${at} WHERE id = ${batch.id}`.pipe(Effect.mapError(storage('record cancellation')))

          return { batch: yield* batchOf(batch.id), cancelled: outcomes.filter((id): id is string => id !== undefined) }
        })

      const discard = (input: typeof bestofDiscard.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const comparison = yield* compare({ batch: input.batch })
          const keep = input.keep ?? (comparison.recommended === null ? [] : [comparison.recommended])
          // An explicit keep names candidate rows or nothing: an index the batch does not have would otherwise be
          // "kept" while covering no attempt, and every attempt would be derived as a loser and removed.
          if (input.keep !== undefined) {
            const indices = comparison.candidates.map(candidate => candidate.index)
            const unknown = input.keep.filter(index => !indices.includes(index))
            if (unknown.length > 0)
              return yield* new BestOfRefused({
                message: `keep names ${unknown.length === 1 ? 'attempt' : 'attempts'} this batch does not have: ${unknown.join(', ')} (${
                  indices.length === 0 ? 'it has none' : `its attempts are ${indices.join(', ')}`
                })`,
                hint: 'Read the attempt indices with `notre best-of compare <batch>` (best-of.compare), then pass them again.',
              })
          }
          if (comparison.candidates.length > 0 && keep.length === 0)
            return yield* new BestOfRefused({
              message: 'nothing is kept, so every attempt would be discarded',
              hint: 'Name the attempt to keep with keep: [<index>] (best-of.compare ranks them), or start over.',
            })
          const losers = comparison.candidates.filter(candidate => !keep.includes(candidate.index))
          const discarded = yield* Effect.forEach(
            losers,
            candidate =>
              Effect.gen(function* () {
                const workspace = candidate.workspace
                if (workspace === null)
                  return {
                    index: candidate.index,
                    threadId: candidate.threadId,
                    workspace: '',
                    removed: false,
                    reason: 'shared workspace: this attempt has no workspace of its own to remove',
                  } satisfies BestOfDiscard
                // Without `force`: a workspace still holding an unkept change is refused by the workspace plugin, and
                // that refusal is the answer here too.
                const outcome = yield* Effect.match(
                  // `wait`: the removal is a run of its own, and this line answers whether the folder is gone, so it stays until it says.
                  kernel.invokeEncoded(
                    'workspaces.remove',
                    input.force === true
                      ? { thread: candidate.threadId, confirm: true, force: true, wait: true }
                      : { thread: candidate.threadId, confirm: true, wait: true },
                  ),
                  { onFailure: error => ({ removed: false as const, error }), onSuccess: () => ({ removed: true as const, error: undefined }) },
                )

                if (outcome.removed)
                  return { index: candidate.index, threadId: candidate.threadId, workspace, removed: true, reason: null } satisfies BestOfDiscard
                // A refusal without its recovery is a dead end: the reason carries the message and the hint together.
                const refused =
                  outcome.error === undefined
                    ? undefined
                    : describeFailure(
                        'workspaces.remove',
                        outcome.error,
                        'Keep this attempt with `notre best-of discard <batch> --keep <index>`, or land its change with `notre landing enqueue <thread>` first.',
                      )
                return {
                  index: candidate.index,
                  threadId: candidate.threadId,
                  workspace,
                  removed: false,
                  reason:
                    refused === undefined
                      ? 'the workspace could not be removed: retry with `notre best-of discard <batch> --keep <index>`, or remove it with `notre workspaces remove --force`.'
                      : `${refused.message}. ${refused.hint}`,
                } satisfies BestOfDiscard
              }),
            { concurrency: 1 },
          )

          return { batch: comparison.batch.id, discarded, kept: [...keep] }
        })

      return [
        contribute(bestofStart).impl({ name: 'best-of', run: start }),
        contribute(bestofGet).impl({ name: 'best-of', run: get }),
        contribute(bestofList).impl({ name: 'best-of', run: list }),
        contribute(bestofCompare).impl({ name: 'best-of', run: compare }),
        contribute(bestofCancel).impl({ name: 'best-of', run: cancel }),
        contribute(bestofDiscard).impl({ name: 'best-of', run: discard }),
        firstModelResponse(stagger),
        whenLoaded(exposures),
        // Its panel: selected by id, not through `@notrecode/docklayout/contracts`, so a kernel without the layout plugin
        // keeps this entry and best-of never depends on the layout package.
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-best-of',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) =>
              Effect.succeed(input.slot === undefined ? [...entries, bestOfPanel] : entries),
          }),
        }),
      ]
    }),
  })
