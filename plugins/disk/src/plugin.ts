/**
 * `disk`: what the threads' workspaces and the shared caches cost, what removing them would really free, and the
 * preview a person confirms first. The walk runs in the background; every read answers from the last snapshot and says
 * how old it is. Removal always goes through the operation that owns the item (`workspaces.remove`, pnpm's own prune),
 * never a raw delete of a folder another plugin tracks.
 */

import { ParsedCommand } from '@notrecode/host'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { NotificationKinds } from '@notrecode/runtime-contracts/notifications'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { asDiskProducer, lowSpaceKind } from './notification.ts'
import { leftoversList, leftoversRemove } from '@notrecode/leftovers/contracts'
import { migrate } from '@notrecode/storage'
import { ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Option, Path, Ref, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type DiskConfig,
  type DiskReceipt,
  type DiskReclaimResult,
  type DiskRoot,
  type DiskSize,
  type DiskStore,
  type DiskThread,
  type DiskThreadState,
  type DiskUsage,
  DiskFailure,
  DiskReclaimRefused,
  diskHeadroom,
  diskLiveness,
  diskPreview,
  diskReclaim,
  diskRootAssign,
  diskRoots,
  diskSizes,
  diskScan,
  diskUsage,
} from './contracts.ts'
import { diskExposureEntries } from './exposures.ts'
import { FolderCheck } from './folder-check.ts'
import { safeCopiesOf } from './safe-copies.ts'
import { cacheLeftovers } from './cache-leftovers.ts'
import { diskUi } from './ui-metadata.ts'
import { previewPrune } from './preview.ts'
import { makeDiskStore, migrations, type DiskSnapshot } from './store.ts'
import { walkRoots, type DiskRootUsage } from './walk.ts'
import { makeWalkChild } from './walk-child.ts'
import { probeClones, withClones } from './clone-probe.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export interface DiskPluginOptions extends DiskConfig {
  /** Publish `disk.lowSpace` and resolve it again when the volume recovers. Default true. */
  readonly watch?: boolean | undefined
  /** How often the volume is checked while the installation runs. Default 5 minutes. */
  readonly watchIntervalMs?: number | undefined
  /** Test seam: run the walk inside `disk.scan` and `disk.usage`, in this process, instead of a background fiber that starts one: a test needs no polling. */
  readonly inlineScan?: boolean | undefined
}

const defaultFloorBytes = 15 * 1024 ** 3
const defaultPercentFloor = 5
const defaultStaleAfterMs = 10 * 60_000
const defaultLiveWriteMs = 10 * 60_000
const defaultMaxFiles = 2_000_000

const WorkspaceRow = Schema.Struct({ thread: Schema.String, path: Schema.String, project: Schema.String })
const ThreadRow = Schema.Struct({ id: Schema.String, title: Schema.String })
const ProcessRow = Schema.Struct({ name: Schema.String, cwd: Schema.String, status: Schema.String, pid: Schema.NullOr(Schema.Int) })
const HostDisk = Schema.Struct({ disk: Schema.NullOr(Schema.Struct({ path: Schema.String, totalBytes: Schema.Number, availableBytes: Schema.Number })) })
const ThreadListAnswer = Schema.Struct({ threads: Schema.Array(ThreadRow), next: Schema.NullOr(Schema.String) })
const titlePagesCap = 50
const WorkspaceList = Schema.Array(WorkspaceRow)
const ProcessList = Schema.Array(ProcessRow)

const dfLine = (text: string): { totalBytes: number; availableBytes: number } | null => {
  const line = text
    .split('\n')
    .map(row => row.trim())
    .find(row => row !== '' && !row.startsWith('Filesystem') && row.split(/\s+/u).length >= 6)
  if (line === undefined) return null
  const columns = line.split(/\s+/u)
  const total = Number(columns[1])
  const available = Number(columns[3])
  if (!Number.isFinite(total) || !Number.isFinite(available)) return null
  return { totalBytes: total * 1024, availableBytes: available * 1024 }
}

const inside = (candidate: string, root: string): boolean => candidate === root || candidate.startsWith(root.endsWith('/') ? root : `${root}/`)

const decodeOr = <A>(option: Option.Option<unknown>, schema: Schema.Codec<A, unknown>): A | undefined => {
  if (Option.isNone(option)) return undefined
  const decoded = Schema.decodeUnknownOption(schema)(option.value)
  return Option.isNone(decoded) ? undefined : decoded.value
}

const env = (key: string): string | undefined => globalThis.process?.env?.[key]

