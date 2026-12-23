import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { type HostLedger, LedgerFormat, type LedgerRow, makeLandingLedger } from './landing-ledger.ts'
import type { QueueState } from './landing-queue-state.ts'
import { LandingStoreUnavailable, type LandingStore } from './landing-store.ts'
import * as Model from './landing-store-model.ts'

/**
 * The landing store over the local ledger (plans/work/shared-landing-store.md S2): line states stay in `ledger.tsv`
 * exactly as landq.sh writes them, leases and the push turn sit beside it in `leases.json`, and every command runs under
 * the ledger's own `.seq.lock`, so `landq.sh enqueue` and the current consumer keep writing next to it.
 *
 * With `fleet.state: storage` (R3b-3) the same store reads and writes through `stored`: line states through the stored
 * ledger (its table, `ledger.tsv` the export), the book as the `leases.json` row of the queue state (the file its export).
 */

const decodeBook = Schema.decodeUnknownEffect(Schema.fromJsonString(Model.LeaseBook))
const encodeBook = Schema.encodeEffect(Schema.fromJsonString(Model.LeaseBook))

const openStates = new Set<string>(['queued', 'held', 'running'])
const isOpen = (row: LedgerRow): row is LedgerRow & { readonly state: 'queued' | 'held' | 'running' } => openStates.has(row.state)

export const makeLocalLandingStore = Effect.fnUntraced(function* (input: {
  readonly directory: string
  readonly lockRetryMillis?: number
  readonly lockTries?: number
  readonly lockStaleMillis?: number
  readonly stored?: { readonly ledger: HostLedger; readonly state: QueueState } | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = yield* makeLandingLedger(input)
  const ledger: Pick<HostLedger, 'append' | 'withSeqLock'> = input.stored?.ledger ?? files
  const bookFile = path.join(input.directory, 'leases.json')
  const bookName = path.basename(bookFile)

  const openLines = (rows: ReadonlyArray<LedgerRow>) =>
    LedgerFormat.inQueueOrder(rows)
      .filter(isOpen)
      .map(row => ({ seq: row.seq, branch: row.branch, state: row.state, detail: row.detail }))

  const loadStored = Effect.fnUntraced(function* (stored: NonNullable<typeof input.stored>) {
    const rows = yield* stored.ledger.rows
    // A book `landq.sh` or a files-state server wrote after the row is taken in first (newest writer wins).
    yield* stored.state.reconcile([bookName])
    const bookText = Option.getOrElse(yield* stored.state.read(bookName), () => '')
    const book = bookText === '' ? Model.emptyLeaseBook : yield* decodeBook(bookText)
    const nextSeq = rows.reduce((max, row) => Math.max(max, row.seq), 0) + 1

    return { state: { lines: openLines(rows), nextSeq, book } satisfies Model.StoreState, bookText }
  })

  const load = Effect.gen(function* () {
    if (input.stored !== undefined) return yield* loadStored(input.stored)
    const text = yield* fs.readFileString(files.file)
    const lines = openLines(LedgerFormat.rows(text))
    const bookText = yield* fs.readFileString(bookFile).pipe(Effect.orElseSucceed(() => ''))
    const book = bookText === '' ? Model.emptyLeaseBook : yield* decodeBook(bookText)

    return { state: { lines, nextSeq: LedgerFormat.nextSeq(text), book } satisfies Model.StoreState, bookText }
  })

  const persist = Effect.fnUntraced(function* (step: Model.Step<unknown>, bookText: string) {
    yield* Effect.forEach(step.events, event => ledger.append(event.seq, event.branch, event.state, event.detail), { discard: true })
    const next = yield* encodeBook(step.state.book)
    if (next === bookText) return
    if (input.stored !== undefined) return yield* input.stored.state.write(bookName, next)
    yield* fs.writeFileString(`${bookFile}.tmp`, next)
    yield* fs.rename(`${bookFile}.tmp`, bookFile)
  })

  const transact = <A>(command: (state: Model.StoreState, now: number) => Model.Step<A>) =>
    ledger
      .withSeqLock(
        Effect.gen(function* () {
          const loaded = yield* load
          const now = yield* Clock.currentTimeMillis
          const step = Model.StoreModel.applyAt(loaded.state, now, state => command(state, now))
          yield* persist(step, loaded.bookText)

          return step.result
        }),
      )
      .pipe(
        Effect.mapError(
          error =>
            new LandingStoreUnavailable({
              message: `The local landing store in ${input.directory} failed: ${error.message}`,
              hint: 'Check that the queue folder is writable; a held .seq.lock older than a minute is taken over on its own.',
            }),
        ),
        Effect.withSpan('landing store local'),
      )

  return {
    enqueue: request => transact(state => Model.StoreModel.enqueue(state, request)),
    claim: request => transact((state, now) => Model.StoreModel.claim(state, now, request)),
    renew: request => transact((state, now) => Model.StoreModel.renew(state, now, request)),
    pushTurn: request => transact(state => Model.StoreModel.pushTurn(state, request)),
    settle: request => transact(state => Model.StoreModel.settle(state, request)),
    cancel: request => transact(state => Model.StoreModel.cancel(state, request)),
    snapshot: transact(state => ({ state, events: [], result: Model.StoreModel.snapshot(state) })),
  } satisfies LandingStore
})
