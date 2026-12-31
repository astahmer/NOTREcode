import { SecureRandom } from 'effect/crypto'
import { Clock, Effect, FileSystem, Option, Path, Schedule, Schema } from 'effect'
import { LeftoverFailure, type OwnedInput, OwnedRecord } from './contracts.ts'

/**
 * The ownership ledger: every process, server, daemon, background job, thread workspace and scratch home a starter leaves
 * running, with the thread, run, test or person that owns it. It is a file rather than a table because the starters are
 * different plugins, each with its own storage, and a record must survive the process that wrote it: that is the whole
 * point. A read it cannot settle is a failure, never an empty ledger (executor rule 10): "nothing recorded" and "could not
 * read what was recorded" must not look the same, or the preview would hide an orphan.
 */

/** The ledger file of one installation home. */
const ownerLedgerFile = (path: Path.Path, home: string) => path.join(home, 'leftovers', 'owners.json')

/** `owned:<kind>/<key>`: the leftover id for one record; the kind inside the key is the thing's own kind. */
const ownershipId = (input: { readonly kind: string; readonly key: string }): string => `owned:${input.kind}/${input.key}`

const Records = Schema.Array(OwnedRecord)

const decodeRecords = Schema.decodeUnknownEffect(Schema.fromJsonString(Records))

const failure = (what: string, hint: string) => (error: { readonly message: string }) => new LeftoverFailure({ message: `${what}: ${error.message}`, hint })

/** One ledger: the file under the installation home, read whole and rewritten atomically. */
export interface Owners {
  readonly list: Effect.Effect<ReadonlyArray<OwnedRecord>, LeftoverFailure>
  readonly find: (id: string) => Effect.Effect<OwnedRecord | undefined, LeftoverFailure>
  readonly record: (input: OwnedInput) => Effect.Effect<OwnedRecord, LeftoverFailure>
  /** Records a thread's own declaration, refusing a key another owner already holds. */
  readonly claim: (input: OwnedInput & { readonly owner: { readonly thread: string } }) => Effect.Effect<OwnedRecord, LeftoverFailure>
  /** Forgets a row; with `expected`, only while the row is still that one, so a row re-recorded meanwhile stays. */
  readonly forget: (
    id: string,
    options?: { readonly expected: OwnedRecord },
  ) => Effect.Effect<{ readonly id: string; readonly removed: boolean }, LeftoverFailure>
}

const staleLockMs = 30_000

const sameRow = (left: OwnedRecord, right: OwnedRecord) =>
  left.startedAt === right.startedAt &&
  left.owner.thread === right.owner.thread &&
  left.owner.pid === right.owner.pid &&
  left.owner.since === right.owner.since &&
  left.revision === right.revision &&
  left.path === right.path &&
  JSON.stringify(left.step) === JSON.stringify(right.step)

/**
 * One read-modify-write of the ledger at a time, across every process sharing the home: an exclusive lock file beside
 * it, taken over once older than `staleLockMs` (a holder that died mid-write).
 */
