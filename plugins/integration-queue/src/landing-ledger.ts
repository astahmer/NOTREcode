import { Array, Clock, Effect, FileSystem, Option, Order, Path, type PlatformError } from 'effect'
import { type LandingStatus, LandingQueueBusy, type LandingQueueUnavailable } from './contracts.ts'
import { LandingQueueFiles } from './landing-fleet.ts'
import { StoreModel } from './landing-store-model.ts'
import { RefusedNote } from './refused.ts'

/**
 * The fleet landing ledger (`<state>/ledger.tsv`) written from TypeScript, byte-compatible with `landq.sh`: one event per
 * line, `<seq>\t<YYYY-MM-DD HH:MM:SS>\t<branch>\t<state>\t<detail>`, append-only, an entry's state is its last event.
 * New sequence numbers are taken under the same `.seq.lock` directory the shell takes, so both writers can run side by
 * side while the consumer moves over (integration-queue-step2 S3; the shell's `enqueue_one`, `cancel` and `wait_for`).
 */

/** One event, with the sequence it belongs to. */
export interface LedgerRow {
  readonly seq: number
  readonly at: string
  readonly branch: string
  readonly state: LandingStatus
  readonly detail: string
}

export type EnqueueResult =
  | { readonly _tag: 'Queued'; readonly seq: number; readonly branch: string }
  | { readonly _tag: 'Already'; readonly seq: number; readonly branch: string; readonly state: LandingStatus }

export type CancelResult =
  | { readonly _tag: 'Cancelled'; readonly row: LedgerRow }
  | { readonly _tag: 'NotQueued'; readonly key: string }
  | { readonly _tag: 'Running'; readonly row: LedgerRow }

export type WaitResult =
  | { readonly _tag: 'Ended'; readonly row: LedgerRow }
  | { readonly _tag: 'Unknown'; readonly seq: number }
  | { readonly _tag: 'TimedOut'; readonly row: LedgerRow; readonly seconds: number }

export const terminal = new Set<LandingStatus>(['pushed', 'refused', 'cancelled'])
export const open = new Set<LandingStatus>(['queued', 'held', 'running'])

/**
 * The ledger port every writer and reader goes through (R3b): `makeLandingLedger` keeps it in `ledger.tsv` alone,
 * `makeStoredLandingLedger` (landing-ledger-stored.ts) in plugin storage with `ledger.tsv` as its export. `file` is the
 * ledger file either way: the export is the same bytes.
 */
export interface LandingLedger<E> {
  readonly file: string
  readonly rows: Effect.Effect<ReadonlyArray<LedgerRow>, E>
  readonly latest: Effect.Effect<ReadonlyArray<LedgerRow>, E>
  readonly append: (seq: number, branch: string, state: LandingStatus, detail: string) => Effect.Effect<LedgerRow, E>
  readonly note: (input: { readonly seq: number; readonly branch: string; readonly detail: string }) => Effect.Effect<void, E>
  readonly enqueue: (branch: string, by: string) => Effect.Effect<EnqueueResult, E | LandingQueueBusy>
  readonly cancel: (key: string, by: string) => Effect.Effect<CancelResult, E | LandingQueueBusy>
  readonly wait: (seq: number, options?: { readonly timeoutSeconds?: number; readonly pollMillis?: number }) => Effect.Effect<WaitResult, E>
  readonly withSeqLock: <A, E2, R>(effect: Effect.Effect<A, E2, R>) => Effect.Effect<A, E2 | LandingQueueBusy, R>
}

/** The ledger the consumer and its host steps write: the file ledger, or the stored one (`fleet.state: storage`). */
export type HostLedger = LandingLedger<PlatformError.PlatformError | LandingQueueUnavailable>

/** The ledger's text format, as the shell writes and reads it. */
export class LedgerFormat {
  /** The shell's `date '+%F %T'`, in this host's zone. */
  static time(millis: number) {
    const date = new Date(millis)
    const two = (value: number) => String(value).padStart(2, '0')
    return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
  }

  /** One TSV line: a detail never carries the separators the format splits on. */
  static line(row: Omit<LedgerRow, 'state'> & { readonly state: LandingStatus | 'note' }) {
    return StoreModel.ledgerLine(row)
  }

