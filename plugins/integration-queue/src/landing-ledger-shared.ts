import { Array, Clock, Duration, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { type LandingQueueBusy, LandingQueueUnavailable, type LandingStatus } from './contracts.ts'
import { type CancelResult, type EnqueueResult, type HostLedger, LedgerFormat, type LedgerRow, LedgerWait, makeLandingLedger } from './landing-ledger.ts'
import type { LandingStore, LandingStoreUnavailable } from './landing-store.ts'
import { eventPage, type MarkInput, type SettleInput, type StoredEvent } from './landing-store-model.ts'
import { RefusedNote } from './refused.ts'

/**
 * S5 (plans/work/shared-landing-store.md): one landing queue for several hosts. The shared store decides, and each host
 * keeps `ledger.tsv` as its own copy of the store's rows, so every reader of that file (status, history, the picker) works
 * as before. Writes go to the store first and come back through the copy; the rows of a batch this process gates wait in
 * memory until each of its lines has a verdict, then settle the batch's lease in one step.
 */

/** Where this copy of the ledger stands: the store it follows and the last row it took from it. */
export const SharedMarker = Schema.fromJsonString(Schema.Struct({ url: Schema.String, cursor: Schema.Int, syncedAt: Schema.Int }))
export type SharedMarker = typeof SharedMarker.Type
export const markerName = 'shared-store.json'
const decodeMarker = Schema.decodeUnknownOption(SharedMarker)
const encodeMarker = Schema.encodeEffect(SharedMarker)

/** The marker beside a ledger: present while `landq.sh share` is in force. */
export class SharedMarkers {
  static readonly read = Effect.fnUntraced(function* (directory: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const text = yield* fs.readFileString(path.join(directory, markerName)).pipe(Effect.option)

    return Option.flatMap(text, found => decodeMarker(found))
  })

  static readonly write = Effect.fnUntraced(function* (directory: string, marker: SharedMarker) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(directory, markerName)
    yield* fs.writeFileString(`${file}.tmp`, yield* encodeMarker(marker).pipe(Effect.orDie))
    yield* fs.rename(`${file}.tmp`, file)
  })
}

interface Line {
  readonly seq: number
  readonly branch: string
}

type Settled = (typeof SettleInput.Type)['rows'][number]

/** A batch this process gates: its lease, the lane it runs on, and the rows it wrote since the claim. */
interface HeldLease {
  readonly id: string
  readonly host: string
  readonly lines: ReadonlyArray<Line>
  readonly rows: Array<LedgerRow & { readonly state: Settled['state'] }>
  lane: number
  ended: boolean
}

/** What the consumer and its pusher ask of the shared queue, beside the ledger itself. */
export interface SharedLeases {
  /** The copy asks the store when it is due: a line another host enqueued starts no turn here by itself. */
  readonly refresh: Effect.Effect<void>
  /** Leases a former consumer of this host left, taken into memory: the lines they still hold. */
  readonly recover: Effect.Effect<ReadonlyArray<number>, LandingQueueUnavailable>
  /** Every lease with no line in `keep` ends now, so its lines wait for any host again instead of for the expiry. */
  readonly giveBack: (keep: ReadonlyArray<number>) => Effect.Effect<void>
  /** The lines of `lines` this host may gate: none when other hosts were faster, or the store did not answer. */
  readonly claim: (lines: ReadonlyArray<Line>, lander: string) => Effect.Effect<ReadonlyArray<Line>>
  /** The lines other hosts gate now, with the lander each names. */
  readonly elsewhere: Effect.Effect<ReadonlyArray<Line>>
  /**
   * One lane's batch: its lease is renewed while `gate` runs and ends with it, whatever its outcome; `mine` is false once
   * another consumer of this host took the batch over, which then ends the lease itself.
   */
  readonly during: (input: {
    readonly lane: number
    readonly lines: ReadonlyArray<Line>
    readonly gate: Effect.Effect<void>
    readonly mine: Effect.Effect<boolean>
  }) => Effect.Effect<void>
  readonly turn: (lane: number) => PushTurnPort
}

