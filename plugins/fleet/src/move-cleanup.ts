import { Host, ParsedCommand } from '@notrecode/host'
import { Digest } from 'effect/crypto'
import { ChildProcessSpawner } from 'effect/process'
import { Clock, Effect, FileSystem, Option, Path, Schema, Semaphore, Stream } from 'effect'
import { KeptPictures } from './kept-pictures.ts'

/**
 * What one execution epoch of a worker owns, and what the next epoch may remove.
 *
 * A worker reaps nothing because a pid looks familiar: every process, run root, move spool and handle it acquires is
 * written to a ledger in its own home first, and a reap only takes a record whose proof still holds — a pid whose live
 * command line still contains the one recorded at start, or a path whose marker this worker wrote naming that exact
 * path. The ledger is what makes a crash recoverable: a daemon that dies mid-turn leaves its snapshot root, its move
 * spool and the process it started behind, and the next `runWorker` opens a fresh epoch over the same ledger and stops
 * the old one before it serves a frame.
 *
 * The rule the whole module exists for: a resource of another epoch is reaped only after this machine can prove what it
 * is; a source that did not acknowledge is `pending`, never `drained`, and nothing of it is touched.
 */

/** The kinds of thing an epoch acquires, and the ledger can therefore prove. */
const CleanupKind = Schema.Literals(['process', 'root', 'spool', 'route', 'port', 'reservation', 'wake'])
type CleanupKind = typeof CleanupKind.Type

/** One row of a worker's cleanup ledger: what it acquired, under which epoch, and how a reap can prove it is that thing. */
export const CleanupEntry = Schema.Struct({
  /** `<kind>:<key>`: the record a receipt names and a reap takes. */
  id: Schema.String,
  kind: CleanupKind,
  /** The worker this resource belongs to; a move's source is recorded too, because its residue lands on this home. */
  worker: Schema.String,
  /** The execution epoch that acquired it: `<worker>:<generation>`. */
  epoch: Schema.String,
  title: Schema.String,
  /** The pid of the process or process group it started; null for a path. */
  pid: Schema.NullOr(Schema.Int),
  /** The command line recorded at start: a pid is signalled only while its live command line still contains it. */
  command: Schema.NullOr(Schema.String),
  /** The path it owns: a run root, a move spool, a handle file. */
  path: Schema.NullOr(Schema.String),
  /** The marker this worker wrote for it; its content names the record and the path, so a folder is never guessed. */
  marker: Schema.NullOr(Schema.String),
  /** Epoch milliseconds it was acquired. */
  acquiredAt: Schema.Int,
})
export type CleanupEntry = typeof CleanupEntry.Type

/** What one record's reap did, or why it did not: every state but `reaped` keeps the record. */
export const CleanupReceipt = Schema.Struct({
  id: Schema.String,
  kind: CleanupKind,
  epoch: Schema.String,
  state: Schema.Literals(['reaped', 'kept', 'pending', 'refused']),
  message: Schema.String,
})
export type CleanupReceipt = typeof CleanupReceipt.Type

/**
 * One reconcile pass. `drained` is the only green answer: every old epoch's live resource is verified stopped and its
 * residue resolved. `pending` means visits are left (a bounded pass) or a source did not acknowledge; `blocked` means
 * something could not be proven and a person has to look at it.
 */
export const CleanupReport = Schema.Struct({
  worker: Schema.String,
  epoch: Schema.String,
  state: Schema.Literals(['drained', 'pending', 'blocked']),
  receipts: Schema.Array(CleanupReceipt),
})
export type CleanupReport = typeof CleanupReport.Type