  /** Every event that names a sequence, in file order. */
  static rows(text: string): ReadonlyArray<LedgerRow> {
    return Array.flatMap(LandingQueueFiles.parseLedger(text, { raw: true }), event =>
      event.n === null ? [] : [{ seq: event.n, at: event.at, branch: event.bookmark, state: event.state, detail: event.detail }],
    )
  }

  /** The last event of every sequence, in sequence order (the shell's `latest`). */
  static latest(rows: ReadonlyArray<LedgerRow>): ReadonlyArray<LedgerRow> {
    const last = new Map<number, LedgerRow>()
    for (const row of rows) last.set(row.seq, row)
    return Array.sort(
      [...last.values()],
      Order.mapInput(Order.Number, (row: LedgerRow) => row.seq),
    )
  }

  /** The last event of every sequence, in the order the consumer takes them: `landing.reorder`'s moves, else sequence. */
  static inQueueOrder(rows: ReadonlyArray<LedgerRow>): ReadonlyArray<LedgerRow> {
    const place = LandingQueueFiles.places(rows.map(row => ({ n: row.seq, detail: row.detail })))
    return Array.sort(
      LedgerFormat.latest(rows),
      Order.mapInput(Order.Number, (row: LedgerRow) => place.get(row.seq) ?? row.seq),
    )
  }

