import { Effect, FileSystem, Option, Path, Redacted } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { LandingQueueUnavailable } from './contracts.ts'
import type { QueueConfig } from './landing-config.ts'
import { type HostLedger, LedgerFormat, type LedgerRow, makeLandingLedger } from './landing-ledger.ts'
import { makeSharedLandingLedger, markerName, type SharedLedger, SharedMarkers } from './landing-ledger-shared.ts'
import type { LandingStore } from './landing-store.ts'
import { makeHttpLandingStore } from './landing-store-http.ts'
import { makeLocalLandingStore } from './landing-store-local.ts'
import { eventPage } from './landing-store-model.ts'

/**
 * Which ledger a queue folder is on (plans/work/shared-landing-store.md S5): its own `ledger.tsv`, or the shared store
 * `landing_store` names. Two things must agree, the key in landq.conf and the marker `landq.sh share` leaves beside the
 * ledger, so neither a pasted line of configuration nor a lost one splits a queue in two: every mismatch is refused with
 * the command that settles it.
 */

type Shared = Option.Option.Value<QueueConfig['sharedStore']>
type QueuePlace = Pick<QueueConfig, 'conf' | 'directory' | 'landers' | 'sharedStore'>

const no = (message: string, hint: string) => new LandingQueueUnavailable({ message, hint })
const unreadable = (error: { readonly message: string }) =>
  no(`the queue folder could not be used: ${error.message}`, 'Check that this machine can read and write it.')

/** The folder a `file://` store is: two workers on one machine, or on one mount, need no server between them. */
const folderOf = (url: string) => (url.startsWith('file://') ? Option.some(decodeURIComponent(url.slice('file://'.length))) : Option.none<string>())

/** The store behind `landing_store`: a folder, or a server with the token its file holds (never printed, never an argument). */
export const openSharedStore = Effect.fnUntraced(function* (
  shared: Shared,
): Effect.fn.Return<LandingStore, LandingQueueUnavailable, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const folder = folderOf(shared.url)
  if (Option.isSome(folder)) return yield* makeLocalLandingStore({ directory: folder.value }).pipe(Effect.mapError(unreadable))
  if (Option.isNone(shared.tokenFile))
    return yield* no(
      `landing_store ${shared.url} needs a token`,
      'Put the token in a file only you can read (chmod 600) and name it as landing_store_token in landq.conf.',
    )
  const file = shared.tokenFile.value
  const token = (yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))).trim()
  if (token === '')
    return yield* no(
      `the landing store's token file ${file} is missing or empty`,
      'Write the token there (chmod 600), or correct landing_store_token in landq.conf.',
    )

  return yield* makeHttpLandingStore({ url: shared.url, token: Redacted.make(token) }).pipe(Effect.provide(FetchHttpClient.layer))
})

/** The shared ledger of this queue folder, or none while it keeps its own. */
export const openSharedLedger = Effect.fnUntraced(function* (config: QueuePlace) {
  const marker = yield* SharedMarkers.read(config.directory)
  if (Option.isNone(config.sharedStore)) {
    if (Option.isNone(marker)) return Option.none<SharedLedger>()
    return yield* no(
      `this queue is shared through ${marker.value.url}, and ${config.conf} names no landing_store`,
      `Put landing_store=${marker.value.url} back, then run \`landq.sh unshare\` to leave the shared store.`,
    )
  }
  const shared = config.sharedStore.value
  if (Option.isNone(marker))
    return yield* no(
      `${config.conf} names the landing store ${shared.url}, and this queue is not on it yet`,
      'Run `landq.sh share` to move it there, or remove landing_store.',
    )
  if (marker.value.url !== shared.url)
    return yield* no(
      `this queue is shared through ${marker.value.url}, and ${config.conf} names ${shared.url}`,
      `Set landing_store=${marker.value.url}, run \`landq.sh unshare\`, then change the key and run \`landq.sh share\`.`,
    )
  const store = yield* openSharedStore(shared)

  return Option.some<SharedLedger>(
    yield* makeSharedLandingLedger({ directory: config.directory, store, landers: config.landers }).pipe(Effect.mapError(unreadable)),
  )
})

