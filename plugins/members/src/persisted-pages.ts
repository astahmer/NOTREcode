import { Codecs } from '@notrecode/kernel/codecs'
import type { Participant } from '@notrecode/kernel/invocation'
import { Policy } from './policy.ts'
import { type InvalidateWhere, Invalidation, type RequestOptions, type TransportClient } from '@notrecode/transport/client'
import { Clock, Duration, Effect, Option, Predicate, Schema, type Scope } from 'effect'

/** One answer on the device: `bytes` is its JSON length, `at` when it was written. */
export interface DeviceRow {
  readonly key: string
  readonly value: Schema.Json
  readonly at: number
  readonly bytes: number
}

/** The device store under the pages, IndexedDB in a browser (`indexedDbRows`). */
export interface DeviceRows {
  readonly get: (key: string) => Effect.Effect<Option.Option<DeviceRow>>
  readonly write: (options: { readonly put: ReadonlyArray<DeviceRow>; readonly remove: ReadonlyArray<string> }) => Effect.Effect<void>
  /** Every row's key, age and size, for the caps. */
  readonly sizes: Effect.Effect<ReadonlyArray<Omit<DeviceRow, 'value'>>>
  readonly clear: Effect.Effect<void>
}

/** What `threads.access` says of one thread, as far as keeping its pages goes. */
export interface PageAccess {
  readonly visibility: 'shared' | 'private'
  readonly createdBy: string | null
  readonly enforced: boolean
}

// t3code's bounds for a client cache: enough for the threads a person reopens, never the whole history.
const caps = { rows: 256, bytes: 32 * 1024 * 1024, rowBytes: 4 * 1024 * 1024, age: Duration.days(30) }
const firstWriteAfter = Duration.millis(500)
const writeEvery = Duration.seconds(10)
// A thread made private stops being kept within a minute, without asking the server on every page.
const verdictFor = Duration.minutes(1)
const pages = 'messages.list'

const OlderPage = Schema.Struct({ thread: Schema.String, order: Schema.Literal('desc'), cursor: Schema.Number })
type OlderPage = typeof OlderPage.Type

/**
 * Only a thread's page below a cursor is kept: a new message lands above it, so nothing but deleting the thread changes
 * it. Only a thread the participant started and shares, or any thread while no organization exists: a private thread and
 * one shared with them never reach the device. An unreadable access keeps nothing.
 */
export const keepsPage = (options: { readonly participant: string; readonly access: PageAccess | undefined }) =>
  options.access !== undefined && (!options.access.enforced || (options.access.visibility === 'shared' && options.access.createdBy === options.participant))

/**
 * A thread's older pages on the device: the first write lands 500 ms after an answer, the next ones at most every 10 s;
 * past 256 rows or 32 MiB the oldest go, and a row older than 30 days is never drawn.
 */
