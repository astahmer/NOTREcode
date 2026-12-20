import { SecureRandom } from 'effect/crypto'
import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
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
  readonly forget: (id: string) => Effect.Effect<{ readonly id: string; readonly removed: boolean }, LeftoverFailure>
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
        `Fix the permissions of ${deps.file} (or delete it to start an empty ledger), then run leftovers.list again: a ledger the preview cannot read would hide an orphan.`,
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

/** Whole-file replacement through a temporary neighbour and a rename: a reader never sees half a ledger. */
const write = Effect.fn('leftovers owners write')(function* (
  deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly file: string },
  records: ReadonlyArray<OwnedRecord>,
) {
  yield* deps.fs
    .makeDirectory(deps.path.dirname(deps.file), { recursive: true })
    .pipe(Effect.mapError(failure(`could not create ${deps.path.dirname(deps.file)}`, 'Check that the installation home is writable, then retry.')))
  const suffix = Array.from(SecureRandom.randomBytesUnsafe(8), byte => byte.toString(16).padStart(2, '0')).join('')
  const temporary = `${deps.file}.${suffix}.tmp`
  yield* deps.fs
    .writeFileString(temporary, `${JSON.stringify(records, null, 2)}\n`)
    .pipe(Effect.mapError(failure(`could not write ${temporary}`, 'Check that the installation home is writable, then retry.')))
  yield* deps.fs
    .rename(temporary, deps.file)
    .pipe(
      Effect.mapError(failure(`could not replace ${deps.file}`, 'Another program may be writing the ledger: retry, or check who owns that file.')),
      Effect.ensuring(deps.fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
    )
})

/** The ledger of one installation home. Reads and writes are whole-file: only a caller that acts on what it read writes. */
export const makeOwners = (deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly home: string }): Owners => {
  const file = ownerLedgerFile(deps.path, deps.home)
  const io = { fs: deps.fs, path: deps.path, file }
  const list = read(io)
  const record = (input: OwnedInput) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const id = ownershipId(input)
      const current = yield* list
      const existing = current.find(entry => entry.id === id)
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
      }
      yield* write(io, [next, ...current.filter(entry => entry.id !== id)])

      return next
    })
  const forget = (id: string) =>
    Effect.gen(function* () {
      const current = yield* list
      const kept = current.filter(entry => entry.id !== id)
      if (kept.length === current.length) return { id, removed: false }
      yield* write(io, kept)

      return { id, removed: true }
    })
  return {
    list,
    find: id => Effect.map(list, entries => entries.find(entry => entry.id === id)),
    record,
    forget,
  }
}