class CleanupError extends Schema.TaggedError<CleanupError>()('CleanupError', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What a starter records when it acquires something that outlives the call that started it. */
export interface CleanupAcquire {
  readonly kind: CleanupKind
  readonly key: string
  readonly title: string
  readonly pid?: number | null
  readonly command?: string | null
  readonly path?: string | null
  /** The worker whose resource this is, when it is not this one (a move's source). Default: this worker. */
  readonly worker?: string
  /** The epoch that acquired it. Default: this instance's. */
  readonly epoch?: string
}

/** What one reconcile pass is allowed to do. */
export interface ReconcileInput {
  /**
   * Records to keep whatever their epoch: a recovery artifact pin, by id or by path. A pinned record is `kept`, not
   * reaped, and does not keep the pass from being `drained`: a checkpoint is retained content, not a live resource.
   */
  readonly keep?: ReadonlyArray<string>
  /**
   * The worker a move came from. `reachable: false` holds every one of its records `pending` and reaps none of them:
   * an unreachable source is fenced, never verified clean.
   */
  readonly source?: { readonly worker: string; readonly reachable: boolean }
  /** How many records one pass visits, oldest first. Default 50: a reap is bounded work on a machine under pressure. */
  readonly limit?: number
  /** How long a stopped process gets between SIGTERM and SIGKILL. Default 2000 ms. */
  readonly graceMs?: number
}

interface ReleaseOutcome {
  readonly id: string
  readonly released: boolean
}

/** One worker's cleanup ledger: the records it owns, the epoch it serves under, and the pass that reaps older ones. */
interface MoveCleanup {
  readonly worker: string
  readonly epoch: string
  readonly entries: Effect.Effect<ReadonlyArray<CleanupEntry>, CleanupError>
  readonly acquire: (input: CleanupAcquire) => Effect.Effect<CleanupEntry, CleanupError>
  readonly release: (id: string) => Effect.Effect<ReleaseOutcome, CleanupError>
  readonly reconcile: (input?: ReconcileInput) => Effect.Effect<CleanupReport, CleanupError>
}

export interface MoveCleanupDeps {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** The worker's home: a reaped path outside it is refused, so a bad record can never delete another checkout. */
  readonly homeDirectory: string
  /** The files the coordinator sent, named by hash: a picture that is not among them was made here and is kept. */
  readonly blobDirectory: string
  readonly worker: string
}

const Ledger = Schema.Array(CleanupEntry)
const decodeLedger = Schema.decodeUnknownEffect(Schema.fromJsonString(Ledger))
const Generation = Schema.Struct({ generation: Schema.Int })
const decodeGeneration = Schema.decodeUnknownOption(Schema.fromJsonString(Generation))

const failure = (message: string, hint: string) => new CleanupError({ message, hint })

/** A recorded path is deleted only inside the worker's own home: a bad record must not reach another checkout. */
const insideHome = (path: Path.Path, home: string, resolved: string): boolean => {
  const back = path.relative(home, resolved)
  return back !== '' && !back.startsWith('..') && !path.isAbsolute(back)
}

/** The command line the operating system reports for `pid`, or `None` when it no longer runs (or cannot be read). */
const liveCommand = Effect.fn('live command')(function* (spawner: Effect.Success<typeof ChildProcessSpawner.ChildProcessSpawner>, pid: number) {
  const output = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ParsedCommand.make('ps', ['-p', String(pid), '-o', 'command='], { stdin: 'ignore', forceKillAfter: '2 seconds' }))
      const [code, text] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })

      return { code: Number(code), text: (text ?? '').trim() }
    }),
  ).pipe(Effect.option)

  if (Option.isNone(output)) return Option.none<string>()
  if (output.value.code !== 0 || output.value.text === '') return Option.none<string>()
  return Option.some(output.value.text)
})

/**
 * Opens the cleanup ledger of one worker home under a fresh epoch. Every open is a new generation, because every open
 * is a daemon start: the records already in the ledger are what the daemon that died before it left behind.
 */
