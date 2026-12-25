import { Array, Clock, Effect, FileSystem, Option, Path } from 'effect'
import type { LandingQueueUnavailable, WithdrawWord } from './contracts.ts'
import { isStatus } from './landing-fleet.ts'
import {
  type CancelResult,
  type EnqueueResult,
  type LandingLedger,
  LedgerFormat,
  type LedgerRow,
  LedgerWait,
  makeLandingLedger,
  open,
} from './landing-ledger.ts'
import type { LedgerMirror, MirrorRow } from './landing-ledger-mirror.ts'
import { RefusedNote } from './refused.ts'

/**
 * R3b: the fleet ledger kept in plugin storage (`integration_fleet_events`), with `ledger.tsv` as its export. Every
 * event is written through the mirror (`LedgerMirror.write`): the row and the export line commit together, so the file
 * stays byte for byte what `landq.sh` writes and reads, and a reader of either side sees the same ledger. Readers catch
 * the table up with the file first, so a line `landq.sh` still appends until the cutover's canary is read in its place.
 *
 * Only the server can open it: plugin storage is the server's database. `integration-queue.fleet.state: storage`
 * selects it for the `landing.*` writers; the default, `files`, keeps `makeLandingLedger`.
 */

const asRow = (row: MirrorRow): ReadonlyArray<LedgerRow> =>
  isStatus(row.state) ? [{ seq: row.seq, at: row.time, branch: row.bookmark, state: row.state, detail: row.detail }] : []

export const makeStoredLandingLedger = Effect.fnUntraced(function* (input: {
  readonly directory: string
  readonly mirror: LedgerMirror
  readonly lockRetryMillis?: number
  readonly lockTries?: number
  readonly lockStaleMillis?: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // The file ledger lends its `.seq.lock`, which `landq.sh enqueue` takes too, and its file name: it writes nothing here.
  const files = yield* makeLandingLedger(input)
  const mirror = input.mirror

  const rows = mirror.importNow.pipe(
    Effect.andThen(mirror.rows),
    Effect.map(found => found.flatMap(asRow)),
  )
  const latest = Effect.map(rows, LedgerFormat.latest)
  const withdrawn = mirror.importNow.pipe(Effect.andThen(mirror.rows), Effect.map(LedgerFormat.withdrawals))
  const clearRefused = (branch: string) => fs.remove(RefusedNote.file({ path, directory: input.directory, branch })).pipe(Effect.ignore)

  const append = Effect.fn('landing ledger stored append')(function* (seq: number, branch: string, asked: LedgerRow['state'], said: string) {
    const { state, detail } = LedgerFormat.settled({ state: asked, detail: said, withdrawal: (yield* withdrawn).get(seq) })
    const at = LedgerFormat.time(yield* Clock.currentTimeMillis)
    const written = yield* mirror.write({ seq, at, branch, state, detail })
    // A branch that is queued again or pushed has no sticky refusal to read (F7): its note goes with the state.
    if (state === 'queued' || state === 'pushed') yield* clearRefused(branch)

    return { seq: written.seq, at: written.time, branch: written.bookmark, state, detail: written.detail } satisfies LedgerRow
  })

  /** A remark about a line that is no state of it: every reader skips `note`, as in the file ledger. */
  const note = Effect.fn('landing ledger stored note')(function* (event: { readonly seq: number; readonly branch: string; readonly detail: string }) {
    const at = LedgerFormat.time(yield* Clock.currentTimeMillis)
    yield* mirror.write({ seq: event.seq, at, branch: event.branch, state: 'note', detail: event.detail })
  })

  /** The file ledger's rule: a branch already queued or running keeps its entry; a new one takes one past the largest seq. */
  const enqueue = Effect.fn('landing ledger stored enqueue')(function* (branch: string, by: string) {
    return yield* files.withSeqLock(
      Effect.gen(function* () {
        yield* mirror.importNow
        const all = yield* mirror.rows
        const held = Array.findFirst(LedgerFormat.latest(all.flatMap(asRow)), row => row.branch === branch && open.has(row.state))
        if (Option.isSome(held)) return { _tag: 'Already', seq: held.value.seq, branch, state: held.value.state } satisfies EnqueueResult
        // One past the largest seq any row names, notes included, as the file ledger counts its first column.
        const seq = all.reduce((max, row) => Math.max(max, row.seq), 0) + 1
        yield* append(seq, branch, 'queued', `by=${by}`)

        return { _tag: 'Queued', seq, branch } satisfies EnqueueResult
      }),
    )
  })

  const cancel = Effect.fn('landing ledger stored cancel')(function* (key: string, by: string, word: WithdrawWord = 'hold') {
    return yield* files.withSeqLock(
      Effect.gen(function* () {
        const found = Array.findFirst(yield* latest, row => (String(row.seq) === key || row.branch === key) && open.has(row.state))
        if (Option.isNone(found)) return { _tag: 'NotQueued', key } satisfies CancelResult
        if (found.value.state === 'running') {
          const { seq, branch } = found.value
          if ((yield* withdrawn).get(seq)?.word !== word) yield* note({ seq, branch, detail: LedgerFormat.withdrawal({ by, word }) })
          // Its gate may have ended between the read and the note: a line queued again by then is a queued one.
          const now = Array.findFirst(yield* latest, row => row.seq === seq && (row.state === 'queued' || row.state === 'held'))
          if (Option.isNone(now)) return { _tag: 'Withdrawn', row: found.value, word } satisfies CancelResult
        }
        const row = yield* append(found.value.seq, found.value.branch, 'cancelled', `by ${by}`)

        return { _tag: 'Cancelled', row } satisfies CancelResult
      }),
    )
  })

  /** The file ledger's drop, in storage: one `cancelled` record naming who gave the line up, its refusal note gone. */
  const drop = Effect.fn('landing ledger stored drop')(function* (event: { readonly seq: number; readonly branch: string; readonly by: string }) {
    const row = yield* append(event.seq, event.branch, 'cancelled', `dropped by=${event.by}`)
    yield* clearRefused(event.branch)

    return row
  })

  // The export grows in the transaction that writes the row, so its size says when to read the table again
  // (a read between that write and its commit, a few milliseconds, waits for the poll).
  const wait = LedgerWait.of({ fs, file: files.file, latest })

  return {
    file: files.file,
    rows,
    latest,
    withdrawn,
    append,
    note,
    enqueue,
    cancel,
    drop,
    wait,
    withSeqLock: files.withSeqLock,
  } satisfies LandingLedger<LandingQueueUnavailable>
})