export const pageStore = Effect.fn('page store')(function* (options: {
  readonly rows: DeviceRows
  readonly access: (thread: string) => Effect.Effect<PageAccess | undefined>
}) {
  const scope: Scope.Scope = yield* Effect.scope
  const pending = new Map<string, DeviceRow>()
  const verdicts = new Map<string, { readonly keeps: boolean; readonly at: number }>()
  let lastWrite: number | undefined
  let scheduled = false

  const evict = Effect.gen(function* () {
    const sizes = [...(yield* options.rows.sizes)].sort((left, right) => left.at - right.at)
    let total = sizes.reduce((sum, row) => sum + row.bytes, 0)
    const remove: Array<string> = []
    for (const row of sizes) {
      if (sizes.length - remove.length <= caps.rows && total <= caps.bytes) break
      remove.push(row.key)
      total -= row.bytes
    }
    if (remove.length > 0) yield* options.rows.write({ put: [], remove })
  })
  const flush = Effect.gen(function* () {
    scheduled = false
    lastWrite = yield* Clock.currentTimeMillis
    const put = Array.from(pending.values())
    if (put.length === 0) return
    pending.clear()
    yield* options.rows.write({ put, remove: [] })
    yield* evict
  })
  const schedule = Effect.gen(function* () {
    if (scheduled) return
    scheduled = true
    const now = yield* Clock.currentTimeMillis
    const wait = lastWrite === undefined ? firstWriteAfter : Duration.max(firstWriteAfter, Duration.millis(Duration.toMillis(writeEvery) - (now - lastWrite)))
    yield* Effect.forkIn(Effect.andThen(Effect.sleep(wait), flush), scope)
  })

  return {
    /** Whether `participant` keeps the thread's pages, asked of the server at most once a minute per thread. */
    admits: (read: { readonly participant: Participant; readonly thread: string }) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const participant = Policy.subjectOf(read.participant).id
        const verdictKey = `${participant}\u0000${read.thread}`
        const known = verdicts.get(verdictKey)
        if (known !== undefined && now - known.at < Duration.toMillis(verdictFor)) return known.keeps
        const keeps = keepsPage({ participant, access: yield* options.access(read.thread) })
        verdicts.set(verdictKey, { keeps, at: now })

        return keeps
      }),
    get: (key: string) =>
      Effect.gen(function* () {
        const kept = pending.get(key)
        const found = kept === undefined ? yield* options.rows.get(key) : Option.some(kept)
        const now = yield* Clock.currentTimeMillis

        return Option.flatMap(found, row => (now - row.at < Duration.toMillis(caps.age) ? Option.some(row.value) : Option.none()))
      }),
    put: (key: string, value: Schema.Json) =>
      Effect.gen(function* () {
        const bytes = JSON.stringify(value).length
        if (bytes > caps.rowBytes) return
        pending.set(key, { key, value, at: yield* Clock.currentTimeMillis, bytes })
        yield* schedule
      }),
    remove: (keys: ReadonlyArray<string>) =>
      Effect.suspend(() => {
        for (const key of keys) pending.delete(key)
        return keys.length === 0 ? Effect.void : options.rows.write({ put: [], remove: keys })
      }),
    clear: Effect.suspend(() => {
      pending.clear()
      verdicts.clear()
      return options.rows.clear
    }),
    // A reload lands inside the 10 s between writes: the page writes what is pending as it hides or unloads.
    writeNow: flush,
  }
})

type PageStore = Effect.Success<ReturnType<typeof pageStore>>

/**
 * `client` with each kept read of a thread's older page drawn from `store` when it holds it, and kept there after: a
 * reloaded tab draws a page it already read without asking a busy server. A refused token empties the store.
 */