/** The ledger a queue command and the consumer write: the shared one when `landq.sh share` is in force, else the file. */
export const openLandingLedger = Effect.fnUntraced(function* (config: QueuePlace) {
  const shared = yield* openSharedLedger(config)
  const ledger: HostLedger = Option.isSome(shared) ? shared.value : yield* makeLandingLedger({ directory: config.directory })

  return { ledger, leases: Option.map(shared, found => found.leases) }
})

const named = (config: QueuePlace) =>
  Option.match(config.sharedStore, {
    onNone: () =>
      Effect.fail(
        no(`${config.conf} names no landing_store`, 'Add landing_store=<url> (and landing_store_token=<file> for a server), then run the command again.'),
      ),
    onSome: Effect.succeed,
  })

/** Both moves change which ledger is the true one, so no consumer may be writing: its lock says so. */
const requireStopped = Effect.fnUntraced(function* (config: QueuePlace) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (yield* fs.exists(path.join(config.directory, 'consumer.lock')).pipe(Effect.mapError(unreadable)))
    return yield* no(
      'a consumer holds this queue',
      'Stop it once its lanes are idle (`landq.sh status`); `landq.sh unlock` clears the lock of one that is gone.',
    )
})

const lastEvent = Effect.fnUntraced(function* (store: LandingStore) {
  let cursor = 0
  let full = true
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each page starts where the last one ended
  while (full) {
    const page = yield* store.events(cursor)
    cursor = page.at(-1)?.id ?? cursor
    full = page.length === eventPage
  }

  return cursor
})

const isWaiting = (row: LedgerRow): row is LedgerRow & { readonly state: 'queued' | 'held' } => row.state === 'queued' || row.state === 'held'

type ShareResult =
  | { readonly _tag: 'AlreadyShared' }
  /** An empty ledger follows the store from its first row. */
  | { readonly _tag: 'Joined' }
  /** This ledger's waiting lines and numbers moved to the store. */
  | { readonly _tag: 'Moved'; readonly lines: number; readonly nextSeq: number }

/**
 * `landq.sh share`: this queue goes on the shared store. A queue with a past moves its waiting lines and its next number
 * there; an empty one joins. Lines the store holds that this ledger does not know are named and kept, unless `replace`.
 */