/** The one push turn of the shared queue, as a lane's pusher asks for it. */
export interface PushTurnPort {
  /** `waiting`: another host pushes, or the store did not answer; `lost`: the lease expired, so this batch may not push. */
  readonly take: Effect.Effect<'granted' | 'waiting' | 'lost'>
  readonly give: Effect.Effect<void>
}

export type SharedLedger = HostLedger & { readonly leases: SharedLeases; readonly sync: Effect.Effect<void, LandingQueueUnavailable> }

const refused = (error: LandingStoreUnavailable | LandingQueueBusy) => new LandingQueueUnavailable({ message: error.message, hint: error.hint })
const broken = (error: { readonly message: string }) =>
  new LandingQueueUnavailable({
    message: `the ledger's copy could not be written: ${error.message}`,
    hint: 'Check that this machine can write the queue folder.',
  })

const isMark = (state: LandingStatus): state is (typeof MarkInput.Type)['state'] => state !== 'running' && state !== 'host-failed'
const isSettled = (state: LandingStatus): state is Settled['state'] => state !== 'cancelled'
/** The states that decide a line of a batch: with one on every line, the batch is over. */
const decided = new Set<LandingStatus>(['pushed', 'refused', 'queued', 'held'])

export const makeSharedLandingLedger = Effect.fnUntraced(function* (input: {
  readonly directory: string
  readonly store: LandingStore
  /** This host's landers: a lease carries the name of the one that gates it. */
  readonly landers: ReadonlyArray<string>
  /** How old the copy may get before a read asks the store again; one question per host, shared through the marker. */
  readonly syncMillis?: number
  readonly leaseMillis?: number
  readonly renewMillis?: number
  /** Between two tries of a store that did not answer, or whose push turn another host holds. */
  readonly retryMillis?: number
  readonly lockRetryMillis?: number
  readonly lockTries?: number
  readonly lockStaleMillis?: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = yield* makeLandingLedger(input)
  const { store } = input
  const syncMillis = input.syncMillis ?? 5000
  const leaseMillis = input.leaseMillis ?? 300_000
  const renewMillis = input.renewMillis ?? 60_000
  const retryMillis = input.retryMillis ?? 5000
  const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
  const marker = provide(SharedMarkers.read(input.directory))
  const held = new Map<string, HeldLease>()
  let quietUntil = 0

  const leaseOf = (seq: number) => Option.fromNullishOr([...held.values()].find(lease => lease.lines.some(line => line.seq === seq)))
  const clearRefused = (branch: string) => fs.remove(RefusedNote.file({ path, directory: input.directory, branch })).pipe(Effect.ignore)

  const pull = Effect.fnUntraced(function* (from: number) {
    // A process that stopped between the append and the marker left rows the marker does not count: never write them twice.
    const known = new Set((yield* fs.readFileString(files.file)).split('\n').slice(-2 * eventPage))
    let cursor = from
    let full = true
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each page starts where the last one ended
    while (full) {
      const page: ReadonlyArray<StoredEvent> = yield* store.events(cursor)
      const lines = page
        .map(event => LedgerFormat.line({ seq: event.seq, at: LedgerFormat.time(event.at), branch: event.branch, state: event.state, detail: event.detail }))
        .filter(line => !known.has(line.slice(0, -1)))
      if (lines.length > 0) yield* fs.writeFileString(files.file, lines.join(''), { flag: 'a' })
      yield* Effect.forEach(
        page.filter(event => event.state === 'queued' || event.state === 'pushed'),
        event => clearRefused(event.branch),
        { discard: true },
      )
      cursor = page.at(-1)?.id ?? cursor
      full = page.length === eventPage
    }

    return cursor
  })

  const syncWith = (force: boolean) =>
    files
      .withSeqLock(
        Effect.gen(function* () {
          const found = yield* marker
          if (Option.isNone(found))
            return yield* new LandingQueueUnavailable({
              message: `${input.directory} no longer follows the shared landing store`,
              hint: 'Run `landq.sh share` to follow it again, or remove landing_store from landq.conf and restart the consumer.',
            })
          // Another process of this host asked while this one waited for the lock.
          if (!force && (yield* Clock.currentTimeMillis) - found.value.syncedAt < syncMillis) return
          const cursor = yield* pull(found.value.cursor)
          yield* provide(SharedMarkers.write(input.directory, { url: found.value.url, cursor, syncedAt: yield* Clock.currentTimeMillis }))
        }),
      )
      .pipe(
        Effect.catchTags({
          LandingStoreUnavailable: error => Effect.fail(refused(error)),
          LandingQueueBusy: error => Effect.fail(refused(error)),
          PlatformError: error => Effect.fail(broken(error)),
        }),
        Effect.withSpan('landing ledger shared sync'),
      )
  const sync = syncWith(true)

  /** A read's own sync: when the store is away the copy answers, and nobody asks again for half a minute. */
  const refresh = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    if (now < quietUntil) return
    const found = yield* marker
    if (Option.isSome(found) && now - found.value.syncedAt < syncMillis) return
    yield* syncWith(false).pipe(
      Effect.catch(error => {
        quietUntil = now + 30_000
        return Effect.logWarning(`landing queue: reading this host's copy of the ledger, the shared store did not answer: ${error.message}`)
      }),
    )
  })

  /** After a write the store took: the copy follows now, and a store that stops answering there only delays the copy. */
  const follow = sync.pipe(
    Effect.catch(error => Effect.logWarning(`landing queue: the write is in the shared store, this host's copy follows later: ${error.message}`)),
  )

  /** Two more tries, `retryMillis` apart: a write that still fails is the caller's to report. */
  const steady = <A>(write: Effect.Effect<A, LandingStoreUnavailable>): Effect.Effect<A, LandingQueueUnavailable> => {
    const again = (left: number): Effect.Effect<A, LandingStoreUnavailable> =>
      left === 0 ? write : Effect.catch(write, () => Effect.andThen(Effect.sleep(Duration.millis(retryMillis)), again(left - 1)))
    return Effect.mapError(again(2), refused)
  }

  const rows = Effect.andThen(refresh, files.rows).pipe(Effect.map(found => [...found, ...[...held.values()].flatMap(lease => lease.rows)]))
  const latest = Effect.map(rows, LedgerFormat.latest)

  /** The verdicts of a lease the store no longer knows, written as a word about their lines; one it already has is not repeated. */
  const markVerdicts = Effect.fnUntraced(function* (lease: HeldLease) {
    yield* follow
    const now = LedgerFormat.latest(yield* files.rows.pipe(Effect.orElseSucceed((): ReadonlyArray<LedgerRow> => [])))
    for (const row of LedgerFormat.latest(lease.rows)) {
      if (row.state !== 'pushed' && row.state !== 'refused') continue
      const known = now.find(other => other.seq === row.seq)
      if (known !== undefined && known.state === row.state && known.detail === row.detail) continue
      yield* steady(store.mark({ seq: row.seq, branch: row.branch, state: row.state, detail: row.detail })).pipe(Effect.ignore)
    }
  })

  /**
   * The lease's end. A pushed row needs the push turn at its fence, so the turn is taken (again) first: its holder gets
   * the same fence, and one that gave it back after its push waits for the host that pushes now. A store that stays away
   * for a whole lease has given the lines back by then: they gate again, and a line already on main says so.
   */
  const settle = Effect.fnUntraced(function* (lease: HeldLease) {
    if (lease.ended) return
    lease.ended = true
    const until = (yield* Clock.currentTimeMillis) + leaseMillis
    const pushed = lease.rows.some(row => row.state === 'pushed')
    const settled = lease.rows.map((row): Settled => ({ seq: row.seq, state: row.state, detail: row.detail }))
    const once = Effect.gen(function* () {
      const turn = pushed ? yield* store.pushTurn({ lease: lease.id, host: lease.host }) : undefined
      if (turn?._tag === 'Busy') return 'again' as const
      if (turn?._tag === 'Lost') return 'lost' as const
      const result = yield* store.settle({
        lease: lease.id,
        host: lease.host,
        rows: settled,
        ...(turn === undefined ? {} : { fence: turn.fence }),
      })

      return result._tag === 'Settled' ? ('settled' as const) : result._tag === 'Lost' ? ('lost' as const) : ('again' as const)
    }).pipe(Effect.orElseSucceed(() => 'again' as const))
    let outcome = yield* once
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one try after another, a pause between
    while (outcome === 'again' && (yield* Clock.currentTimeMillis) < until) {
      yield* Effect.sleep(Duration.millis(retryMillis))
      // Waiting for another host's push must not cost the lease: it is as alive as a gate.
      yield* store.renew({ lease: lease.id, host: lease.host, leaseMillis }).pipe(Effect.ignore)
      outcome = yield* once
    }
    if (outcome === 'lost') yield* markVerdicts(lease)
    if (outcome === 'again')
      yield* Effect.logWarning(
        `landing queue: the shared store took no verdict for lease ${lease.id} (${lease.rows.map(row => `${String(row.seq)} ${row.state}`).join(', ')}); its lines queue again when the lease ends`,
      )
    yield* follow
    held.delete(lease.id)
  })

  const append = Effect.fn('landing ledger shared append')(function* (seq: number, branch: string, state: LandingStatus, detail: string) {
    const row = { seq, at: LedgerFormat.time(yield* Clock.currentTimeMillis), branch, state, detail }
    const lease = Option.filter(leaseOf(seq), found => !found.ended)
    if (Option.isSome(lease) && isSettled(state)) {
      lease.value.rows.push({ ...row, state })
      const last = new Map(lease.value.rows.map(entry => [entry.seq, entry.state]))
      if (lease.value.lines.every(line => decided.has(last.get(line.seq) ?? 'running'))) yield* settle(lease.value)
      return row
    }
    // Without a lease a line is not this host's to run or fail; the store says who does.
    if (!isMark(state)) return row
    yield* steady(store.mark({ seq, branch, state, detail }))
    yield* follow

    return row
  })

  const enqueue = Effect.fn('landing ledger shared enqueue')(function* (branch: string, by: string) {
    const result = yield* steady(store.enqueue({ branch, by }))
    yield* follow

    return result._tag === 'Queued'
      ? ({ _tag: 'Queued', seq: result.seq, branch } satisfies EnqueueResult)
      : ({ _tag: 'Already', seq: result.seq, branch, state: result.state } satisfies EnqueueResult)
  })

  /**
   * A line whose gate runs is refused: the store has no word for a withdrawn line, so another host would push or gate it
   * again after an answer that said otherwise.
   */
  const cancel = Effect.fn('landing ledger shared cancel')(function* (key: string, by: string) {
    const result = yield* steady(store.cancel({ key, by }))
    yield* follow
    if (result._tag === 'NotQueued') return { _tag: 'NotQueued', key } satisfies CancelResult
    if (result._tag === 'Running')
      return yield* new LandingQueueUnavailable({
        message: `${key} is running its gate, and a queue shared by several machines cannot withdraw a running line: a green gate still lands it`,
        hint: 'Wait for its verdict. A refused line can be dropped then; a landed one needs a revert.',
      })
    const found = Array.findFirst(yield* latest, row => row.seq === result.seq)
    const row = Option.getOrElse(found, (): LedgerRow => ({
      seq: result.seq,
      at: '',
      branch: key,
      state: 'cancelled',
      detail: `by ${by}`,
    }))

    return { _tag: result._tag, row } satisfies CancelResult
  })

  const drop = Effect.fn('landing ledger shared drop')(function* (event: { readonly seq: number; readonly branch: string; readonly by: string }) {
    const row = yield* append(event.seq, event.branch, 'cancelled', `dropped by=${event.by}`)
    yield* clearRefused(event.branch)

    return row
  })

  const waitFor = LedgerWait.of({ fs, file: files.file, latest })
  /** A verdict another host wrote reaches this copy only when somebody asks the store: the waiter does, at the copy's own pace. */
  const wait: HostLedger['wait'] = (seq, options) => waitFor(seq, { ...options, pollMillis: Math.min(options?.pollMillis ?? syncMillis, syncMillis) })

  const hold = (id: string, host: string, lines: ReadonlyArray<Line>) => held.set(id, { id, host, lines, rows: [], lane: 0, ended: false })

  const recover = Effect.gen(function* () {
    yield* sync
    const snapshot = yield* steady(store.snapshot)
    for (const lease of snapshot.leases) {
      if (!input.landers.includes(lease.host) || held.has(lease.id)) continue
      hold(
        lease.id,
        lease.host,
        snapshot.lines.filter(line => line.state === 'running' && lease.seqs.includes(line.seq)).map(line => ({ seq: line.seq, branch: line.branch })),
      )
    }

    return [...held.values()].flatMap(lease => lease.lines.map(line => line.seq))
  })

  const giveBack = (keep: ReadonlyArray<number>) =>
    Effect.forEach(
      [...held.values()].filter(lease => !lease.lines.some(line => keep.includes(line.seq))),
      settle,
      { discard: true },
    )

  const claim: SharedLeases['claim'] = Effect.fnUntraced(function* (lines, lander) {
    if (Array.isReadonlyArrayEmpty(lines)) return []
    const answer = yield* store
      .claim({ host: lander, max: lines.length, leaseMillis, seqs: lines.map(line => line.seq) })
      .pipe(
        Effect.catch(error => Effect.logWarning(`landing queue: no batch claimed on ${lander}: ${error.message}`).pipe(Effect.as({ _tag: 'Empty' } as const))),
      )
    const granted = answer._tag === 'Empty' ? [] : answer.lines.map(line => ({ seq: line.seq, branch: line.branch }))
    if (answer._tag === 'Claimed') hold(answer.lease, lander, granted)
    yield* follow

    return granted
  })

  const elsewhere = files.rows.pipe(
    Effect.map(found =>
      LedgerFormat.latest(found)
        .filter(row => row.state === 'running' && Option.isNone(leaseOf(row.seq)))
        .map(row => ({ seq: row.seq, branch: row.branch })),
    ),
    Effect.orElseSucceed((): ReadonlyArray<Line> => []),
  )

  const renewing = (lease: HeldLease) =>
    Effect.gen(function* () {
      let pause = renewMillis
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one renewal per pause while the gate runs
      while (!lease.ended) {
        yield* Effect.sleep(Duration.millis(pause))
        const answer = yield* store.renew({ lease: lease.id, host: lease.host, leaseMillis }).pipe(Effect.option)
        if (Option.isSome(answer) && answer.value._tag === 'Lost') return
        pause = Option.isSome(answer) ? renewMillis : retryMillis
      }
    })

  const during: SharedLeases['during'] = ({ lane, lines, gate, mine }) => {
    const lease = Option.flatMap(Array.head(lines), line => leaseOf(line.seq))
    if (Option.isNone(lease)) return gate
    lease.value.lane = lane

    const end = Effect.flatMap(mine, still => (still ? settle(lease.value) : Effect.sync(() => held.delete(lease.value.id))))

    return Effect.scoped(Effect.andThen(Effect.forkScoped(renewing(lease.value)), gate)).pipe(Effect.ensuring(end))
  }

  const turn = (lane: number): PushTurnPort => {
    const mine = Effect.sync(() => Option.fromNullishOr([...held.values()].find(lease => lease.lane === lane && !lease.ended)))
    return {
      take: Effect.flatMap(
        mine,
        Option.match({
          onNone: () => Effect.succeed('lost' as const),
          onSome: lease =>
            store.pushTurn({ lease: lease.id, host: lease.host }).pipe(
              Effect.map(answer => (answer._tag === 'Granted' ? ('granted' as const) : answer._tag === 'Lost' ? ('lost' as const) : ('waiting' as const))),
              Effect.orElseSucceed(() => 'waiting' as const),
            ),
        }),
      ),
      give: Effect.flatMap(
        mine,
        Option.match({
          onNone: () => Effect.void,
          // Not given back, the turn still ends with the lease.
          onSome: lease => steady(store.releaseTurn({ lease: lease.id, host: lease.host })).pipe(Effect.ignore),
        }),
      ),
    }
  }

  return {
    file: files.file,
    rows,
    latest,
    withdrawn: files.withdrawn,
    append,
    note: files.note,
    enqueue,
    cancel,
    drop,
    wait,
    withSeqLock: files.withSeqLock,
    sync,
    leases: { refresh, recover, giveBack, claim, elsewhere, during, turn },
  } satisfies SharedLedger
})