export const persistingPages = Effect.fn('persisting pages')(function* (options: { readonly client: TransportClient; readonly store: PageStore }) {
  const scope: Scope.Scope = yield* Effect.scope
  const client = options.client
  const store = options.store
  // The pages this tab drew or kept, by device key: what a write or a view's `invalidate` can make stale.
  const held = new Map<string, OlderPage>()
  // The pages being read from the server, each marked once a write naming it lands. Only that one stales it: a scrolling
  // page sends writes that name nothing (`threads.seen`, `docklayout.set`) during every page it reads.
  const reading = new Set<{ readonly page: OlderPage; lost: boolean }>()

  const remove = (keys: ReadonlyArray<string>) =>
    Effect.suspend(() => {
      for (const key of keys) held.delete(key)
      return store.remove(keys)
    })
  // A write naming the pages, or a view's `invalidate`: the matching pages leave the device, and one in flight is not kept.
  const stale = (named: { readonly operations: ReadonlyArray<string> | undefined; readonly where?: InvalidateWhere }) =>
    Effect.suspend(() => {
      if (named.operations === undefined || !named.operations.some(pattern => Invalidation.matches(pages, pattern))) return Effect.void
      for (const flight of reading) if (Invalidation.holds(flight.page, named.where)) flight.lost = true

      return remove(Array.from(held).flatMap(([key, page]) => (Invalidation.holds(page, named.where) ? [key] : [])))
    })
  // A device row is the participant's alone: another account signed in on the same browser never draws it.
  const keyOf = (page: OlderPage) => `${client.participant.installation ?? ''}\u0000${client.participant.id}\u0000${page.thread}\u0000${page.cursor}`
  // Only a kept read of a thread's page below a cursor, answered by the server alone (no pin, no correlation).
  const pageOf = (read: { readonly operation: string; readonly input: unknown; readonly options: RequestOptions | undefined }) =>
    read.operation === pages && read.options?.keep === true && read.options.correlationId === undefined && read.options.pin === undefined
      ? Schema.decodeUnknownOption(OlderPage)(read.input)
      : Option.none()
  // Signed out, or a refused token: nothing of the participant stays on the device.
  const forget = Effect.andThen(
    Effect.sync(() => held.clear()),
    store.clear,
  )
  const clearRefused = (error: unknown) => (Predicate.isTagged(error, 'Unauthenticated') ? forget : Effect.void)
  const throughDevice = <A, E>(read: {
    readonly page: OlderPage
    readonly decode: (value: Schema.Json) => Effect.Effect<Option.Option<A>>
    readonly encode: (value: A) => Effect.Effect<Option.Option<Schema.Json>>
    readonly server: Effect.Effect<A, E>
  }) =>
    Effect.gen(function* () {
      const key = keyOf(read.page)
      const admitted = store.admits({ participant: client.participant, thread: read.page.thread })
      const onDevice = yield* Effect.flatMap(store.get(key), Option.match({ onNone: () => Effect.succeedNone, onSome: read.decode }))
      if (Option.isSome(onDevice)) {
        held.set(key, read.page)
        // Drawn at once: a page of a thread the participant stopped keeping (made private) leaves the device after.
        yield* Effect.forkIn(
          Effect.flatMap(admitted, keeps => (keeps ? Effect.void : remove([key]))),
          scope,
        )
        return onDevice.value
      }
      const flight = { page: read.page, lost: false }
      reading.add(flight)
      const answer = yield* Effect.onError(read.server, () => Effect.sync(() => reading.delete(flight)))
      const keepIt = Effect.gen(function* () {
        if (!(yield* admitted)) return
        const value = yield* read.encode(answer)
        // A write naming the page while it was read, or while `admits` ran, made the answer stale.
        if (flight.lost || Option.isNone(value)) return
        held.set(key, read.page)
        yield* store.put(key, value.value)
      })
      yield* Effect.forkIn(
        Effect.ensuring(
          keepIt,
          Effect.sync(() => reading.delete(flight)),
        ),
        scope,
      )

      return answer
    })

  const persisting: TransportClient = {
    ...client,
    invoke: (operation, input, requestOptions) =>
      Effect.gen(function* () {
        if (operation.kind !== 'query') yield* stale({ operations: operation.invalidates })
        const page = pageOf({ operation: operation.id, input, options: requestOptions })
        const server = client.invoke(operation, input, requestOptions)
        if (Option.isNone(page)) return yield* server
        const codec = Codecs.json(operation.output)

        return yield* throughDevice({
          page: page.value,
          decode: value => Effect.option(Schema.decodeUnknownEffect(codec)(value)),
          encode: value => Effect.option(Schema.encodeUnknownEffect(codec)(value)),
          server,
        })
      }).pipe(Effect.tapError(clearRefused)),
    invokeById: (operation, input, requestOptions) =>
      Effect.gen(function* () {
        if (requestOptions?.readOnly !== true) yield* stale({ operations: requestOptions?.invalidates })
        const page = pageOf({ operation, input, options: requestOptions })
        const server = client.invokeById(operation, input, requestOptions)
        if (Option.isNone(page)) return yield* server

        return yield* throughDevice({ page: page.value, decode: Effect.succeedSome, encode: Effect.succeedSome, server })
      }).pipe(Effect.tapError(clearRefused)),
    invalidate: named => Effect.andThen(stale(named), client.invalidate?.(named) ?? Effect.void),
    forget,
  }

  return persisting
})