export const shareQueue = Effect.fn('landing queue share')(function* (config: QueuePlace, options: { readonly replace: boolean; readonly by: string }) {
  const shared = yield* named(config)
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const marker = yield* SharedMarkers.read(config.directory)
  if (Option.isSome(marker)) {
    if (marker.value.url === shared.url) return { _tag: 'AlreadyShared' } satisfies ShareResult
    return yield* no(
      `this queue is already shared through ${marker.value.url}`,
      `Set landing_store=${marker.value.url}, run \`landq.sh unshare\`, then share it again.`,
    )
  }
  if (Option.exists(folderOf(shared.url), folder => path.resolve(folder) === path.resolve(config.directory)))
    return yield* no('landing_store names this queue’s own folder', 'Name another folder: the store keeps its own ledger, and this one becomes a copy of it.')
  yield* requireStopped(config)
  const store = yield* openSharedStore(shared)
  const files = yield* makeLandingLedger({ directory: config.directory }).pipe(Effect.mapError(unreadable))
  const result = yield* files.withSeqLock(
    Effect.gen(function* () {
      const text = yield* fs.readFileString(files.file).pipe(Effect.mapError(unreadable))
      const mark = (cursor: number) => SharedMarkers.write(config.directory, { url: shared.url, cursor, syncedAt: 0 }).pipe(Effect.mapError(unreadable))
      if (text.trim() === '') {
        // Asked before the marker is written: a wrong token or address must not leave a queue that follows nothing.
        yield* store.snapshot
        yield* mark(0)
        return { _tag: 'Joined' } satisfies ShareResult
      }
      const latest = LedgerFormat.inQueueOrder(LedgerFormat.rows(text))
      const running = latest.filter(row => row.state === 'running')
      if (running.length > 0)
        return yield* no(
          `${String(running.length)} line(s) still read as running: ${running.map(row => `${String(row.seq)} ${row.branch}`).join(', ')}`,
          'Start the consumer once more so it finishes or requeues them, stop it, then share the queue.',
        )
      const lines = latest.filter(isWaiting).map(row => ({ seq: row.seq, branch: row.branch, state: row.state, detail: row.detail }))
      const nextSeq = LedgerFormat.nextSeq(text)
      const there = (yield* store.snapshot).lines.filter(line => !lines.some(mine => mine.seq === line.seq && mine.branch === line.branch))
      if (there.length > 0 && !options.replace)
        return yield* no(
          `the store holds ${String(there.length)} open line(s) this ledger does not: ${there.map(line => `${String(line.seq)} ${line.branch} (${line.state})`).join(', ')}`,
          'To join that queue instead, move ledger.tsv aside and share again; to end those lines and bring this queue, add --replace.',
        )
      const cursor = yield* lastEvent(store)
      const answer = yield* store.adopt({ by: options.by, nextSeq, lines })
      if (answer._tag === 'InUse')
        return yield* no(
          answer.leases > 0
            ? `the store has ${String(answer.leases)} batch(es) gating now`
            : `the store already gave out numbers up to ${String(answer.nextSeq - 1)}, this ledger only up to ${String(nextSeq - 1)}`,
          answer.leases > 0
            ? 'Stop the other machines’ consumers and let their gates end, then retry.'
            : 'This ledger is the older one: move ledger.tsv aside and share again to join the store’s queue.',
        )
      yield* mark(cursor)

      return { _tag: 'Moved', lines: lines.length, nextSeq } satisfies ShareResult
    }),
  )
  yield* (yield* makeSharedLandingLedger({ directory: config.directory, store, landers: config.landers }).pipe(Effect.mapError(unreadable))).sync

  return result
})

/**
 * `landq.sh unshare`: the way back. The copy takes the store's last rows and is this queue's own ledger again. `offline`
 * is for a store that will not answer: the copy as it stands is kept, and a line it last saw running waits again.
 */
export const unshareQueue = Effect.fn('landing queue unshare')(function* (config: QueuePlace, options: { readonly offline: boolean }) {
  const shared = yield* named(config)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (Option.isNone(yield* SharedMarkers.read(config.directory))) return { _tag: 'NotShared' as const }
  yield* requireStopped(config)
  const leave = fs.remove(path.join(config.directory, markerName)).pipe(Effect.mapError(unreadable))
  if (options.offline) {
    const files = yield* makeLandingLedger({ directory: config.directory }).pipe(Effect.mapError(unreadable))
    const running = (yield* files.latest.pipe(Effect.mapError(unreadable))).filter(row => row.state === 'running')
    yield* Effect.forEach(running, row => files.append(row.seq, row.branch, 'queued', 'requeued: this queue left the shared store without its answer'), {
      discard: true,
    }).pipe(Effect.mapError(unreadable))
    yield* leave
    return { _tag: 'Left' as const, requeued: running.length }
  }
  const store = yield* openSharedStore(shared)
  const leases = (yield* store.snapshot).leases
  if (leases.length > 0)
    return yield* no(
      `the store has ${String(leases.length)} batch(es) gating: ${leases.map(lease => `${lease.id} on ${lease.host}`).join(', ')}`,
      `Stop every machine's consumer and wait for the last lease to end (at ${LedgerFormat.time(Math.max(...leases.map(lease => lease.expiresAt)))} at the latest), then retry; \`--offline\` leaves without asking the store.`,
    )
  yield* (yield* makeSharedLandingLedger({ directory: config.directory, store, landers: config.landers }).pipe(Effect.mapError(unreadable))).sync
  yield* leave

  return { _tag: 'Left' as const, requeued: 0 }
})