  /**
   * The lander whose gate last refused this branch for its own reds (land-10x R5b): the host of that entry's last
   * `running` row, while the refusal is younger than `ttlSeconds`. A conflict, a host failure or an infra refusal has no
   * gate record worth returning to, so none of them names a host.
   */
  static refusedOn(rows: ReadonlyArray<LedgerRow>, branch: string, nowSeconds: number, ttlSeconds: number): Option.Option<string> {
    const refusal = Array.findLast(rows, row => row.branch === branch && row.state === 'refused' && /\bgate=[a-z]/u.test(row.detail))
    if (Option.isNone(refusal)) return Option.none()
    const at = Date.parse(refusal.value.at.replace(' ', 'T'))
    if (Number.isNaN(at) || nowSeconds - Math.floor(at / 1000) > ttlSeconds) return Option.none()
    const ran = Array.findLast(rows, row => row.seq === refusal.value.seq && row.state === 'running' && row.at <= refusal.value.at)

    return Option.flatMap(ran, row => Option.fromNullishOr(/ on (\S+) \(lane /u.exec(row.detail)?.[1]))
  }

  /** The shell's next sequence: one past the largest first column, 1 for an empty ledger. */
  static nextSeq(text: string) {
    return (
      text.split('\n').reduce((max, line) => {
        const first = line.split('\t')[0] ?? ''
        return /^\d+$/u.test(first) ? Math.max(max, Number(first)) : max
      }, 0) + 1
    )
  }
}

export const makeLandingLedger = Effect.fnUntraced(function* (input: {
  readonly directory: string
  /** How often a writer retries a held `.seq.lock` (100 ms) and after how many tries an old one is taken over. */
  readonly lockRetryMillis?: number
  readonly lockTries?: number
  /** A lock older than this was left by a writer that died inside the critical section (60 s, as the shell). */
  readonly lockStaleMillis?: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(input.directory, 'ledger.tsv')
  const lock = path.join(input.directory, '.seq.lock')
  const retry = input.lockRetryMillis ?? 100
  const tries = input.lockTries ?? 50
  const stale = input.lockStaleMillis ?? 60_000
  yield* fs.makeDirectory(input.directory, { recursive: true })
  if (!(yield* fs.exists(file))) yield* fs.writeFileString(file, '', { flag: 'a' })

  const text = fs.readFileString(file)
  const rows = Effect.map(text, LedgerFormat.rows)
  const latest = Effect.map(rows, LedgerFormat.latest)
  /** F7: one file per refused branch, `landq/refused/<branch>.txt`; a refusal writes it, a push or requeue clears it. */
  const clearRefused = (branch: string) => fs.remove(RefusedNote.file({ path, directory: input.directory, branch })).pipe(Effect.ignore)

  const append = Effect.fn('landing ledger append')(function* (seq: number, branch: string, state: LandingStatus, detail: string) {
    const at = LedgerFormat.time(yield* Clock.currentTimeMillis)
    const row: LedgerRow = { seq, at, branch, state, detail }
    yield* fs.writeFileString(file, LedgerFormat.line(row), { flag: 'a' })
    // A branch that is queued again or pushed has no sticky refusal to read (F7): its note goes with the state.
    if (state === 'queued' || state === 'pushed') yield* clearRefused(branch)

    return row
  })

  /** A remark about a line (a consumer handover) that is no state of it: every reader skips `note`, so the line keeps its state and counts. */
  const note = Effect.fn('landing ledger note')(function* (input: { readonly seq: number; readonly branch: string; readonly detail: string }) {
    const at = LedgerFormat.time(yield* Clock.currentTimeMillis)
    yield* fs.writeFileString(file, LedgerFormat.line({ seq: input.seq, at, branch: input.branch, state: 'note', detail: input.detail }), { flag: 'a' })
  })

  const acquire = Effect.fnUntraced(function* (attempt: number): Effect.fn.Return<void, LandingQueueBusy> {
    const taken = yield* fs.makeDirectory(lock).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (taken) return
    if (attempt > tries) {
      const info = yield* fs.stat(lock).pipe(Effect.option)
      const modified = Option.flatMap(info, stat => stat.mtime)
      const now = yield* Clock.currentTimeMillis
      if (Option.isSome(modified) && now - modified.value.getTime() > stale) {
        yield* fs.remove(lock, { recursive: true }).pipe(Effect.ignore)
        return yield* acquire(0)
      }
      if (attempt > tries * 10) {
        return yield* new LandingQueueBusy({
          message: `Another writer holds ${lock}.`,
          hint: 'Wait for the enqueue in flight to finish, then retry; a lock older than a minute is taken over on its own.',
        })
      }
    }
    yield* Effect.sleep(retry)
    return yield* acquire(attempt + 1)
  })

  const withSeqLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      acquire(0),
      () => effect,
      () => fs.remove(lock, { recursive: true }).pipe(Effect.ignore),
    )

  /** Queue a branch: a branch already queued or running keeps its entry (`QUEUED <seq> <b> (already <state>)`). */
  const enqueue = Effect.fn('landing ledger enqueue')(function* (branch: string, by: string) {
    return yield* withSeqLock(
      Effect.gen(function* () {
        const current = yield* text
        const held = Array.findFirst(LedgerFormat.latest(LedgerFormat.rows(current)), row => row.branch === branch && open.has(row.state))
        if (Option.isSome(held)) return { _tag: 'Already', seq: held.value.seq, branch, state: held.value.state } satisfies EnqueueResult
        const seq = LedgerFormat.nextSeq(current)
        yield* append(seq, branch, 'queued', `by=${by}`)

        return { _tag: 'Queued', seq, branch } satisfies EnqueueResult
      }),
    )
  })

  /** Cancel a queued entry by sequence or branch; a running one finishes its gate (the shell's `cancel`). */
  const cancel = Effect.fn('landing ledger cancel')(function* (key: string, by: string) {
    const found = Array.findFirst(yield* latest, row => (String(row.seq) === key || row.branch === key) && open.has(row.state))
    if (Option.isNone(found)) return { _tag: 'NotQueued', key } satisfies CancelResult
    if (found.value.state === 'running') return { _tag: 'Running', row: found.value } satisfies CancelResult
    const row = yield* append(found.value.seq, found.value.branch, 'cancelled', `by ${by}`)

    return { _tag: 'Cancelled', row } satisfies CancelResult
  })

  /** Block until the entry is pushed, refused or cancelled (the shell's `wait_for`, 15 s polls, 4 h by default). */
  const wait = Effect.fn('landing ledger wait')(function* (seq: number, options?: { readonly timeoutSeconds?: number; readonly pollMillis?: number }) {
    const timeout = options?.timeoutSeconds ?? 14_400
    const poll = options?.pollMillis ?? 15_000
    const start = yield* Clock.currentTimeMillis
    const loop = Effect.fnUntraced(function* (): Effect.fn.Return<WaitResult, PlatformError.PlatformError> {
      const row = Array.findFirst(yield* latest, candidate => candidate.seq === seq)
      if (Option.isNone(row)) return { _tag: 'Unknown', seq }
      if (terminal.has(row.value.state)) return { _tag: 'Ended', row: row.value }
      const now = yield* Clock.currentTimeMillis
      if (now - start > timeout * 1000) return { _tag: 'TimedOut', row: row.value, seconds: timeout }
      yield* Effect.sleep(poll)
      return yield* loop()
    })

    return yield* loop()
  })

  return { file, rows, latest, append, note, enqueue, cancel, wait, withSeqLock } satisfies LandingLedger<PlatformError.PlatformError>
})
