import { Host } from '@notrecode/host'
import { Reveal } from '@notrecode/host/reveal'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, localParticipant, Participants, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { ChildProcessSpawner } from 'effect/process'
import { Config, Clock, Duration, Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'
import {
  type ActionResult,
  type KindReport,
  type KindState,
  type Leftover,
  type LeftoverAction,
  leftoverFailure,
  LeftoverFailure,
  type LeftoverOwner,
  leftoversAbandon,
  leftoversAbandonWork,
  leftoversDeclare,
  leftoversDetail,
  leftoversDisown,
  leftoversInspect,
  leftoversKnown,
  leftoversLastCleanup,
  leftoversLand,
  leftoversLandWork,
  leftoversList,
  leftoversOwn,
  leftoversOwnerGone,
  leftoversPreview,
  leftoversReap,
  leftoversRelease,
  leftoversReleaseCheck,
  leftoversRemove,
  leftoversOpenSaved,
  leftoversKeepCopy,
  leftoversScan,
  leftoversUndeclare,
  isReleasedThroughOwner,
  leftoverKinds,
  type Outcome,
  type OverBudget,
  type OwnerState,
} from './contracts.ts'
import { Actions, refusedToAgent } from './actions.ts'
import { leftoversExposureEntries } from './exposures.ts'
import { branchReleaser, remotesOverBudget } from './branch-release.ts'
import { makeKnownLooks } from './known.ts'
import { LastCleanups } from './last-cleanup.ts'
import { OwnedOrder, ownedReap, ownedScan } from './owned.ts'
import { ownerOf } from './owner.ts'
import { makeOwners, type Owners } from './owners.ts'
import { leftoversPanel, leftoversSettingsSection, leftoversStatusItem, threadCleanupCard } from './ui-metadata.ts'
import { CleanupPlan } from './plan.ts'
import { Reasons } from './reason.ts'
import { CleanupSteps } from './steps.ts'
import { SavedFiles } from './saved.ts'

export interface LeftoversOptions {
  /** The kinds to fan out over. Default: every kind this installation can list. */
  readonly kinds?: ReadonlyArray<string>
  /** Grace period: a leftover younger than this many days is left alone. Default 7. */
  readonly olderThanDays?: number
  /** Answer the last scan while it is younger than `autoScanIntervalMinutes`. Default off. */
  readonly autoScan?: boolean
  /** How long a scan stays fresh with `autoScan` on, and how often `autoReap` sweeps. Default 60. */
  readonly autoScanIntervalMinutes?: number
  /**
   * Every `autoScanIntervalMinutes`, remove the thread workspaces a removal receipt says would go, without force:
   * one holding unlanded work, ignored files or a live session stays, and so does any workspace no thread owns. Default off.
   */
  readonly autoReap?: boolean
  /**
   * With `autoReap` on, a scratch home or an artifact whose thread was archived or purged at least this many days ago is
   * removed too: never a pinned or held artifact, nor anything of an open or unreadable thread. Default 7.
   */
  readonly autoReapAfterDays?: number
  /** With `autoReap` on, how long a start is left alone before a sweep that is due. Default 5 minutes, at most the interval. */
  readonly autoReapStartDelay?: Duration.Input
  /** How many branches a remote the ledger names a branch on may hold before `leftovers.list` warns. Default 50. */
  readonly branchBudget?: number
  /**
   * Installation home the ownership ledger lives under (`<home>/leftovers/owners.json`). Default `NOTRECODE_HOME`, else
   * `$HOME/.notrecode`, the same rule `packages/runtime` and the processes supervisor resolve.
   */
  readonly home?: string
  /** The trunk a declared bookmark or remote branch must be on before its release deletes it. Default `main`. */
  readonly trunk?: string
  /** How long one clean-up step may take before it counts as failed. Default 2 minutes. */
  readonly stepTimeout?: Duration.Input
}

/** One kind's scan result: its report plus what it listed. */
type KindBucket = KindReport & { readonly items: ReadonlyArray<Leftover> }

/** What every scan narrows by: the grace period, a project, and the thread whose cleanup is being planned. */
type Criteria = { readonly olderThanDays: number; readonly project: string | null; readonly thread: string | null }

/** What a gate leaves for the write: the ids it may act on, the ids it refuses in words, and the ones no longer listed. */
interface Gated {
  readonly ready: ReadonlyMap<string, string>
  readonly refused: ReadonlyMap<string, string>
  readonly skipped: ReadonlyArray<readonly [string, string]>
}

const defaultOlderThanDays = 7
const defaultAutoReapAfterDays = 7
const defaultBranchBudget = 20
const dayMillis = 86_400_000

/**
 * Why a thread's declaration may not carry removal proof: a pid or a folder an agent names would let a later removal
 * signal a process group or delete a tree nobody allocated. A declared process is listed but blocked (a person stops it);
 * a declared folder is a `tmp` folder below a `.tmp/` segment, with its marker directly inside it. A ref's `path` is
 * only the repository it lives in: its release deletes nothing but that ref, and only once it is proven on the trunk.
 */
const declarationRefusal = (path: Path.Path, input: typeof leftoversDeclare.input.Type): string | undefined => {
  if (input.pid != null || input.command != null || input.processGroup != null) return 'a declaration cannot carry a pid, command or process group'
  if (input.kind === 'step' && input.step == null) return 'a step needs `step: { operation, input }`, the tool call to make'
  if (input.kind !== 'step' && input.step != null) return `only a step carries a tool call, not a ${input.kind}`
  if (input.path == null && input.marker == null) return undefined
  if (input.kind === 'bookmark' || input.kind === 'remote-branch')
    return input.marker == null ? undefined : `a ${input.kind} takes its repository as path, and no marker`
  if (input.kind !== 'tmp') return `only a tmp folder can be declared with a path, not a ${input.kind}`
  if (input.path == null || input.marker == null) return 'a tmp folder needs both its path and its marker file'
  const root = path.resolve(input.path)
  if (path.dirname(path.resolve(input.marker)) !== root) return `its marker ${input.marker} must sit directly inside ${root}`
  if (!root.split(path.sep).slice(0, -1).includes('.tmp')) return `${root} is not inside a .tmp/ folder`
  return undefined
}

/** The order a thread's clean-up takes the kinds in; one not named goes with what still runs. */
const phaseOfKind = new Map([
  ['trigger', 0],
  ['owned', 1],
  ['workspace', 3],
  ['jj-workspace', 3],
])

const phasesOf = (groups: ReadonlyArray<readonly [string, ReadonlyArray<string>]>) =>
  [0, 1, 2, 3].map(phase => groups.filter(([kind]) => (phaseOfKind.get(kind) ?? 2) === phase))

/**
 * The kinds an unattended sweep may remove: their owner refuses unlanded work itself, so no force is ever needed. A
 * `jj-workspace` is not one: no thread record says who made it or that they are done (a land queue's checkout looks the
 * same as a forgotten one), so it is listed and only a person's removal takes it.
 */
const managedKinds = ['node-compile', 'cli-commands', 'keeper-spool', 'keeper-log', 'claude-transcript', 'serve-log']
const autoReapKinds: ReadonlyArray<string> = ['workspace', ...managedKinds]

/**
 * The kinds an unattended sweep removes only once their thread was archived `autoReapAfterDays` ago: an artifact (its
 * owner never lists a pinned or held one) and, among `owned` records, a scratch home.
 */
const threadBoundReapKinds: ReadonlyArray<string> = ['owned', 'artifact']

/** Whether a thread-bound row is one the sweep may take at all: every artifact, and only the scratch homes of the ledger. */
const isThreadBoundReapable = (item: Leftover): boolean => item.kind === 'artifact' || item.id.startsWith('owned:scratch/')

/** `NOTRECODE_HOME`, else `$HOME/.notrecode`: where the ownership ledger of this installation lives. */
const resolveHome = Effect.fn('leftovers resolve home')(function* (configured: string | undefined) {
  if (configured !== undefined) return configured
  const explicit = yield* Config.option(Config.String('NOTRECODE_HOME'))
  if (Option.isSome(explicit)) return explicit.value
  const userHome = yield* Config.option(Config.String('HOME'))

  return Option.isSome(userHome) ? `${userHome.value}/.notrecode` : undefined
})

/** The titles `threads.get` answers, for the panel's heading. */
const ThreadTitles = Schema.Struct({ threads: Schema.Array(Schema.Struct({ title: Schema.String })) })
const decodeTitles = Schema.decodeUnknownOption(ThreadTitles)

/**
 * Leftover state as one preview and one removal: `leftovers.list` fans out over the configured kinds, and
 * `leftovers.remove` groups ids by kind and reaps each kind through the owner's own operations, so nothing here signals a
 * pid or deletes a folder unless the record proves what it owns. Each owner (processes, workspace, runs, artifacts)
 * contributes an impl of the two halves matched on its kind key; a kind with no owner is reported `unavailable` and
 * hides no other kind.
 *
 * This plugin also owns the ownership ledger: every starter records what it leaves running under the thread, run, test or
 * person that owns it (`leftovers.own`), and the `owned` kind lists those whose owner is gone. Removal of one of those
 * takes the proof the record carries: a command line that still matches, or a marker file inside the folder.
 *
 * Its exposure binds to `tools.exposed` through `whenLoaded`, so a kernel without the mcp plugin skips it. Its Settings
 * section is plain data (`ui-metadata.ts`) and `contributeUi` selects `ui.contributions` by id, so a kernel without the
 * layout plugin keeps the entry here instead of closing the cycle through `@notrecode/docklayout`.
 */
export const leftoversPlugin = (options: LeftoversOptions = {}) =>
  definePlugin({
    id: 'leftovers',
    version: '0.1.0',
    operations: [
      leftoversScan,
      leftoversReap,
      leftoversDetail,
      leftoversReleaseCheck,
      leftoversRelease,
      leftoversList,
      leftoversPreview,
      leftoversInspect,
      leftoversKnown,
      leftoversLastCleanup,
      leftoversLand,
      leftoversAbandon,
      leftoversKeepCopy,
      leftoversOpenSaved,
      leftoversRemove,
      leftoversOwn,
      leftoversDeclare,
      leftoversDisown,
      leftoversUndeclare,
      leftoversOwnerGone,
      leftoversLandWork,
      leftoversAbandonWork,
    ],
    setup: Effect.gen(function* () {
      const configured = [...new Set(options.kinds ?? leftoverKinds)]
      const threshold = options.olderThanDays ?? defaultOlderThanDays
      const home = yield* resolveHome(options.home)
      const userHome = Option.getOrUndefined(yield* Config.option(Config.String('HOME')))
      // An operation implementation may only reach `Kernel`, so every other service is resolved once, here.
      const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
      const path = yield* Effect.serviceOption(Path.Path)
      const host = yield* Effect.serviceOption(Host)
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)

      /** Where the last finished sweep is kept. */
      const lastCleanup = Effect.gen(function* () {
        if (home === undefined || Option.isNone(fs) || Option.isNone(path))
          return yield* new LeftoverFailure({
            message: 'this installation has no home folder, so nothing says when the automatic clean-up last ran',
            hint: 'Set NOTRECODE_HOME to the folder notrecode keeps its data in, then restart the server.',
          })

        return { fs: fs.value, path: path.value, home }
      })

      const owners = Effect.gen(function* () {
        if (home === undefined)
          return yield* new LeftoverFailure({
            message: 'neither NOTRECODE_HOME nor HOME is set, so the ownership ledger has no home',
            hint: 'Pass `home` to leftoversPlugin, or set NOTRECODE_HOME to the folder notrecode keeps its data in.',
          })
        if (Option.isNone(fs) || Option.isNone(path))
          return yield* new LeftoverFailure({
            message: 'the ownership ledger needs a filesystem',
            hint: 'Provide NodeServices.layer (or another FileSystem and Path layer) to the kernel, then reload the leftovers plugin.',
          })

        return makeOwners({ fs: fs.value, path: path.value, home })
      })

      const criteriaOf = (input: {
        readonly olderThanDays?: number | undefined
        readonly project?: string | undefined
        readonly thread?: string | undefined
      }): Criteria => ({
        olderThanDays: input.olderThanDays ?? threshold,
        project: input.project ?? null,
        thread: input.thread ?? null,
      })

      /** The criteria as an operation input carries them: a null project or thread is left out, never encoded. */
      const wire = (criteria: Criteria) => ({
        olderThanDays: criteria.olderThanDays,
        ...(criteria.project === null ? {} : { project: criteria.project }),
        ...(criteria.thread === null ? {} : { thread: criteria.thread }),
      })

      /** One kind's scan: a missing owner or a failed scan is a report, never a failed preview. */
      const readKind = (kind: string, criteria: Criteria) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          return yield* kernel.invoke(leftoversScan, { kind, ...criteria }).pipe(
            Effect.map((items): KindBucket => ({ kind, state: 'ok', count: items.length, message: null, items })),
            Effect.catchTag('ResolutionError', (error): Effect.Effect<KindBucket> =>
              Effect.succeed({
                kind,
                state: (error.kind === 'MissingImpl' ? 'unavailable' : 'failed') satisfies KindState,
                count: 0,
                message: error.kind === 'MissingImpl' ? `Enable the plugin that owns ${kind} leftovers, or drop it from leftovers.kinds.` : error.message,
                items: [],
              }),
            ),
            Effect.catch((error): Effect.Effect<KindBucket> =>
              Effect.succeed({
                kind,
                state: 'failed' satisfies KindState,
                count: 0,
                message: `Reading ${kind} leftovers failed: ${leftoverFailure(error).message}`,
                items: [],
              }),
            ),
          )
        })

      /**
       * Whether the owner a record names is gone, asked of the seam in one place: an owner nobody answers stays `false`,
       * because a doubt must never read as an orphan.
       */
      const judgeOwner = (item: Leftover) =>
        Effect.gen(function* () {
          if (item.owner === null) return { ...item, ownerGone: false }
          const kernel = yield* Kernel
          const state = yield* kernel
            .invoke(leftoversOwnerGone, item.owner)
            .pipe(Effect.catch((): Effect.Effect<OwnerState> => Effect.succeed({ state: 'unknown', reason: 'the owner could not be resolved', since: null })))

          return { ...item, ownerGone: state.state === 'gone' }
        })

      /**
       * The rows of one thread, whose owner is that thread for all of them: asked once. While it is open (or cannot be
       * read) each is blocked for that reason alone, and what would block it afterwards moves to `keptAfter`.
       */
      const judgeThread = (items: ReadonlyArray<Leftover>, thread: string) =>
        Effect.gen(function* () {
          if (items.length === 0) return []
          const kernel = yield* Kernel
          const state = yield* kernel
            .invoke(leftoversOwnerGone, { thread, by: null, test: false, pid: null, since: 0 })
            .pipe(Effect.catch((): Effect.Effect<OwnerState> => Effect.succeed({ state: 'unknown', reason: 'the owner could not be resolved', since: null })))
          if (state.state === 'gone') return items.map((item): Leftover => ({ ...item, ownerGone: true }))
          const blocker = `Thread ${thread} is not gone (${state.reason}): archive it first; nothing of an open or unreadable thread is released.`

          return items.map((item): Leftover => ({
            ...item,
            ownerGone: false,
            removable: false,
            blocker,
            keptAfter: item.keptAfter === undefined ? item.blocker : item.keptAfter,
          }))
        })

      /**
       * The Storage panel's answer, called by operation id and never imported: `plugins/disk` is not a dependency of this
       * package, and an installation without it must keep working (golden rule 1). One decode at this boundary, then the
       * facts are typed; a missing plugin is `null` bytes and `unknown` liveness, never 0 and never `idle` (rule 19).
       */
      const DiskSizes = Schema.Struct({
        sizes: Schema.Array(
          Schema.Struct({
            path: Schema.String,
            sizeBytes: Schema.NullOr(Schema.Int),
            uniqueBytes: Schema.NullOr(Schema.Int),
            measuredAt: Schema.NullOr(Schema.Int),
            estimated: Schema.Boolean,
          }),
        ),
      })
      const DiskLiveness = Schema.Struct({
        state: Schema.Literals(['in-use', 'idle', 'unknown']),
        by: Schema.NullOr(Schema.String),
        pid: Schema.NullOr(Schema.Int),
      })
      const decodeSizes = Schema.decodeUnknownOption(DiskSizes)
      const decodeLiveness = Schema.decodeUnknownOption(DiskLiveness)

      /**
       * The folder a row is, or null: a branch or a step names the repository it lives in, which it neither fills nor
       * frees, so that folder's size and whoever works in it say nothing about the row.
       */
      const folderOf = (item: Leftover): string | null => (isReleasedThroughOwner(item.id) ? null : (item.path ?? null))

      /** What holds each folder now, in one place: the Storage panel's own probe, so the two panels cannot disagree. */
      const livenessOf = (item: Leftover) =>
        Effect.gen(function* () {
          const path = folderOf(item)
          if (path === null) return { state: 'unknown' as const, by: null, pid: null }
          const kernel = yield* Kernel
          const wire = yield* kernel.invokeEncoded('disk.liveness', { path }).pipe(Effect.option)

          if (Option.isNone(wire)) return { state: 'unknown' as const, by: null, pid: null }
          const decoded = decodeLiveness(wire.value)
          return Option.isSome(decoded) ? decoded.value : { state: 'unknown' as const, by: null, pid: null }
        })

      /** The thread's title, by operation id: without the threads plugin the clean-up is only left unnamed. */
      const titleOf = (thread: string) =>
        Kernel.pipe(
          Effect.flatMap(kernel => kernel.invokeEncoded('threads.titles', { threads: [thread] })),
          Effect.option,
          Effect.map(wire => Option.getOrNull(Option.flatMap(wire, decodeTitles))?.threads[0]?.title ?? null),
        )

      /** The bytes every row costs, in one batched read of the Storage panel's snapshot. */
      const sizesOf = (items: ReadonlyArray<Leftover>) =>
        Effect.gen(function* () {
          const paths = [...new Set(items.flatMap(item => folderOf(item) ?? []))]
          if (paths.length === 0) return new Map<string, number | null>()
          const kernel = yield* Kernel
          const wire = yield* kernel.invokeEncoded('disk.sizes', { paths }).pipe(Effect.option)

          if (Option.isNone(wire)) return new Map<string, number | null>(paths.map(path => [path, null]))
          const decoded = decodeSizes(wire.value)
          if (Option.isNone(decoded)) return new Map<string, number | null>(paths.map(path => [path, null]))
          return new Map<string, number | null>(decoded.value.sizes.map(size => [size.path, size.uniqueBytes] as const))
        })

      /** Every row with the reasons it needs a decision, what holds it, and what it costs: the scan's facts, judged once. */
      const enriched = (item: Leftover, sizes: ReadonlyMap<string, number | null>) =>
        Effect.gen(function* () {
          const inUse = yield* livenessOf(item)

          // A blob's owner answers its own size; the Storage walk only adds the bytes of a folder nothing else measured.
          const folder = folderOf(item)
          const walked = folder === null ? null : (sizes.get(folder) ?? null)
          const sizeBytes = item.sizeBytes ?? walked
          const withFacts: Leftover = {
            ...item,
            sizeBytes,
            inUse: inUse.state === 'in-use' ? { by: inUse.by ?? 'a session', pid: inUse.pid } : null,
          }
          const reasons = Reasons.of(withFacts)
          return { ...withFacts, reasons: [...reasons] }
        })

      /**
       * The last answer, while it is fresh: with `autoScan` on, a panel reopened within the window serves it instead of
       * shelling out to every owner again; `refresh` (the panel's Rescan, the CLI's `--refresh`) scans now. Without the
       * cache the scan is what keeps opening the panel honest, so the answer says which it was and when it ran.
       */
      const lastScan = yield* Ref.make<{
        readonly at: number
        readonly key: string
        readonly answer: { items: Array<Leftover>; kinds: Array<KindReport>; overBudget: Array<OverBudget> }
      } | null>(null)
      const looks = makeKnownLooks()
      const autoScanMs = options.autoScan === true ? (options.autoScanIntervalMinutes ?? 60) * 60_000 : 0

      const list = (input: typeof leftoversList.input.Type) =>
        Effect.gen(function* () {
          const requested = [...new Set(input.kinds ?? configured)]
          const criteria = criteriaOf(input)
          const key = `${requested.join(',')}|${String(criteria.olderThanDays)}|${criteria.project ?? ''}`
          const cached = yield* Ref.get(lastScan)
          const now = yield* Clock.currentTimeMillis
          // One thread's list is always read now: a removal acts on it, and only the card beside the thread shows an older one.
          if (autoScanMs > 0 && criteria.thread === null && input.refresh !== true && cached !== null && cached.key === key && now - cached.at < autoScanMs)
            return { ...cached.answer, asOf: cached.at, cached: true }
          const keep = looks.begin()
          const scanned = yield* Effect.forEach(requested, kind => readKind(kind, criteria), { concurrency: 4 })
          // A thread's cleanup never shows another thread's row, whichever owner listed it and whether it narrowed itself.
          const buckets = scanned.map(bucket => {
            if (criteria.thread === null) return bucket
            const items = bucket.items.filter(item => item.owner?.thread === criteria.thread)
            return { ...bucket, items, count: items.length }
          })
          const found = buckets.flatMap(bucket => bucket.items)
          const judged = criteria.thread === null ? yield* Effect.forEach(found, judgeOwner, { concurrency: 8 }) : yield* judgeThread(found, criteria.thread)
          const sizes = yield* sizesOf(judged)
          const read = yield* Effect.forEach(judged, item => enriched(item, sizes), { concurrency: 6 })
          const reports = buckets.map(({ kind, state, count, message }) => ({ kind, state, count, message }))
          const planned = criteria.thread === null ? null : CleanupPlan.rowsOf(read, { userHome })
          const title = criteria.thread === null ? null : yield* titleOf(criteria.thread)
          const items = planned === null ? read : [...planned]
          // The remotes come from the ledger's branch records, so only a read that lists the ledger's kind counts them.
          const overBudget: Array<OverBudget> = requested.includes('owned')
            ? yield* owners.pipe(
                Effect.flatMap(ledger => ledger.list),
                Effect.flatMap(records => remotesOverBudget({ spawner, records, budget: options.branchBudget ?? defaultBranchBudget })),
                Effect.orElseSucceed(() => []),
              )
            : []
          const plan = planned === null ? null : CleanupPlan.threadPlanOf({ items: planned, kinds: reports, automatic: options.autoReap === true, title })
          const answer = { items, kinds: reports, overBudget, ...(plan === null ? {} : { plan }) }
          // Only a whole look is the thread's clean-up: one narrowed to some kinds or a project would hide the rest.
          if (criteria.thread !== null && planned !== null && plan !== null && input.kinds === undefined && criteria.project === null)
            keep(criteria.thread, { at: now, items: planned, plan })
          if (criteria.thread === null) yield* Ref.set(lastScan, { at: now, key, answer })

          return { ...answer, asOf: now, cached: false }
        }).pipe(Effect.withSpan('leftovers list', { attributes: { kinds: (input.kinds ?? configured).length } }))

      const graceDays = options.autoReapAfterDays ?? defaultAutoReapAfterDays

      /** The rows a person's removal would act on, of the ones the unattended sweep may take. */
      const ready = (scan: { readonly items: ReadonlyArray<Leftover>; readonly kinds: ReadonlyArray<KindReport> }) => {
        const { items } = Actions.receiptOf({ action: 'remove', ids: scan.items.map(item => item.id), items: scan.items, kinds: scan.kinds })
        const will = new Set(items.filter(item => item.outcome === 'will').map(item => item.id))

        return scan.items.filter(item => will.has(item.id))
      }

      /** The workspaces the unattended sweep takes now: the sweep and `leftovers.list { automatic }` read this one answer. */
      const dueWorkspaces = Effect.gen(function* () {
        const scan = yield* list({ kinds: autoReapKinds.filter(kind => configured.includes(kind)), refresh: true })

        return {
          listed: scan.items.length,
          kinds: scan.kinds,
          items: ready({ ...scan, items: scan.items.filter(item => item.ownerGone || managedKinds.includes(item.kind)) }),
        }
      })

      const archivedBefore = (cutoff: number) => (item: Leftover) =>
        Effect.gen(function* () {
          if (!isThreadBoundReapable(item) || item.owner === null || item.owner.thread === null) return false
          const kernel = yield* Kernel
          const state = yield* kernel.invoke(leftoversOwnerGone, item.owner).pipe(Effect.option)

          return Option.isSome(state) && state.value.state === 'gone' && state.value.since !== null && state.value.since <= cutoff
        })

      /** The scratch homes and artifacts the unattended sweep takes now, read the same way by both. */
      const dueOfThreads = Effect.gen(function* () {
        const scan = yield* list({ kinds: threadBoundReapKinds.filter(kind => configured.includes(kind)), olderThanDays: graceDays, refresh: true })
        const cutoff = (yield* Clock.currentTimeMillis) - graceDays * dayMillis
        const due = yield* Effect.filter(scan.items, archivedBefore(cutoff), { concurrency: 8 })

        return { listed: scan.items.length, due: due.length, kinds: scan.kinds, items: ready({ items: due, kinds: scan.kinds }) }
      })

      /** What the unattended sweep would remove if it ran now, whether it is on or not. Removes nothing. */
      const automatic = Effect.gen(function* () {
        const workspaces = yield* dueWorkspaces
        const bound = yield* dueOfThreads
        const items = [...workspaces.items, ...bound.items]
        const sizes = items.flatMap(item => item.sizeBytes ?? [])

        return {
          items,
          kinds: [...workspaces.kinds, ...bound.kinds],
          overBudget: [],
          automatic: { count: items.length, bytes: sizes.reduce((sum, size) => sum + size, 0), unmeasured: items.length - sizes.length },
          asOf: yield* Clock.currentTimeMillis,
          cached: false,
        }
      }).pipe(Effect.withSpan('leftovers automatic list'))

      /** The last look at one thread: what the card beside it shows, without searching. */
      const known = (input: typeof leftoversKnown.input.Type) =>
        Effect.gen(function* () {
          const look = looks.of(input.thread)
          if (look === undefined) return { known: false, shown: true, read: null, items: [], asOf: null }
          const now = yield* Clock.currentTimeMillis

          return {
            known: true,
            shown: look.items.length > 0,
            read: TextKit.moment({ at: look.at, now }),
            items: look.items,
            plan: look.plan,
            asOf: look.at,
          }
        })

      const readLastCleanup = Effect.gen(function* () {
        const last = yield* Effect.flatMap(lastCleanup, LastCleanups.read)
        const on = options.autoReap === true

        return { on, last, summary: LastCleanups.words({ on, last, now: yield* Clock.currentTimeMillis }) }
      })

      /** What was seen before a change no longer holds, whether the change succeeded or stopped halfway. */
      const changing = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.ensuring(effect, Effect.sync(looks.forget))

      /** The receipt for an action: one read, so a panel never renders a receipt the rows disagree with. */
      const preview = (input: typeof leftoversPreview.input.Type) =>
        Effect.gen(function* () {
          const criteria = criteriaOf(input)
          const { items, kinds } = yield* list(wire(criteria))

          const receipt = Actions.receiptOf({ action: input.action, ids: [...input.ids], items, kinds, userHome })
          if (input.action !== 'rescue' || home === undefined || Option.isNone(path)) return receipt

          return { ...receipt, savesTo: CleanupPlan.pathWords(SavedFiles.rootOf(path.value, home), userHome) }
        }).pipe(Effect.withSpan('leftovers preview', { attributes: { action: input.action, count: input.ids.length } }))

      /** One row's detail from its owner's seam; a kind with no owner says so on that row. */
      const inspect = (input: typeof leftoversInspect.input.Type) =>
        Effect.gen(function* () {
          const criteria = criteriaOf(input)
          const kernel = yield* Kernel
          const details = yield* Effect.forEach(
            Actions.groupIdsByKind(input.ids),
            ([, ids]) =>
              Actions.detailsOf({ ids, ...criteria }, detailInput => kernel.invoke(leftoversDetail, { ids: [...detailInput.ids], ...wire(criteria) })),
            { concurrency: 4 },
          )

          return { details: details.flat() }
        }).pipe(Effect.withSpan('leftovers inspect', { attributes: { count: input.ids.length } }))

      /**
       * The one gate every write takes: a person, a fresh token, and only the ids the receipt said would act. A refusal is
       * answered per id in words (the write changes nothing), so a caller always sees what happened and what to do.
       */
      const gate = (
        input: { readonly ids: ReadonlyArray<string>; readonly expectedToken?: string | undefined } & typeof leftoversLand.input.Type,
        action: LeftoverAction,
      ) =>
        Effect.gen(function* () {
          const caller = (yield* CurrentInvocation).participant
          if (!Participants.actsAsPerson(caller))
            return {
              ready: new Map<string, string>(),
              refused: new Map(input.ids.map(id => [id, refusedToAgent.message])),
              skipped: [],
            } satisfies Gated
          const criteria = criteriaOf(input)
          const { items, kinds } = yield* list({
            ...wire(criteria),
            ...(action === 'remove' && criteria.thread === null
              ? { kinds: [...Actions.groupIdsByKind(input.ids).keys()].filter(kind => configured.includes(kind)), refresh: true }
              : {}),
          })
          const receipt = Actions.receiptOf({ action, ids: input.ids, items, kinds, userHome })

          const bound = input.thread !== undefined || input.ids.some(isReleasedThroughOwner)
          if (bound && input.expectedToken === undefined)
            return {
              ready: new Map<string, string>(),
              refused: new Map(
                input.ids.map(id => [id, 'A thread’s clean-up acts only on the receipt you read: run leftovers.preview and pass its token as expectedToken.']),
              ),
              skipped: [],
            } satisfies Gated
          if (input.expectedToken !== undefined && !Actions.accepts(input.expectedToken, receipt))
            return {
              ready: new Map<string, string>(),
              refused: new Map(input.ids.map(id => [id, Actions.staleOf({ expected: input.expectedToken ?? '', action, ids: input.ids, items })])),
              skipped: [],
            } satisfies Gated
          const refused = new Map(receipt.items.filter(item => item.outcome === 'blocked').map(item => [item.id, item.note ?? 'It cannot be acted on now.']))
          const skipped = receipt.items
            .filter(item => item.outcome === 'skipped')
            .map(item => [item.id, item.note ?? 'Not a current leftover: run leftovers.list again.'] as const)
          return { ready: new Map(receipt.items.filter(item => item.outcome === 'will').map(item => [item.id, ''])), refused, skipped } satisfies Gated
        })

      /** Lands each kind's ids through its owner's `leftovers.landWork`; everything refused is answered in words. */
      const land = (input: typeof leftoversLand.input.Type) =>
        Effect.gen(function* () {
          const { ready, refused } = yield* gate(input, 'land')
          const kernel = yield* Kernel
          const answered = new Map<string, ActionResult>([...refused].map(([id, message]) => [id, { id, done: false, message }]))
          yield* Effect.forEach(
            Actions.groupIdsByKind([...ready.keys()]),
            ([kind, ids]) =>
              kernel.invoke(leftoversLandWork, { ids: [...ids], ...wire(criteriaOf(input)) }).pipe(
                Effect.map(results => {
                  for (const result of results) answered.set(result.id, result)
                }),
                Effect.catch(error =>
                  Effect.sync(() => {
                    for (const id of ids) answered.set(id, { id, done: false, message: `Landing ${kind} leftovers failed: ${leftoverFailure(error).message}` })
                  }),
                ),
              ),
            { concurrency: 2 },
          ).pipe(Effect.withSpan('leftovers land', { attributes: { count: ready.size } }))

          return Actions.resultsOf(input.ids, answered)
        })

      /** Drops each kind's held commits through its owner's `leftovers.abandonWork` (reversible with `vcs.undo`). */
      const abandon = (input: typeof leftoversAbandon.input.Type) =>
        Effect.gen(function* () {
          const { ready, refused } = yield* gate(input, 'abandon')
          const kernel = yield* Kernel
          const answered = new Map<string, ActionResult>([...refused].map(([id, message]) => [id, { id, done: false, message }]))
          yield* Effect.forEach(
            Actions.groupIdsByKind([...ready.keys()]),
            ([kind, ids]) =>
              kernel.invoke(leftoversAbandonWork, { ids: [...ids], ...wire(criteriaOf(input)) }).pipe(
                Effect.map(results => {
                  for (const result of results) answered.set(result.id, result)
                }),
                Effect.catch(error =>
                  Effect.sync(() => {
                    for (const id of ids)
                      answered.set(id, { id, done: false, message: `Abandoning ${kind} leftovers failed: ${leftoverFailure(error).message}` })
                  }),
                ),
              ),
            { concurrency: 2 },
          ).pipe(Effect.withSpan('leftovers abandon', { attributes: { count: ready.size } }))

          return Actions.resultsOf(input.ids, answered)
        })

      /** Copies the ignored files out before a removal, which is the only thing that makes them survive the folder. */
      const rescue = (input: typeof leftoversKeepCopy.input.Type) =>
        Effect.gen(function* () {
          const { ready, refused } = yield* gate(input, 'rescue')
          const answered = new Map<string, ActionResult>([...refused].map(([id, message]) => [id, { id, done: false, message }]))
          if (Option.isNone(fs) || Option.isNone(path) || home === undefined) {
            for (const id of ready.keys())
              answered.set(id, { id, done: false, message: 'Saving files needs a filesystem and an installation home; set NOTRECODE_HOME.' })
            return { ...Actions.resultsOf(input.ids, answered), saved: [] }
          }
          const kernel = yield* Kernel
          const saved: Array<{ path: string; to: string; sizeBytes: number }> = []
          yield* Effect.forEach(
            [...ready.keys()],
            id =>
              Effect.gen(function* () {
                const criteria = criteriaOf(input)
                const details = yield* Actions.detailsOf({ ids: [id], ...criteria }, detailInput =>
                  kernel.invoke(leftoversDetail, { ids: [...detailInput.ids], ...wire(criteria) }),
                )
                const detail = details[0]
                if (detail === undefined || detail.error !== null || detail.path === null || detail.files.length === 0) {
                  answered.set(id, { id, done: false, message: detail?.error ?? 'It holds no ignored file to save.' })
                  return
                }
                const outcome = yield* Actions.rescueFiles({
                  fs: fs.value,
                  path: path.value,
                  home,
                  id,
                  root: detail.path,
                  files: [...detail.files],
                  destination: input.destination,
                }).pipe(Effect.result)
                if (outcome._tag === 'Failure') {
                  answered.set(id, { id, done: false, message: outcome.failure.message })
                  return
                }
                saved.push(...outcome.success.saved)
                answered.set(id, {
                  id,
                  done: true,
                  message: `Saved ${TextKit.plural({ count: outcome.success.saved.length, one: 'file', many: 'files' })}.`,
                  savedTo: outcome.success.destination,
                })
              }),
            { concurrency: 2 },
          ).pipe(Effect.withSpan('leftovers keep copy', { attributes: { count: ready.size } }))

          return { ...Actions.resultsOf(input.ids, answered), saved }
        })

      /** A window opens on the server's screen: only the person sitting at it may ask, and only for a folder a save made. */
      const openSaved = (input: typeof leftoversOpenSaved.input.Type) =>
        Effect.gen(function* () {
          const caller = (yield* CurrentInvocation).participant
          if (caller.id !== localParticipant.id || caller.kind !== localParticipant.kind)
            return yield* new LeftoverFailure({
              message: `${caller.kind} caller ${caller.id} is not this machine's own user, so no folder opens for it`,
              hint: 'Copy the path instead, and open it on the machine notrecode runs on.',
            })
          if (Option.isNone(fs) || Option.isNone(path) || Option.isNone(spawner) || Option.isNone(host) || home === undefined)
            return yield* new LeftoverFailure({
              message: 'this host has no file manager to open',
              hint: `Open ${input.path} yourself on the machine that holds it.`,
            })
          const deps = { fs: fs.value, path: path.value }
          const made = yield* SavedFiles.madeBySave(deps, { home, asked: input.path }).pipe(Effect.orElseSucceed(() => false))
          if (!made)
            return yield* new LeftoverFailure({
              message: `${input.path} is not a folder of saved files, or it is no longer there`,
              hint: 'Refresh the list: it names the folder each row’s files are saved in.',
            })
          const names = yield* fs.value.readDirectory(input.path).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          yield* Reveal.run(spawner.value, Reveal.folderCommand({ platform: host.value.platform, folder: input.path })).pipe(
            Effect.mapError(failure => new LeftoverFailure({ message: failure.message, hint: `Open ${input.path} yourself.` })),
          )

          return { path: input.path, hidden: names.filter(name => name.startsWith('.')).toSorted() }
        }).pipe(Effect.withSpan('leftovers open-saved'))

      /** Reaps one kind's ids through its owner; every id the owner refuses still gets an outcome. */
      const reapKind = (kind: string, ids: ReadonlyArray<string>, criteria: { readonly olderThanDays: number; readonly project: string | null }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          return yield* kernel.invoke(leftoversReap, { kind, ids, ...criteria }).pipe(
            Effect.catchTag('ResolutionError', (error): Effect.Effect<ReadonlyArray<Outcome>> =>
              Effect.succeed(
                ids.map((id): Outcome => ({
                  id,
                  removed: false,
                  message: error.kind === 'MissingImpl' ? `Enable the plugin that owns ${kind} leftovers, or drop it from leftovers.kinds.` : error.message,
                })),
              ),
            ),
            Effect.catch((error): Effect.Effect<ReadonlyArray<Outcome>> =>
              Effect.succeed(
                ids.map((id): Outcome => ({ id, removed: false, message: `Removing ${kind} leftovers failed: ${leftoverFailure(error).message}` })),
              ),
            ),
            changing,
          )
        })

      const remove = (input: typeof leftoversRemove.input.Type) =>
        Effect.gen(function* () {
          const criteria = criteriaOf(input)
          // The receipt is the permission: only the ids it said would act are touched, and a person must have asked.
          const { ready, refused, skipped } = yield* gate(input, 'remove')
          const answered = new Map<string, Outcome>([...refused].map(([id, message]) => [id, { id, removed: false, message }]))
          for (const id of input.ids) {
            const kind = id.slice(0, id.indexOf(':'))
            if (!configured.includes(kind))
              answered.set(id, { id, removed: false, message: `Unknown leftover kind ${kind}: leftovers.list names the kinds this installation lists.` })
          }
          // An id the receipt did not clear keeps the receipt's own words: nothing it skipped reaches a reaper.
          for (const [id, note] of skipped) if (!answered.has(id)) answered.set(id, { id, removed: false, message: note })
          const held: Array<string> = []
          const reapGroup = ([kind, ids]: readonly [string, ReadonlyArray<string>]) =>
            Effect.gen(function* () {
              if (held.length > 0) {
                for (const id of ids)
                  answered.set(id, { id, removed: false, message: `Not removed: ${held.join(', ')} could not be cleaned up first, and it goes before this.` })
                return
              }
              if (!configured.includes(kind)) {
                for (const id of ids)
                  answered.set(id, {
                    id,
                    removed: false,
                    message: `Unknown leftover kind ${kind}: leftovers.list names the kinds this installation lists.`,
                  })
                return
              }
              const outcomes = yield* reapKind(kind, ids, criteria)
              for (const outcome of outcomes) answered.set(outcome.id, outcome)
            })
          const groups = Actions.groupIdsByKind([...ready.keys()])
          // A thread's clean-up runs in order (triggers, its steps, what still runs, then its workspace); a failure in what
          // could still write holds the rest. Without a thread the rows are unrelated and no kind waits for another.
          const phases = input.thread === undefined ? [[...groups]] : phasesOf([...groups])
          yield* Effect.forEach(
            phases,
            phase =>
              Effect.gen(function* () {
                yield* Effect.forEach(phase, reapGroup, { concurrency: 4, discard: true })
                if (input.thread === undefined) return
                for (const [, ids] of phase) held.push(...ids.filter(id => OwnedOrder.stopsLater(id) && answered.get(id)?.removed !== true))
              }),
            { discard: true },
          ).pipe(Effect.withSpan('leftovers remove', { attributes: { count: input.ids.length } }))

          return {
            outcomes: input.ids.map((id): Outcome => answered.get(id) ?? { id, removed: false, message: 'Not a current leftover: run leftovers.list again.' }),
          }
        })

      /**
       * The unattended sweep: the same receipt a person's removal takes, minus the person. A workspace goes as soon as its
       * owner would remove it and its thread is archived or purged: nothing of an open thread goes, also not the record of
       * a folder that is no longer there; a scratch home or an artifact goes only once the thread it names was archived or purged
       * `autoReapAfterDays` ago, as `leftovers.ownerGone` dates it, so an open or unreadable thread, or one gone at an
       * unknown time, keeps it.
       * Through the kernel as an automation, so guards and observers see each removal like any call. What it did is kept
       * under the home (`leftovers.lastCleanup`): the server's log drops info lines, and the next sweep counts from there,
       * so a server that restarts more often than the interval still sweeps.
       */
      if (options.autoReap === true) {
        const handle = yield* KernelHandle
        const reapAll = (ids: ReadonlyArray<string>, criteria: { readonly olderThanDays: number; readonly project: string | null }) =>
          Effect.map(
            Effect.forEach(Actions.groupIdsByKind(ids), ([kind, kindIds]) => reapKind(kind, kindIds, criteria), { concurrency: 2 }),
            outcomes => outcomes.flat(),
          )
        const idsOf = (items: ReadonlyArray<Leftover>) => items.map(item => item.id)
        const sweep = Effect.gen(function* () {
          const workspaces = yield* dueWorkspaces
          const workspaceOutcomes = yield* reapAll(idsOf(workspaces.items), criteriaOf({}))
          const bound = yield* dueOfThreads
          const boundOutcomes = yield* reapAll(idsOf(bound.items), { olderThanDays: graceDays, project: null })
          const outcomes = [...workspaceOutcomes, ...boundOutcomes]
          const removed = outcomes
            .filter(outcome => outcome.removed)
            .map(outcome => outcome.id)
            .toSorted()
          const refused = outcomes.filter(outcome => !outcome.removed).map(outcome => ({ id: outcome.id, message: outcome.message }))
          const taken = new Set(removed)
          const gone = [...workspaces.items, ...bound.items].filter(item => taken.has(item.id))
          const sizes = gone.flatMap(item => item.sizeBytes ?? [])
          const named = yield* Effect.forEach(
            gone,
            item => {
              const thread = item.owner?.thread ?? null

              return Effect.map(thread === null ? Effect.succeed(null) : titleOf(thread), title => ({
                id: item.id,
                title: item.title,
                thread: title,
                path: item.path ?? null,
              }))
            },
            { concurrency: 4 },
          )
          const last = {
            finishedAt: yield* Clock.currentTimeMillis,
            listed: workspaces.listed + bound.listed,
            removed: named,
            refused,
            freedBytes: sizes.reduce((sum, size) => sum + size, 0),
            unmeasured: removed.length - sizes.length,
          }
          yield* Effect.flatMap(lastCleanup, place => LastCleanups.save(place, last)).pipe(
            Effect.catch(error => Effect.logWarning('leftovers: the result of an automatic clean-up could not be kept', { cause: error.message })),
          )
          const counts = { listed: workspaces.listed + bound.listed, due: bound.due, removed: removed.length, refused: refused.length }
          yield* Effect.annotateCurrentSpan(counts)
          yield* Effect.logInfo('leftovers: auto-reap swept', { ...counts, graceDays, removed, refused })
        }).pipe(Effect.withSpan('leftovers auto-reap'))
        const tick = Effect.flatMap(handle.ready, kernel =>
          sweep.pipe(
            Effect.provideService(Kernel, kernel),
            withInvocation({ participant: { id: 'service:leftovers-reap', kind: 'service' }, scope: {}, correlationId: 'leftovers-reap' }),
          ),
        )
        const startedAt = yield* Clock.currentTimeMillis
        const every = Duration.toMillis(Duration.minutes(options.autoScanIntervalMinutes ?? 60))
        const startDelay = Duration.toMillis(options.autoReapStartDelay ?? Duration.minutes(5))
        /** When this start's last sweep ended, failed or not: a failed one waits its interval too. */
        const attempted = yield* Ref.make<number | null>(null)
        const untilDue = Effect.gen(function* () {
          const kept = lastCleanup.pipe(
            Effect.flatMap(LastCleanups.read),
            Effect.map(last => last?.finishedAt ?? null),
            Effect.orElseSucceed(() => null),
          )
          const ended = (yield* Ref.get(attempted)) ?? (yield* kept)
          const now = yield* Clock.currentTimeMillis
          yield* Effect.sleep(Math.max(0, LastCleanups.dueAt({ now, startedAt, startDelay, every, ended }) - now))
        })
        yield* Effect.forkScoped(
          tick.pipe(
            Effect.catchCause(cause => Effect.logWarning('leftovers: an auto-reap sweep failed; the next one retries', { cause: String(cause) })),
            Effect.andThen(Effect.flatMap(Clock.currentTimeMillis, at => Ref.set(attempted, at))),
            repeatWhileCurrent(handle, untilDue, { waitFirst: true }),
          ),
        )
      }

      /** Records what a starter leaves running; the record's start time is the ledger's, not the caller's. */
      const own = (input: typeof leftoversOwn.input.Type) => Effect.flatMap(owners, ledger => ledger.record(input)).pipe(Effect.mapError(leftoverFailure))

      /** The thread's own declaration: the owner is the calling thread, so no caller can write a row of another thread. */
      const declare = (input: typeof leftoversDeclare.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const thread = invocation.scope.thread
          if (thread === undefined)
            return yield* new LeftoverFailure({
              message: 'leftovers.declare needs a thread: the declaration is released by that thread’s clean-up, and this call has none',
              hint: 'Declare from inside the thread that created the resource; a resource no thread owns is left to the leftovers sweep.',
            })
          const refusal = Option.isNone(path) ? 'this installation has no Path service' : declarationRefusal(path.value, input)
          if (refusal !== undefined)
            return yield* new LeftoverFailure({
              message: `leftovers.declare refused ${input.kind} ${input.key}: ${refusal}`,
              hint: 'Declare a process by name only (a person stops it), a ref with its repository as path, and a folder only as a tmp folder below .tmp/, with its marker file directly inside it.',
            })
          const unrunnable = input.step == null ? null : yield* CleanupSteps.refusalOf(input.step)
          if (unrunnable !== null)
            return yield* new LeftoverFailure({
              message: `leftovers.declare refused step ${input.key}: ${unrunnable}`,
              hint: 'Find the tool with tools.search and its input with tools.describe, then declare the step again.',
            })
          const owner = ownerOf({ invocation, test: false, at: yield* Clock.currentTimeMillis })
          const ledger = yield* owners
          return yield* ledger.claim({ ...input, owner: { ...owner, thread } })
        }).pipe(Effect.mapError(leftoverFailure), Effect.withSpan('leftovers declare', { attributes: { kind: input.kind } }))

      /** Takes back the calling thread's own declaration; the thing it names is not touched. */
      const undeclare = (input: { readonly id: string }) =>
        Effect.gen(function* () {
          const { thread } = (yield* CurrentInvocation).scope
          const ledger = yield* owners
          const record = (yield* ledger.list).find(entry => entry.id === input.id)
          if (record === undefined) return { id: input.id, removed: false }
          if (thread === undefined || record.owner.thread !== thread)
            return yield* new LeftoverFailure({
              message: `${input.id} was not declared by this thread, so it stays`,
              hint: 'Call leftovers.undeclare from the thread that declared it; leftovers.list { thread } shows what a thread holds.',
            })

          const forgotten = yield* ledger.forget(input.id, { expected: record })

          return { id: input.id, removed: forgotten.removed }
        }).pipe(Effect.mapError(leftoverFailure))

      const disown = (input: { readonly id: string }) => Effect.flatMap(owners, ledger => ledger.forget(input.id)).pipe(Effect.mapError(leftoverFailure))

      /**
       * Who is gone among the owners this package can judge alone: an owner with no thread is a pid (a test run, a
       * person's CLI), and a pid the operating system no longer runs is a gone owner. A thread owner is resolved by the
       * plugin that owns threads, and an unanswered key is a doubt, never "gone".
       */
      const ownerGone = (owner: LeftoverOwner) =>
        Effect.gen(function* () {
          if (owner.thread !== null)
            return { state: 'unknown' as const, reason: `only the plugin that owns threads can tell whether thread ${owner.thread} is gone`, since: null }
          if (owner.pid === null)
            return {
              state: 'unknown' as const,
              reason: 'this owner recorded no thread and no pid, so a dead process cannot be told apart from a live one',
              since: null,
            }
          if (Option.isNone(host)) return { state: 'unknown' as const, reason: 'this installation has no Host service, so no pid can be checked', since: null }
          const alive = yield* host.value.isAlive(owner.pid)

          return alive
            ? { state: 'live' as const, reason: `the owner (pid ${owner.pid}) is still running`, since: null }
            : { state: 'gone' as const, reason: `the owner (pid ${owner.pid}) is no longer running`, since: null }
        })

      const ownedDeps = (ledger: Owners) => ({ owners: ledger, home: home ?? '', host, spawner, fs, path })
      const branches = branchReleaser({ spawner, trunk: options.trunk ?? 'main' })

      return [
        contribute(leftoversList).impl({ name: 'fan-out', strength: 'default', run: input => (input.automatic === true ? automatic : list(input)) }),
        contribute(leftoversPreview).impl({ name: 'receipt', strength: 'default', run: preview }),
        contribute(leftoversInspect).impl({ name: 'fan-out', strength: 'default', run: inspect }),
        contribute(leftoversKnown).impl({ name: 'last look', strength: 'default', run: known }),
        contribute(leftoversLastCleanup).impl({ name: 'kept result', strength: 'default', run: () => readLastCleanup }),
        contribute(leftoversLand).impl({ name: 'fan-out', strength: 'default', run: input => changing(land(input)) }),
        contribute(leftoversAbandon).impl({ name: 'fan-out', strength: 'default', run: input => changing(abandon(input)) }),
        contribute(leftoversKeepCopy).impl({ name: 'fan-out', strength: 'default', run: input => changing(rescue(input)) }),
        contribute(leftoversOpenSaved).impl({ name: 'file-manager', strength: 'default', run: openSaved }),
        contribute(leftoversRemove).impl({ name: 'fan-out', strength: 'default', run: remove }),
        contribute(leftoversOwn).impl({ name: 'ledger', strength: 'default', run: own }),
        contribute(leftoversDeclare).impl({ name: 'ledger', strength: 'default', run: declare }),
        contribute(leftoversDisown).impl({ name: 'ledger', strength: 'default', run: disown }),
        contribute(leftoversUndeclare).impl({ name: 'ledger', strength: 'default', run: undeclare }),
        contribute(leftoversReleaseCheck).impl({ name: 'steps', match: { keys: ['step'] }, run: input => CleanupSteps.check(input.record) }),
        contribute(leftoversRelease).impl({
          name: 'steps',
          match: { keys: ['step'] },
          run: input => CleanupSteps.run({ timeout: options.stepTimeout })(input.record),
        }),
        contribute(leftoversOwnerGone).impl({ name: 'pid owners', match: { keys: ['pid'] }, run: ownerGone }),
        contribute(leftoversReleaseCheck).impl({
          name: 'git refs',
          strength: 'default',
          match: { keys: ['bookmark', 'remote-branch'] },
          run: input => branches.check(input.record),
        }),
        contribute(leftoversRelease).impl({
          name: 'git refs',
          strength: 'default',
          match: { keys: ['bookmark', 'remote-branch'] },
          run: input => branches.release(input.record),
        }),
        contribute(leftoversDetail).impl({
          name: 'ledger',
          match: { keys: ['owned'] },
          run: input =>
            Effect.gen(function* () {
              const records = new Map((yield* (yield* owners).list).map(record => [record.id, record]))
              return yield* Effect.forEach(input.ids, id => branches.compare(id, records.get(id)), { concurrency: 2 })
            }),
        }),
        contribute(leftoversScan).impl({
          name: 'ledger',
          match: { keys: ['owned'] },
          run: (input: { readonly kind: string } & typeof leftoversScan.input.Type) => Effect.flatMap(owners, ledger => ownedScan({ owners: ledger })(input)),
        }),
        contribute(leftoversReap).impl({
          name: 'ledger',
          match: { keys: ['owned'] },
          run: (input: { readonly kind: string; readonly ids: ReadonlyArray<string> } & { readonly olderThanDays: number; readonly project: string | null }) =>
            Effect.flatMap(owners, ledger => ownedReap(ownedDeps(ledger))(input)),
        }),
        whenLoaded(exposeTools({ name: 'leftovers', entries: leftoversExposureEntries })),
        // Its panel, Settings section, status item and Clean-up card, added by id: a plugin may not depend on the layout package.
        contributeUi({ plugin: 'leftovers', entries: [leftoversPanel, leftoversSettingsSection, leftoversStatusItem, threadCleanupCard] }),
      ]
    }),
  })