export const makeMoveCleanup = Effect.fn('move cleanup make')(function* (deps: MoveCleanupDeps) {
  const host = yield* Host
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const digest = yield* Digest.Digest
  const directory = deps.path.join(deps.homeDirectory, 'cleanup')
  const ledgerFile = deps.path.join(directory, 'ledger.json')
  const generationFile = deps.path.join(directory, 'generation.json')
  const markerDirectory = deps.path.join(directory, 'markers')
  yield* deps.fs
    .makeDirectory(directory, { recursive: true })
    .pipe(
      Effect.mapError(error =>
        failure(`this worker cannot keep a clean-up ledger: ${error.message}`, 'Check that the worker home is writable, then restart the worker.'),
      ),
    )

  const previous = yield* deps.fs.readFileString(generationFile).pipe(
    Effect.map(decodeGeneration),
    Effect.catch(() => Effect.succeed(Option.none<{ readonly generation: number }>())),
    Effect.map(Option.match({ onNone: () => 1, onSome: value => value.generation + 1 })),
  )
  yield* deps.fs
    .writeFileString(generationFile, `${JSON.stringify({ generation: previous })}\n`)
    .pipe(
      Effect.mapError(error =>
        failure(`this worker cannot record its clean-up epoch: ${error.message}`, 'Check that the worker home is writable, then restart the worker.'),
      ),
    )
  const epoch = `${deps.worker}:${previous}`
  /** One ledger writer at a time: concurrent acquires would race on the shared temporary file and drop each other's rows. */
  const lock = Semaphore.makeUnsafe(1)

  /** A missing ledger is an empty one; a ledger that cannot be read is a failure, never an empty ledger. */
  const readLedger = Effect.gen(function* () {
    const text = yield* deps.fs.readFileString(ledgerFile).pipe(
      Effect.map(Option.some),
      Effect.catchIf(
        error => error.reason._tag === 'NotFound',
        () => Effect.succeed(Option.none<string>()),
      ),
      Effect.mapError(error =>
        failure(
          `could not read the clean-up ledger ${ledgerFile}: ${error.message}`,
          `Fix the permissions of ${ledgerFile} (or move it aside), then restart the worker: a reap that cannot read what the last epoch owned would leave it running.`,
        ),
      ),
    )
    if (Option.isNone(text)) return []
    return yield* decodeLedger(text.value).pipe(
      Effect.mapError(() =>
        failure(`the clean-up ledger ${ledgerFile} is not a ledger`, `Move ${ledgerFile} aside: the worker records its own resources again on the next start.`),
      ),
    )
  })

  /** Whole-file replacement through a temporary neighbour and a rename: a reader never sees half a ledger. */
  const writeLedger = (entries: ReadonlyArray<CleanupEntry>) =>
    Effect.gen(function* () {
      const temporary = `${ledgerFile}.${String(epoch).replaceAll(/[^a-z0-9]/giu, '')}.tmp`
      yield* deps.fs
        .writeFileString(temporary, `${JSON.stringify(entries, null, 2)}\n`)
        .pipe(Effect.mapError(error => failure(`could not write ${temporary}: ${error.message}`, 'Check that the worker home is writable, then retry.')))
      yield* deps.fs.rename(temporary, ledgerFile).pipe(
        Effect.mapError(error =>
          failure(`could not replace ${ledgerFile}: ${error.message}`, 'Another process may be writing it: stop the second worker on this home and retry.'),
        ),
        Effect.ensuring(deps.fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
      )
    })

  const markerFileFor = (id: string) => deps.path.join(markerDirectory, encodeURIComponent(id))

  /** The proof a recorded path carries: this worker wrote it, it names this record, and it names this exact path. */
  const markerContent = (id: string, resolved: string) => `${id}\n${resolved}\n`

  const receipt = (entry: CleanupEntry, state: CleanupReceipt['state'], message: string): CleanupReceipt => ({
    id: entry.id,
    kind: entry.kind,
    epoch: entry.epoch,
    state,
    message,
  })

  /** Stops one process this epoch started, and proves it is gone before answering `reaped`. */
  const stopProcess = (entry: CleanupEntry, pid: number, graceMs: number): Effect.Effect<CleanupReceipt> =>
    Effect.gen(function* () {
      if (!(yield* host.isAlive(pid))) return receipt(entry, 'reaped', `Pid ${pid} already exited.`)
      const live = yield* liveCommand(spawner, pid)
      if (Option.isNone(live))
        return receipt(
          entry,
          'refused',
          `Pid ${pid} is alive but its command line cannot be read, so this record cannot prove it started it. Nothing was signalled.`,
        )
      const matches = entry.command === null || live.value.includes(entry.command) || entry.command.includes(live.value)
      if (!matches)
        return receipt(
          entry,
          'refused',
          `Pid ${pid} now runs \`${live.value}\`, not the recorded \`${entry.command}\`: the pid was reused, so nothing was signalled.`,
        )
      yield* host.signalGroup({ pid, signal: 'SIGTERM' })
      const deadline = (yield* Clock.currentTimeMillis) + graceMs
      const wait = (): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (!(yield* host.isAlive(pid))) return true
          if ((yield* Clock.currentTimeMillis) >= deadline) return false
          yield* Effect.sleep('50 millis')
          return yield* wait()
        })
      if (!(yield* wait())) yield* host.signalGroup({ pid, signal: 'SIGKILL' })
      yield* Effect.sleep('50 millis')
      if (yield* host.isAlive(pid)) return receipt(entry, 'refused', `Pid ${pid} ignored SIGTERM and SIGKILL; stop it yourself, then run the worker again.`)

      return receipt(entry, 'reaped', 'Stopped.')
    }).pipe(Effect.catch(error => Effect.succeed(receipt(entry, 'refused', `Stopping pid ${pid} failed: ${error.message}`))))

  /** Deletes one recorded path, and only while the marker this worker wrote still names the record and the path. */
  const removeRecorded = (entry: CleanupEntry, recorded: string, marker: string): Effect.Effect<CleanupReceipt> =>
    Effect.gen(function* () {
      const resolved = deps.path.resolve(recorded)
      if (!insideHome(deps.path, deps.homeDirectory, resolved))
        return receipt(
          entry,
          'refused',
          `${resolved} is outside this worker’s home ${deps.homeDirectory}, so this record cannot prove it is the worker’s own. Nothing was deleted.`,
        )
      const named = yield* deps.fs.readFileString(marker).pipe(
        Effect.map(Option.some),
        Effect.catch(() => Effect.succeed(Option.none<string>())),
      )
      if (Option.isNone(named) || named.value !== markerContent(entry.id, resolved))
        return receipt(
          entry,
          'refused',
          `${resolved} does not carry the marker this record wrote (${marker}), so it is not proven to be this record’s own. Nothing was deleted.`,
        )
      const pictures = yield* KeptPictures.rescue({ home: deps.homeDirectory, target: resolved, blobDirectory: deps.blobDirectory }).pipe(
        Effect.provideService(FileSystem.FileSystem, deps.fs),
        Effect.provideService(Path.Path, deps.path),
        Effect.provideService(Digest.Digest, digest),
      )
      yield* deps.fs.remove(resolved, { recursive: true, force: true })
      const gone = !(yield* deps.fs.exists(resolved).pipe(Effect.orElseSucceed(() => true)))
      if (!gone) return receipt(entry, 'refused', `${resolved} still exists after the delete; check its permissions.`)
      yield* deps.fs.remove(marker, { force: true }).pipe(Effect.ignore)

      return receipt(entry, 'reaped', KeptPictures.deleted(deps.homeDirectory, pictures))
    }).pipe(Effect.catch(error => Effect.succeed(receipt(entry, 'refused', `Deleting ${recorded} failed: ${error.message}`))))

  const isPin = (entry: CleanupEntry) => entry.id.startsWith('root:checkpoint/')

  /** What one record of an older epoch is, and what can be proven about it now. */
  const classify =
    (input: ReconcileInput) =>
    (entry: CleanupEntry): Effect.Effect<{ readonly receipt: CleanupReceipt; readonly kept: boolean }> =>
      Effect.gen(function* () {
        const keep = input.keep ?? []
        if (entry.epoch === epoch) return { receipt: receipt(entry, 'kept', 'This epoch still owns it.'), kept: true }
        if (keep.includes(entry.id) || (entry.path !== null && keep.includes(entry.path)))
          return { receipt: receipt(entry, 'kept', 'A recovery artifact pin: retained until the pin is dropped, never reaped here.'), kept: true }
        if (isPin(entry)) return { receipt: receipt(entry, 'kept', 'The last verified checkpoint: a recovery artifact pin, retained.'), kept: true }
        const source = input.source
        if (source !== undefined && entry.worker === source.worker && !source.reachable)
          return {
            receipt: receipt(
              entry,
              'pending',
              `${source.worker} did not acknowledge that it stopped; its work is fenced but not verified clean, so nothing of it is reaped here. Retry the move once the worker answers.`,
            ),
            kept: true,
          }
        const reaped =
          entry.pid !== null
            ? yield* stopProcess(entry, entry.pid, input.graceMs ?? 2_000)
            : entry.path !== null && entry.marker !== null
              ? yield* removeRecorded(entry, entry.path, entry.marker)
              : receipt(entry, 'refused', 'This record has neither a pid nor a marked path: it cannot prove what to remove. A person has to look at it.')

        return { receipt: reaped, kept: reaped.state !== 'reaped' }
      })

  const acquire = (input: CleanupAcquire) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const id = `${input.kind}:${input.key}`
          const resolved = input.path === undefined || input.path === null ? null : deps.path.resolve(input.path)
          const marker = resolved === null ? null : markerFileFor(id)
          if (resolved !== null && marker !== null) {
            yield* deps.fs
              .makeDirectory(markerDirectory, { recursive: true })
              .pipe(
                Effect.mapError(error =>
                  failure(`could not create ${markerDirectory}: ${error.message}`, 'Check that the worker home is writable, then retry.'),
                ),
              )
            yield* deps.fs
              .writeFileString(marker, markerContent(id, resolved))
              .pipe(
                Effect.mapError(error =>
                  failure(`could not write the marker for ${id}: ${error.message}`, 'Check that the worker home is writable, then retry.'),
                ),
              )
          }
          const entry: CleanupEntry = {
            id,
            kind: input.kind,
            worker: input.worker ?? deps.worker,
            epoch: input.epoch ?? epoch,
            title: input.title,
            pid: input.pid ?? null,
            command: input.command ?? null,
            path: resolved,
            marker,
            acquiredAt: now,
          }
          const current = yield* readLedger
          yield* writeLedger([entry, ...current.filter(existing => existing.id !== id)])

          return entry
        }),
      )
      .pipe(Effect.withSpan('fleet move cleanup acquire'))

  const release = (id: string) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readLedger
        const existing = current.find(entry => entry.id === id)
        if (existing === undefined) return { id, released: false }
        yield* writeLedger(current.filter(entry => entry.id !== id))
        if (existing.marker !== null) yield* deps.fs.remove(existing.marker, { force: true }).pipe(Effect.ignore)

        return { id, released: true }
      }),
    )

  const reconcile = (input: ReconcileInput = {}) =>
    Effect.gen(function* () {
      const current = yield* readLedger
      // The ledger holds the newest record first, so reversed it is acquisition order; the stable sort keeps that order
      // for records acquired in the same millisecond instead of falling back to their ids.
      const ordered = current.toReversed().sort((left, right) => left.acquiredAt - right.acquiredAt)
      const visited = ordered.slice(0, input.limit ?? 50)
      const judged = yield* Effect.forEach(visited, classify(input), { concurrency: 1 })
      const reapedIds = new Set(judged.filter(item => !item.kept).map(item => item.receipt.id))
      // A record the bounded pass did not reach stays owned by its epoch: the next pass visits it.
      yield* writeLedger(current.filter(entry => !reapedIds.has(entry.id)))

      const receipts = judged.map(item => item.receipt)
      const unresolved = current.filter(entry => entry.epoch !== epoch && !isPin(entry) && !reapedIds.has(entry.id))
      const state = receipts.some(item => item.state === 'refused')
        ? ('blocked' as const)
        : receipts.some(item => item.state === 'pending') || unresolved.length > 0
          ? ('pending' as const)
          : ('drained' as const)
      return {
        worker: deps.worker,
        epoch,
        state,
        receipts,
      }
    }).pipe(
      Effect.withSpan('fleet move cleanup reconcile', { attributes: { epoch } }),
      Effect.mapError(error =>
        failure(`the clean-up pass for epoch ${epoch} failed: ${error.message}`, 'Restart the worker: it opens a fresh epoch and reaps what this one left.'),
      ),
    )

  return { worker: deps.worker, epoch, entries: readLedger, acquire, release, reconcile } satisfies MoveCleanup
})
