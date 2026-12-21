import { Effect, Option, Schema } from 'effect'
import type { DeviceRow, DeviceRows } from './persisted-pages.ts'

const database = 'notrecode-keep-v1'
const store = 'answers'
// Each row's key, age and size apart from its value, so the caps never load 32 MiB of pages.
const sizesStore = 'sizes'

const StoredSize = Schema.Struct({ key: Schema.String, at: Schema.Number, bytes: Schema.Number })
const StoredRow = Schema.Struct({ ...StoredSize.fields, value: Schema.Json })
const decodeRow = Schema.decodeUnknownOption(StoredRow)
const decodeSizes = Schema.decodeUnknownOption(Schema.Array(StoredSize))

/** The browser's IndexedDB refused a request or a transaction: the page reads the server instead. */
class DeviceStoreFailed extends Schema.TaggedError<DeviceStoreFailed>()('DeviceStoreFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const failed = (cause: DOMException | null, what: string) =>
  new DeviceStoreFailed({
    message: cause?.message ?? `IndexedDB ${what}`,
    hint: 'kept pages load from the server; clear site data if it repeats',
  })

const settled = <A>(request: IDBRequest<A>) =>
  Effect.callback<A, DeviceStoreFailed>(resume => {
    request.onsuccess = () => resume(Effect.succeed(request.result))
    request.onerror = () => resume(Effect.fail(failed(request.error, 'request failed')))
  })

const committed = (transaction: IDBTransaction) =>
  Effect.callback<void, DeviceStoreFailed>(resume => {
    transaction.oncomplete = () => resume(Effect.void)
    transaction.onabort = () => resume(Effect.fail(failed(transaction.error, 'transaction aborted')))
    transaction.onerror = () => resume(Effect.fail(failed(transaction.error, 'transaction failed')))
  })

/**
 * The browser's device store for kept pages, or `None` where IndexedDB is missing or refused (a private window). A
 * failed read or write loses nothing but speed: it is logged and the page reads the server.
 */
export const indexedDbRows: Effect.Effect<Option.Option<DeviceRows>> = Effect.gen(function* () {
  if (globalThis.indexedDB === undefined) return Option.none()
  const opening = globalThis.indexedDB.open(database, 1)
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore(store, { keyPath: 'key' })
    opening.result.createObjectStore(sizesStore, { keyPath: 'key' })
  }
  const db = yield* settled(opening)
  const quietly =
    <A>(fallback: A) =>
    (effect: Effect.Effect<A, DeviceStoreFailed>) =>
      effect.pipe(Effect.catch(error => Effect.as(Effect.logWarning('the device store failed; reading the server instead', error.message), fallback)))

  const rows: DeviceRows = {
    get: key =>
      Effect.suspend(() => settled(db.transaction(store, 'readonly').objectStore(store).get(key))).pipe(
        Effect.map(found => decodeRow(found)),
        quietly(Option.none<DeviceRow>()),
      ),
    write: options =>
      Effect.suspend(() => {
        const transaction = db.transaction([store, sizesStore], 'readwrite')
        const answers = transaction.objectStore(store)
        const sizes = transaction.objectStore(sizesStore)
        for (const row of options.put) {
          answers.put(row)
          sizes.put({ key: row.key, at: row.at, bytes: row.bytes })
        }
        for (const key of options.remove) {
          answers.delete(key)
          sizes.delete(key)
        }
        return committed(transaction)
      }).pipe(quietly<void>(undefined)),
    sizes: Effect.suspend(() => settled(db.transaction(sizesStore, 'readonly').objectStore(sizesStore).getAll())).pipe(
      Effect.map(found => Option.getOrElse(decodeSizes(found), () => [])),
      quietly<ReadonlyArray<Omit<DeviceRow, 'value'>>>([]),
    ),
    clear: Effect.suspend(() => {
      const transaction = db.transaction([store, sizesStore], 'readwrite')
      transaction.objectStore(store).clear()
      transaction.objectStore(sizesStore).clear()
      return committed(transaction)
    }).pipe(quietly<void>(undefined)),
  }

  return Option.some(rows)
}).pipe(Effect.catch(error => Effect.as(Effect.logWarning('no device store for kept pages', error.message), Option.none())))