/** Free bytes in one short line: the notice is read in a phone banner, not in the panel. */
const readable = (value: number): string => {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(0)} MB`
  return `${String(Math.max(0, Math.round(value / 1024)))} KB`
}

export const makeDiskPlugin = (options: DiskPluginOptions = {}) =>
  definePlugin({
    id: 'disk',
    version: '0.1.0',
    operations: [diskUsage, diskScan, diskPreview, diskReclaim, diskHeadroom, diskRoots, diskRootAssign, diskSizes, diskLiveness],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'disk', migrations })
      const store = makeDiskStore(sql)
      const walkChild = options.inlineScan === true ? undefined : yield* makeWalkChild()
      // The walk and the watcher live as long as the server: a walk forked out of it outlived a restart and wrote its
      // snapshot into the database the server had already closed (owner 2026-12-11).
      const forkScope = yield* Effect.scope

      const configuredHome = env('NOTRECODE_HOME')
      const home = configuredHome !== undefined && configuredHome !== '' ? configuredHome : (env('HOME') ?? '/')
      const cacheHome = Option.getOrNull(yield* Effect.serviceOption(RuntimeLocations))?.home
      const settings = {
        floorBytes: options.floorBytes ?? defaultFloorBytes,
        percentFloor: options.percentFloor ?? defaultPercentFloor,
        warn: options.warn ?? true,
        scan: options.scan ?? true,
        staleAfterMs: options.staleAfterMs ?? defaultStaleAfterMs,
        liveWriteMs: options.liveWriteMs ?? defaultLiveWriteMs,
        maxFiles: options.maxFiles ?? defaultMaxFiles,
        includeCaches: options.includeCaches ?? true,
      }
      const configuredRoots = yield* Ref.make(options.roots ?? [])

      const run = (command: string, args: ReadonlyArray<string>): Effect.Effect<string | undefined> =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner
              .spawn(ParsedCommand.make(command, args, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', forceKillAfter: '1 second' }))
              .pipe(Effect.option)
            if (Option.isNone(handle)) return undefined
            const collected = yield* Effect.all(
              [
                handle.value.stdout.pipe(
                  Stream.decodeText(),
                  Stream.runFold(
                    () => '',
                    (text, chunk) => (text.length >= 4096 ? text : text + chunk),
                  ),
                ),
                handle.value.exitCode,
              ],
              { concurrency: 'unbounded' },
            ).pipe(Effect.option, Effect.scoped)

            if (Option.isNone(collected)) return undefined
            const [stdout, exitCode] = collected.value
            return Number(exitCode) === 0 ? stdout : undefined
          }),
        ).pipe(Effect.catch(() => Effect.succeed(undefined)))

      const volume = (): Effect.Effect<{ path: string; totalBytes: number; availableBytes: number }, DiskFailure, Kernel> =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const host = yield* kernel.invokeEncoded('machine.metrics', {}).pipe(Effect.option)
          const decoded = decodeOr(host, HostDisk)
          const disk = decoded?.disk
          if (disk !== null && disk !== undefined) return { path: disk.path, totalBytes: disk.totalBytes, availableBytes: disk.availableBytes }
          const text = yield* run('df', ['-Pk', home])
          const parsed = text === undefined ? null : dfLine(text)
          if (parsed === null)
            return yield* new DiskFailure({
              message: 'the free space of this machine could not be read',
              hint: 'Load the host-monitor built-in (it answers `machine.metrics`), or check that `df` answers in a shell on this machine.',
            })

          return { path: home, ...parsed }
        })

      /** Every local thread's title, page by page: a workspace's thread is rarely among the 200 most recent. */
      const titleMap = () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const titles = new Map<string, string>()
          let cursor: string | null = null
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each page needs the previous page's cursor
          for (let page = 0; page < titlePagesCap; page++) {
            const answer: Option.Option<unknown> = yield* kernel
              .invokeEncoded('threads.list', { includeArchived: true, localOnly: true, limit: 200, ...(cursor === null ? {} : { cursor }) })
              .pipe(Effect.option)
            const decoded: typeof ThreadListAnswer.Type | undefined = decodeOr(answer, ThreadListAnswer)
            if (decoded === undefined) return titles
            for (const thread of decoded.threads) titles.set(thread.id, thread.title)
            if (decoded.next === null) return titles
            cursor = decoded.next
          }

          return titles
        })

      const knownCaches = () =>
        Effect.gen(function* () {
          const roots: Array<DiskRoot> = []
          const stores: Array<DiskStore> = []
          if (!settings.includeCaches) return { roots, stores }
          const storePath = (yield* run('pnpm', ['store', 'path']))?.trim().split('\n')[0]?.trim()
          if (storePath !== undefined && storePath !== '') {
            roots.push({ id: 'cache:pnpm-store', path: storePath, label: 'pnpm store', kind: 'store', source: 'cache' })
            stores.push({
              id: 'cache:pnpm-store',
              label: 'pnpm store',
              path: storePath,
              kind: 'package-store',
              sizeBytes: 0,
              reclaimableBytes: null,
              owner: 'pnpm store prune',
              hint: 'Removes packages no project uses; a later install downloads them again. Its own prune reports what it freed.',
            })
          }
          const compileCache = path.join(cacheHome ?? home, 'cache', 'node-compile')
          if (yield* fs.exists(compileCache).pipe(Effect.orElseSucceed(() => false))) {
            roots.push({ id: 'cache:node-compile', path: compileCache, label: 'Node compile cache', kind: 'store', source: 'cache' })
            stores.push({
              id: 'cache:node-compile',
              label: 'Node compile cache',
              path: compileCache,
              kind: 'compile-cache',
              sizeBytes: 0,
              reclaimableBytes: null,
              owner: 'a safe delete',
              hint: 'Node rebuilds it on the next run; deleting it costs one slower start.',
            })
          }

          return { roots, stores }
        })

      const workspaceRows = () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel.invokeEncoded('workspaces.list', {}).pipe(Effect.option)

          return decodeOr(answer, WorkspaceList) ?? []
        })

      const resolveRoots = () =>
        Effect.gen(function* () {
          const [workspaces, titles, caches, configured] = yield* Effect.all([workspaceRows(), titleMap(), knownCaches(), Ref.get(configuredRoots)], {
            concurrency: 'unbounded',
          })

          const workspaceRoots = workspaces.map((row): DiskRoot => ({
            id: `workspace:${row.thread}`,
            path: row.path,
            label:
              titles.get(row.thread) ??
              row.project
                .split('/')
                .filter(part => part !== '')
                .at(-1) ??
              row.thread,
            kind: 'thread',
            source: 'workspace',
            thread: row.thread,
          }))
          const configRoots = configured.map((root): DiskRoot => ({
            id: `config:${root.path}`,
            path: root.path,
            label:
              root.label ??
              root.path
                .split('/')
                .filter(part => part !== '')
                .at(-1) ??
              root.path,
            kind: root.kind ?? 'other',
            source: 'config',
          }))
          return [...workspaceRoots, ...configRoots, ...caches.roots]
        })

      /** The supervised processes, or null when nobody could list them: a guard must not read that as "none". */
      const listedProcesses = () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const answer = yield* kernel.invokeEncoded('processes.list', {}).pipe(Effect.option)

          return decodeOr(answer, ProcessList) ?? null
        })
      /** The same for a page that only shows them. */
      const processes = () => Effect.map(listedProcesses(), rows => rows ?? [])

      const scanState = yield* Ref.make<{ state: DiskUsage['scan']['state']; startedAt: number | null }>({ state: 'idle', startedAt: null })
      const scanning = yield* Ref.make(false)
      const warningArmed = yield* Ref.make(true)
      const watcherStarted = yield* Ref.make(false)

      /** The thread copies Leftovers calls safe, by path: the Storage panel's reclaimable set; none without Leftovers. */
      const safePaths = () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const listed = yield* kernel.invoke(leftoversList, { kinds: ['workspace'] })

          return new Set(safeCopiesOf(listed.items).map(copy => copy.path))
        }).pipe(Effect.orElseSucceed(() => new Set<string>()))

      /** The snapshot's threads whose copy is safe to reclaim, and the bytes removing them frees. */
      const reclaimable = (snapshot: DiskSnapshot | undefined) =>
        Effect.gen(function* () {
          if (snapshot === undefined) return { threads: [], bytes: 0 }
          const safe = yield* safePaths()
          const threads = snapshot.threads.filter(thread => safe.has(thread.path))

          return { threads, bytes: threads.reduce((sum, thread) => sum + thread.uniqueBytes, 0) }
        })

      /**
       * One crossing, one notice: publish when free space falls under the floor while armed, then disarm; resolve the same
       * dedupe key when it recovers and arm again. Called from every read and from the watcher, so whichever comes first
       * fires it and the second call is a no-op.
       */
      const checkWarning = (volumeValue: { path: string; totalBytes: number; availableBytes: number }, snapshot: DiskSnapshot | undefined) =>
        Effect.gen(function* () {
          if (options.watch === false) return
          const floor = floorOf(volumeValue)
          const low = volumeValue.availableBytes < floor
          const armed = yield* Ref.get(warningArmed)
          const dedupeKey = `disk.lowSpace:${volumeValue.path}`
          if (low && armed) {
            yield* Ref.set(warningArmed, false)
            const reclaimableBytes = (yield* reclaimable(snapshot)).bytes
            yield* asDiskProducer(
              NotificationKinds.publish({
                kind: lowSpaceKind,
                payload: { availableBytes: volumeValue.availableBytes, floorBytes: floor },
                audience: { _tag: 'Owner' },
                eventId: `disk.lowSpace:${volumeValue.path}:${String(WallClock.currentTimeMillis())}`,
                occurredAt: WallClock.currentTimeMillis(),
                subject: { kind: 'volume', id: volumeValue.path, label: volumeValue.path },
                title: `Low disk space: ${readable(volumeValue.availableBytes)} free`,
                body:
                  reclaimableBytes > 0
                    ? `${readable(volumeValue.availableBytes)} free, under the ${readable(floor)} floor. ${readable(reclaimableBytes)} is reclaimable from thread copies that hold no work; open Storage to see the receipt.`
                    : `${readable(volumeValue.availableBytes)} free, under the ${readable(floor)} floor. Open Storage to see what takes the space.`,
                groupKey: dedupeKey,
                dedupeKey,
              }),
              volumeValue.path,
            )
            return
          }
          if (!low && !armed) {
            yield* Ref.set(warningArmed, true)
            yield* asDiskProducer(
              NotificationKinds.resolve({ kind: lowSpaceKind, dedupeKey, resolution: 'resolved', resolvedAt: WallClock.currentTimeMillis() }),
              volumeValue.path,
            )
          }
        })

      /** The watcher: the warning must fire when nobody has the panel open, so it reads the volume on its own interval. */
      const watchOnce = () =>
        Effect.gen(function* () {
          const volumeValue = yield* volume().pipe(Effect.catch(() => Effect.succeed(null)))
          if (volumeValue === null) return
          yield* checkWarning(volumeValue, yield* store.load())
        })

      const handle = yield* KernelHandle
      const startWatcher = () =>
        Effect.gen(function* () {
          if (options.watch === false) return
          const started = yield* Ref.get(watcherStarted)
          if (started) return
          yield* Ref.set(watcherStarted, true)
          const interval = options.watchIntervalMs ?? 5 * 60_000
          yield* Effect.forkIn(watchOnce().pipe(repeatWhileCurrent(handle, interval, { waitFirst: true })), forkScope)
        })

      const runningProcess = (rows: ReadonlyArray<{ name: string; cwd: string; status: string }>, rootPath: string): string | null =>
        rows.find(row => row.status === 'running' && inside(row.cwd, rootPath))?.name ?? null

      const livenessState = (thread: DiskThread, running: string | null, now: number): DiskThreadState => {
        if (running !== null) return 'running'
        if (thread.lastWriteAt === null) return 'unknown'
        return now - thread.lastWriteAt < settings.liveWriteMs ? 'idle' : 'quiet'
      }

      const withLiveness = (
        threads: ReadonlyArray<DiskThread>,
        rows: ReadonlyArray<{ name: string; cwd: string; status: string }>,
        now: number,
      ): ReadonlyArray<DiskThread> =>
        threads.map(thread => {
          const running = runningProcess(rows, thread.path)
          const state = livenessState(thread, running, now)
          const checked = FolderCheck.activity({ running, lastWriteAt: thread.lastWriteAt, recent: state === 'idle', now })

          return { ...thread, state, checked, blocked: state === 'running' || state === 'idle' ? checked : null }
        })

      const buildThreads = (
        roots: ReadonlyArray<DiskRootUsage>,
        titles: ReadonlyMap<string, string>,
        rows: ReadonlyArray<{ name: string; cwd: string; status: string }>,
        now: number,
      ): ReadonlyArray<DiskThread> => {
        const threads = roots
          .filter(usage => usage.root.kind === 'thread' && usage.root.thread !== undefined)
          .map((usage): DiskThread => ({
            thread: usage.root.thread ?? '',
            title: titles.get(usage.root.thread ?? '') ?? usage.root.label,
            rootId: usage.root.id,
            path: usage.root.path,
            state: 'unknown',
            checked: 'last write unknown',
            blocked: null,
            sizeBytes: usage.sizeBytes,
            allocatedBytes: usage.sizeBytes,
            uniqueBytes: usage.uniqueBytes,
            sharedBytes: usage.sharedBytes,
            roles: usage.roles,
            lastWriteAt: usage.lastWriteMs,
            complete: usage.complete,
          }))
        return withLiveness(threads, rows, now)
      }

      const storesOf = (roots: ReadonlyArray<DiskRootUsage>, known: ReadonlyArray<DiskStore>): ReadonlyArray<DiskStore> =>
        known.map(storeRow => {
          const usage = roots.find(entry => entry.root.id === storeRow.id)
          return usage === undefined ? storeRow : { ...storeRow, sizeBytes: usage.sizeBytes }
        })

      const unattributedOf = (roots: ReadonlyArray<DiskRootUsage>): DiskSnapshot['unattributed'] =>
        roots
          .filter(usage => usage.root.kind === 'other' || usage.root.kind === 'artifacts')
          .map(usage => ({
            path: usage.root.path,
            label: usage.root.label,
            sizeBytes: usage.sizeBytes,
            hint: 'No plugin or thread claims this folder. “Assign this folder…” adds it as a labelled root.',
          }))

      const accuracyOf = () =>
        Effect.gen(function* () {
          if (globalThis.process?.platform !== 'linux')
            return {
              accuracy: 'estimated' as const,
              uncertainty: 'this volume can share bytes between copies (APFS clones), which a walk cannot see; unique sizes are an upper bound',
            }
          const text = yield* run('stat', ['-f', '-c', '%T', home])

          const type = text?.trim().toLowerCase() ?? ''
          return type.includes('btrfs') || type.includes('xfs') || type.includes('apfs') || type.includes('overlay')
            ? {
                accuracy: 'estimated' as const,
                uncertainty: `the filesystem ${type} can share bytes between copies (reflinks), which a walk cannot see; unique sizes are an upper bound`,
              }
            : { accuracy: 'exact' as const, uncertainty: null }
        })

      const runScan = () =>
        Effect.gen(function* () {
          const startedAt = WallClock.currentTimeMillis()
          yield* Ref.set(scanState, { state: 'running', startedAt })
          const [roots, rows, titles, caches] = yield* Effect.all([resolveRoots(), processes(), titleMap(), knownCaches()], { concurrency: 'unbounded' })
          const walkAccuracy = yield* accuracyOf()
          const clones = walkAccuracy.accuracy === 'estimated'
          const request = { roots, maxFiles: settings.maxFiles, deferDependencies: clones }
          const walk = yield* walkChild === undefined
            ? walkRoots(request).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
            : walkChild(request)
          // A volume that clones: ask the filesystem which blocks each root alone holds, so unique bytes are what a removal frees.
          const probed = clones
            ? yield* probeClones({ paths: walk.roots.map(usage => usage.root.path) }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              )
            : new Map()
          const measuredRoots = walk.roots.map(usage => withClones(usage, probed))
          const everyRootProbed = walk.roots.length > 0 && walk.roots.every(usage => (probed.get(usage.root.path)?.unknownBytes ?? 1) === 0)
          const accuracy = everyRootProbed ? { accuracy: 'exact' as const, uncertainty: null } : walkAccuracy
          const now = WallClock.currentTimeMillis()
          const snapshot: DiskSnapshot = {
            at: now,
            elapsedMs: now - startedAt,
            files: walk.files,
            dirs: walk.dirs,
            truncated: measuredRoots.some(usage => !usage.complete),
            accuracy: accuracy.accuracy,
            uncertainty: accuracy.uncertainty,
            roots: measuredRoots,
            threads: buildThreads(measuredRoots, titles, rows, now),
            stores: storesOf(measuredRoots, caches.stores),
            unattributed: unattributedOf(measuredRoots),
            errors: walk.errors,
          }
          yield* store.save(snapshot, walk.links)
          yield* Ref.set(scanState, { state: snapshot.errors.length > 0 || snapshot.truncated ? 'partial' : 'done', startedAt })
        }).pipe(
          Effect.catch(cause =>
            Effect.gen(function* () {
              yield* Ref.set(scanState, { state: 'failed', startedAt: null })
              yield* Effect.logWarning('the disk walk failed; the previous snapshot stays', cause)
            }),
          ),
          Effect.ensuring(Ref.set(scanning, false)),
        )

      const startScan = () =>
        Effect.gen(function* () {
          const busy = yield* Ref.get(scanning)
          if (busy) {
            const current = yield* Ref.get(scanState)
            return { state: current.state, startedAt: current.startedAt ?? WallClock.currentTimeMillis() }
          }
          yield* Ref.set(scanning, true)
          const startedAt = WallClock.currentTimeMillis()
          yield* Ref.set(scanState, { state: 'queued', startedAt })
          if (options.inlineScan === true) {
            yield* runScan()
            const finished = yield* Ref.get(scanState)
            return { state: finished.state, startedAt: finished.startedAt ?? startedAt }
          }
          yield* Effect.forkIn(runScan(), forkScope)

          return { state: 'queued' as const, startedAt }
        })

      const floorOf = (volumeValue: { totalBytes: number }) => Math.max(settings.floorBytes, Math.round((volumeValue.totalBytes * settings.percentFloor) / 100))

      /** The thread roots whose folder is gone, read now rather than from the last walk: a forgotten one leaves at once. */
      const goneOf = (roots: ReadonlyArray<DiskRoot>) =>
        Effect.forEach(
          roots.filter(root => root.kind === 'thread' && root.thread !== undefined),
          root =>
            Effect.map(fs.exists(root.path).pipe(Effect.orElseSucceed(() => true)), exists =>
              exists ? [] : [{ thread: root.thread ?? '', title: root.label, path: root.path }],
            ),
          { concurrency: 16 },
        ).pipe(Effect.map(found => found.flat()))

      const usage = (): Effect.Effect<DiskUsage, DiskFailure, Kernel> =>
        Effect.gen(function* () {
          const volumeValue = yield* volume()
          const roots = yield* resolveRoots()
          const gone = yield* goneOf(roots)
          const loaded = yield* store.load()
          if (loaded === undefined && settings.scan) yield* startScan()
          const snapshot = loaded ?? (yield* store.load())
          yield* startWatcher()
          yield* checkWarning(volumeValue, snapshot)
          const ledger = yield* store.ledger()
          if (snapshot === undefined) {
            const current = yield* Ref.get(scanState)
            return {
              volume: { ...volumeValue, floorBytes: floorOf(volumeValue) },
              threads: [],
              stores: [],
              unattributed: [],
              gone,
              scan: {
                state: current.state,
                mode: 'cached',
                at: null,
                startedAt: current.startedAt,
                elapsedMs: null,
                files: 0,
                dirs: 0,
                roots: roots.map(root => ({ rootId: root.id, at: null })),
                errors: [],
                truncated: false,
                accuracy: 'estimated',
                uncertainty: 'nothing has been walked yet',
              },
              ledger,
              roots,
            }
          }
          const now = WallClock.currentTimeMillis()
          const stale = now - snapshot.at > settings.staleAfterMs
          if (stale && settings.scan) yield* startScan()
          const rows = yield* processes()
          const current = yield* Ref.get(scanState)
          const gonePaths = new Set(gone.map(row => row.path))
          // Titles are read now, so a thread renamed or a title the walk missed shows without a rescan.
          const labels = new Map(roots.map(root => [root.id, root.label]))
          const threads = snapshot.threads
            .filter(thread => !gonePaths.has(thread.path))
            .map(thread => ({ ...thread, title: labels.get(thread.rootId) ?? thread.title }))

          return {
            volume: { ...volumeValue, floorBytes: floorOf(volumeValue) },
            threads: withLiveness(threads, rows, now),
            stores: snapshot.stores,
            unattributed: snapshot.unattributed,
            gone,
            scan: {
              state: current.state === 'idle' ? (stale ? 'partial' : 'done') : current.state,
              mode: 'cached',
              at: snapshot.at,
              startedAt: current.startedAt,
              elapsedMs: snapshot.elapsedMs,
              files: snapshot.files,
              dirs: snapshot.dirs,
              roots: roots.map(root => ({ rootId: root.id, at: snapshot.roots.some(usageRow => usageRow.root.id === root.id) ? snapshot.at : null })),
              errors: snapshot.errors,
              truncated: snapshot.truncated,
              accuracy: snapshot.accuracy,
              uncertainty: snapshot.uncertainty,
            },
            ledger,
            roots,
          }
        })

      /** The shared-store receipt; workspaces are Leftovers' to remove (one eligibility rule for every path). */
      const previewOf = (ids: ReadonlyArray<string>): Effect.Effect<DiskReceipt, DiskFailure, Kernel> =>
        Effect.gen(function* () {
          const snapshot = yield* store.load()
          if (snapshot === undefined)
            return yield* new DiskFailure({
              message: 'nothing has been walked yet, so there is no preview to show',
              hint: 'Run `notre disk scan`, or open the Storage panel once so the first walk starts.',
            })

          return previewPrune({ ids, stores: snapshot.stores, scannedAt: snapshot.at, staleAfterMs: settings.staleAfterMs })
        })

      const reclaim = (input: { ids: ReadonlyArray<string>; expectedFreeBytes: number }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          if (!Participants.actsAsPerson(invocation.participant))
            return yield* new DiskReclaimRefused({
              reason: 'not-a-person',
              message: 'only a person can prune the shared store',
              hint: 'Ask the person to run it: `notre disk reclaim --id <store> --yes`, or the Storage panel’s Reclaim button.',
            })
          const receipt = yield* previewOf(input.ids).pipe(
            Effect.catch(error => Effect.fail(new DiskReclaimRefused({ reason: 'failed', message: error.message, hint: error.hint }))),
          )
          if (receipt.expectedFreeBytes !== input.expectedFreeBytes)
            return yield* new DiskReclaimRefused({
              reason: 'expected-bytes',
              message: `the selection changed since the preview: it would free ${receipt.expectedFreeBytes} bytes now, not ${input.expectedFreeBytes}`,
              hint: 'Preview again and confirm the new receipt.',
            })
          if (receipt.items.length === 0)
            return yield* new DiskReclaimRefused({
              reason: 'not-found',
              message: 'nothing in the selection can be pruned',
              hint: 'Preview a shared store the last walk measured: `notre disk` lists them.',
            })
          const before = yield* volume().pipe(
            Effect.catch(error => Effect.fail(new DiskReclaimRefused({ reason: 'failed', message: error.message, hint: error.hint }))),
          )
          const removed: Array<{ id: string; label: string; bytes: number }> = []
          const failed: Array<{ id: string; label: string; reason: string; hint: string }> = []
          // One prune at a time: the store's own command is the unit of work, and each receipt row reports its own result.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one store prune per receipt row
          for (const item of receipt.items) {
            const text = yield* run('pnpm', ['store', 'prune'])
            if (text === undefined)
              failed.push({
                id: item.id,
                label: item.label,
                reason: 'pnpm store prune did not answer',
                hint: 'Run `pnpm store prune` in a shell to see the error.',
              })
            else removed.push({ id: item.id, label: item.label, bytes: item.uniqueBytes })
          }
          const after = yield* volume().pipe(
            Effect.catch(error => Effect.fail(new DiskReclaimRefused({ reason: 'failed', message: error.message, hint: error.hint }))),
          )
          const freedBytes = Math.max(0, after.availableBytes - before.availableBytes)
          const promisedBytes = receipt.expectedFreeBytes
          yield* store.appendLedger({ at: WallClock.currentTimeMillis(), kind: 'store-prune', items: removed.length, promisedBytes, freedBytes })

          const result: DiskReclaimResult = { kind: 'store-prune', removed, failed, promisedBytes, freedBytes }
          return result
        })

      /** The bytes of named real paths, from the last walk; a path it did not measure answers null, never 0. */
      const sizesOf = (paths: ReadonlyArray<string>): Effect.Effect<{ sizes: ReadonlyArray<DiskSize> }, never, Kernel> =>
        Effect.gen(function* () {
          const snapshot = yield* store.load()

          const byPath = new Map((snapshot?.roots ?? []).map(usage => [usage.root.path, usage]))
          return {
            sizes: paths.map(path => {
              const usage = byPath.get(path)
              return {
                path,
                sizeBytes: usage?.sizeBytes ?? null,
                uniqueBytes: usage?.uniqueBytes ?? null,
                measuredAt: snapshot?.at ?? null,
                estimated: (snapshot?.accuracy ?? 'estimated') === 'estimated',
              } satisfies DiskSize
            }),
          }
        })

      /** One liveness judgement for every panel: fail closed, with the process that holds it when one does. */
      const livenessOf = (at: string) =>
        Effect.gen(function* () {
          const rows = yield* listedProcesses()
          const holder = rows?.find(row => row.status === 'running' && inside(row.cwd, at))
          if (holder !== undefined) return { state: 'in-use' as const, by: holder.name, pid: holder.pid }
          const snapshot = yield* store.load()

          if (rows === null || snapshot === undefined) return { state: 'unknown' as const, by: null, pid: null }
          const thread = snapshot.threads.find(row => row.path === at)
          // A folder the walk did not measure, or not to its end, says nothing about who wrote in it.
          if (thread === undefined || !thread.complete) return { state: 'unknown' as const, by: null, pid: null }
          const wroteRecently = thread.lastWriteAt !== null && WallClock.currentTimeMillis() - thread.lastWriteAt < settings.liveWriteMs
          if (wroteRecently)
            return {
              state: 'in-use' as const,
              by: `written ${Math.max(1, Math.round((WallClock.currentTimeMillis() - (thread.lastWriteAt ?? WallClock.currentTimeMillis())) / 60_000))} minutes ago`,
              pid: null,
            }
          // Writes since the walk are unseen: once it is older than the window, "nobody wrote lately" is not known any more.
          const walkedLately = settings.liveWriteMs === 0 || WallClock.currentTimeMillis() - snapshot.at < settings.liveWriteMs
          return { state: walkedLately ? ('idle' as const) : ('unknown' as const), by: null, pid: null }
        })

      const headroom = (needBytes: number) =>
        Effect.gen(function* () {
          const volumeValue = yield* volume()
          const snapshot = yield* store.load()

          const floor = floorOf(volumeValue)
          const safe = yield* reclaimable(snapshot)
          const fits = volumeValue.availableBytes - needBytes > floor
          const candidate = safe.threads.toSorted((left, right) => right.uniqueBytes - left.uniqueBytes)[0]

          return {
            fits,
            availableBytes: volumeValue.availableBytes,
            floorBytes: floor,
            reclaimableBytes: safe.bytes,
            suggestion:
              fits || candidate === undefined
                ? null
                : `Reclaim “${candidate.title}” (${Math.max(1, Math.round(candidate.uniqueBytes / 1024 ** 2))} MB, ${candidate.checked}) to make room; \`notre disk preview --id ${candidate.thread}\` shows the receipt.`,
          }
        })

      const assignRoot = (input: { path: string; label?: string; kind?: DiskRoot['kind'] }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const absolute = path.resolve(input.path)
          const current = yield* Ref.get(configuredRoots)
          const base = { path: absolute }
          const withLabel = input.label === undefined ? base : { ...base, label: input.label }
          const rootSetting = input.kind === undefined ? withLabel : { ...withLabel, kind: input.kind }
          const next = [...current.filter(root => root.path !== absolute), rootSetting]
          const answer = yield* Participants.asPartOf('disk')(
            kernel.invokeEncoded('config.set', { key: 'disk.roots', value: next, scope: 'installation' }),
          ).pipe(Effect.option)
          if (Option.isNone(answer))
            return yield* new DiskFailure({
              message: 'the new root could not be saved',
              hint: 'Load the config built-in (it serves `config.set`), or run `notre config set disk.roots <json>` with the roots you want.',
            })
          yield* Ref.set(configuredRoots, next)

          return {
            root: {
              id: `config:${absolute}`,
              path: absolute,
              label:
                input.label ??
                absolute
                  .split('/')
                  .filter(part => part !== '')
                  .at(-1) ??
                absolute,
              kind: input.kind ?? ('other' as const),
              source: 'config' as const,
            },
          }
        })

      return [
        ...(cacheHome && path.isAbsolute(cacheHome) && settings.includeCaches ? cacheLeftovers(cacheHome, fs, path, options) : []),
        contribute(diskRoots).impl({ name: 'plugins', strength: 'default', run: () => Effect.map(resolveRoots(), roots => ({ roots })) }),
        contribute(diskUsage).impl({ name: 'snapshot', strength: 'default', run: () => usage().pipe(Effect.withSpan('disk usage read')) }),
        contribute(diskScan).impl({ name: 'background', strength: 'default', run: () => startScan() }),
        contribute(diskPreview).impl({ name: 'receipt', strength: 'default', run: input => previewOf(input.ids) }),
        contribute(diskReclaim).impl({
          name: 'owner-operations',
          strength: 'default',
          run: input => reclaim({ ids: input.ids, expectedFreeBytes: input.expectedFreeBytes }),
        }),
        contribute(diskSizes).impl({ name: 'snapshot', strength: 'default', run: input => sizesOf(input.paths) }),
        contribute(diskLiveness).impl({ name: 'processes', strength: 'default', run: input => livenessOf(input.path) }),
        contribute(diskHeadroom).impl({ name: 'volume', strength: 'default', run: input => headroom(input.needBytes) }),
        contribute(diskRootAssign).impl({ name: 'config', strength: 'default', run: input => assignRoot(input) }),
        contributeUi({ plugin: 'disk', entries: diskUi }),
        whenLoaded(
          contribute(leftoversRemove).around({
            name: 'disk-freed',
            wrap: next => input =>
              Effect.gen(function* () {
                const before = yield* volume().pipe(Effect.option)
                const result = yield* next(input)
                const after = yield* volume().pipe(Effect.option)
                if (Option.isNone(before) || Option.isNone(after)) return result
                const removedThreads = new Set(
                  result.outcomes.flatMap(outcome => (outcome.removed && outcome.id.startsWith('workspace:') ? [outcome.id.slice('workspace:'.length)] : [])),
                )
                const snapshot = yield* store.load()
                const promisedBytes = (snapshot?.threads ?? [])
                  .filter(thread => removedThreads.has(thread.thread))
                  .reduce((sum, thread) => sum + thread.uniqueBytes, 0)
                const freedBytes = Math.max(0, after.value.availableBytes - before.value.availableBytes)
                yield* store.appendLedger({
                  at: WallClock.currentTimeMillis(),
                  kind: 'workspace-remove',
                  items: removedThreads.size,
                  promisedBytes,
                  freedBytes,
                })

                return { ...result, freedBytes }
              }).pipe(Effect.withSpan('disk freed measure')),
          }),
        ),
        whenLoaded(exposeTools({ name: 'disk', entries: diskExposureEntries })),
      ]
    }),
  })
