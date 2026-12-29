import { Effect, Option, Queue, Schema, Stream } from 'effect'

export class BrowserStorageRefused extends Schema.TaggedError<BrowserStorageRefused, { readonly brand: unique symbol }>()('BrowserStorageRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Reaching the storage throws where the browser forbids it, and writing to it when it is full. */
// oxlint-disable-next-line antislop/no-export-bag -- the browser storage seam: the five settings storages in this plugin wrap local and session storage, read or set aside, and watch changes through these three helpers
export const withBrowserStorage = <A>(access: (storage: Storage) => A): Effect.Effect<A, BrowserStorageRefused> =>
  Effect.try({
    try: () => access(globalThis.localStorage),
    catch: cause =>
      new BrowserStorageRefused({
        message: `Browser storage is unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
        hint: 'Allow this page to store data in the browser, or open it in a normal window rather than private mode, then retry.',
      }),
  })

const freeAsideKey = (storage: Storage, key: string): string => {
  let number = 1
  while (storage.getItem(`${key}:unreadable:${number}`) !== null) {
    number += 1
  }
  return `${key}:unreadable:${number}`
}

export interface StoredValue<A> {
  readonly value: A
  readonly setAsideAs: string | null
}

export const readOrSetAside = <A>(storage: Storage, key: string, decode: (stored: string) => Option.Option<A>, empty: A): StoredValue<A> => {
  const stored = storage.getItem(key)
  if (stored === null) {
    return { value: empty, setAsideAs: null }
  }
  const decoded = decode(stored)
  if (Option.isSome(decoded)) {
    return { value: decoded.value, setAsideAs: null }
  }
  const setAsideAs = freeAsideKey(storage, key)
  storage.setItem(setAsideAs, stored)
  storage.removeItem(key)
  return { value: empty, setAsideAs }
}

/** The browser's own `storage` event only reaches its other windows: `pageEvent` tells the panels of this page. */
export const storageChanges = <A>(options: {
  readonly pageEvent: string
  readonly inThisPage: (event: Event) => A | null
  readonly inAnotherWindow: (event: StorageEvent) => A | null
}) =>
  Stream.callback<A>(queue => {
    const hearInThisPage = (event: Event) => {
      const change = options.inThisPage(event)
      return change !== null && Queue.offerUnsafe(queue, change)
    }
    const hearInAnotherWindow = (event: StorageEvent) => {
      const change = options.inAnotherWindow(event)
      return change !== null && Queue.offerUnsafe(queue, change)
    }
    return Effect.acquireRelease(
      Effect.sync(() => {
        globalThis.window.addEventListener(options.pageEvent, hearInThisPage)
        globalThis.window.addEventListener('storage', hearInAnotherWindow)
      }),
      () =>
        Effect.sync(() => {
          globalThis.window.removeEventListener(options.pageEvent, hearInThisPage)
          globalThis.window.removeEventListener('storage', hearInAnotherWindow)
        }),
    )
  })