const locked = <A>(deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly file: string }, edit: Effect.Effect<A, LeftoverFailure>) => {
  const lock = `${deps.file}.lock`
  const busy = new LeftoverFailure({
    message: `the ownership ledger ${deps.file} stays locked by another writer`,
    hint: `Retry; if no notrecode process runs, delete ${lock}.`,
  })
  const acquire = Effect.gen(function* () {
    yield* deps.fs
      .makeDirectory(deps.path.dirname(deps.file), { recursive: true })
      .pipe(
        Effect.mapError(
          failure(
            `could not create ${deps.path.dirname(deps.file)}, the folder of the ownership ledger`,
            'Check that the installation home is writable, then retry.',
          ),
        ),
      )
    const claimed = yield* deps.fs.writeFileString(lock, '', { flag: 'wx' }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (claimed) return
    const now = yield* Clock.currentTimeMillis
    const modified = yield* deps.fs.stat(lock).pipe(
      Effect.map(info =>
        Option.getOrElse(
          Option.map(info.mtime, mtime => mtime.getTime()),
          () => now,
        ),
      ),
      Effect.orElseSucceed(() => now),
    )
    if (now - modified > staleLockMs) yield* deps.fs.remove(lock, { force: true }).pipe(Effect.ignore)
    return yield* busy
  }).pipe(Effect.retry({ schedule: Schedule.spaced('10 millis'), times: 1000 }))

  return Effect.acquireUseRelease(
    acquire,
    () => edit,
    () => deps.fs.remove(lock, { force: true }).pipe(Effect.ignore),
  )
}

/** A missing file is an empty ledger; anything else it cannot read is a doubt, and a doubt fails the caller. */
const read = Effect.fn('leftovers owners read')(function* (deps: { readonly fs: FileSystem.FileSystem; readonly file: string }) {
  const text = yield* deps.fs.readFileString(deps.file).pipe(
    Effect.map(Option.some),
    Effect.catchIf(
      error => error.reason._tag === 'NotFound',
      () => Effect.succeed(Option.none<string>()),
    ),
    Effect.mapError(
      failure(
        `could not read the ownership ledger ${deps.file}`,
        `Fix the permissions of ${deps.file} (or delete it to start an empty ledger), then run leftovers.list again: a ledger the preview cannot read would hide a leftover.`,
      ),
    ),
  )
  if (Option.isNone(text)) return []
  return yield* decodeRecords(text.value).pipe(
    Effect.mapError(
      failure(
        `the ownership ledger ${deps.file} is not a ledger`,
        `Move ${deps.file} aside (the starters record theirs again on the next start), then run leftovers.list again.`,
      ),
    ),
  )
})

/** Whole-file replacement through a temporary neighbour and a rename: a reader never sees half a file. `what` names it in an error. */
export const replaceWhole = Effect.fn('leftovers file replace')(function* (
  deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly file: string; readonly what: string },
  text: string,
) {
  yield* deps.fs
    .makeDirectory(deps.path.dirname(deps.file), { recursive: true })
    .pipe(
      Effect.mapError(
        failure(`could not create ${deps.path.dirname(deps.file)}, the folder of ${deps.what}`, 'Check that the installation home is writable, then retry.'),
      ),
    )
  const suffix = Array.from(SecureRandom.randomBytesUnsafe(8), byte => byte.toString(16).padStart(2, '0')).join('')
  const temporary = `${deps.file}.${suffix}.tmp`
  yield* deps.fs
    .writeFileString(temporary, text)
    .pipe(Effect.mapError(failure(`could not write ${temporary}`, 'Check that the installation home is writable, then retry.')))
  yield* deps.fs
    .rename(temporary, deps.file)
    .pipe(
      Effect.mapError(failure(`could not replace ${deps.file}`, 'Another program may be writing it: retry, or check who owns that file.')),
      Effect.ensuring(deps.fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
    )
})

const write = (deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly file: string }, records: ReadonlyArray<OwnedRecord>) =>
  replaceWhole({ ...deps, what: 'the ownership ledger' }, `${JSON.stringify(records, null, 2)}\n`)

/** The ledger of one installation home. Reads and writes are whole-file: only a caller that acts on what it read writes. */
export const makeOwners = (deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly home: string }): Owners => {
  const file = ownerLedgerFile(deps.path, deps.home)
  const io = { fs: deps.fs, path: deps.path, file }
  const list = read(io)
  const save = (input: OwnedInput, refuse: (existing: OwnedRecord) => LeftoverFailure | undefined) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const id = ownershipId(input)
      const current = yield* list
      const existing = current.find(entry => entry.id === id)
      const refusal = existing === undefined ? undefined : refuse(existing)
      if (refusal !== undefined) return yield* refusal
      const next: OwnedRecord = {
        id,
        kind: input.kind,
        key: input.key,
        title: input.title,
        detail: input.detail,
        startedAt: existing?.startedAt ?? now,
        owner: input.owner,
        epoch: input.epoch ?? null,
        worker: input.worker ?? null,
        processGroup: input.processGroup ?? null,
        pid: input.pid ?? null,
        command: input.command ?? null,
        path: input.path ?? null,
        marker: input.marker ?? null,
        revision: input.revision ?? null,
        copies: input.copies ?? false,
        made: input.made ?? [],
        step: input.step ?? null,
      }
      yield* write(io, [next, ...current.filter(entry => entry.id !== id)])

      return next
    }).pipe(edit => locked(io, edit))
  const forget = (id: string, options?: { readonly expected: OwnedRecord }) =>
    Effect.gen(function* () {
      const current = yield* list
      const row = current.find(entry => entry.id === id)
      if (row === undefined || (options !== undefined && !sameRow(row, options.expected))) return { id, removed: false }
      yield* write(
        io,
        current.filter(entry => entry.id !== id),
      )

      return { id, removed: true }
    }).pipe(edit => locked(io, edit))
  return {
    list,
    find: id => Effect.map(list, entries => entries.find(entry => entry.id === id)),
    record: input => save(input, () => undefined),
    claim: input =>
      save(input, existing =>
        existing.owner.thread === input.owner.thread
          ? undefined
          : new LeftoverFailure({
              message: `${existing.id} is already declared by ${existing.owner.thread === null ? 'a starter' : `thread ${existing.owner.thread}`}`,
              hint: 'Declare only what this thread created; a resource another thread declared is released by that thread’s clean-up.',
            }),
      ),
    forget,
  }
}
