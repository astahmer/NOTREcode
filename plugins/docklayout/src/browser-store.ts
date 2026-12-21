import { Effect, Schema } from 'effect'
import { LayoutDocument } from '@notrecode/runtime-contracts/layout'
import { describe, type LayoutStoreFailure, type LayoutStoreShape } from './store.ts'

/** The layout in `localStorage`, for a page without a kernel (the package demo). */
const encode = Schema.encodeEffect(Schema.fromJsonString(LayoutDocument))
const parse = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

/** The failure class lives with the contracts, which the entry chunk does not carry: a store loads it on first use. */
const contracts = Effect.promise(() => import('@notrecode/runtime-contracts/layout-operations'))

/**
 * Browser storage refused the layout, with the browser's own words: the write threw (a full quota, a private window) or
 * the stored text does not decode. A `LayoutStorageFailure` like the kernel's, so a caller catches both stores the same
 * way; the sentence around it lives in `ui/update.ts` (`storeNotices`).
 */
const storageFailure = (detail: string): Effect.Effect<never, LayoutStoreFailure> =>
  contracts.pipe(
    Effect.flatMap(module =>
      Effect.fail(
        new module.LayoutStorageFailure({
          message: detail,
          hint: 'Free space in this browser profile, or reload the page; the arrangement on screen stays, and it is saved again with your next change.',
        }),
      ),
    ),
  )

export const browserStore = (options: { readonly key: string; readonly storage: Pick<Storage, 'getItem' | 'setItem'> }): LayoutStoreShape => ({
  load: Effect.gen(function* () {
    const text = options.storage.getItem(options.key)
    if (text === null) return null
    const { Documents } = yield* Effect.promise(() => import('@notrecode/runtime-contracts/layout'))
    return yield* parse(text).pipe(Effect.flatMap(Documents.decodeDocument))
  }).pipe(Effect.catch(error => storageFailure(describe(error)))),
  save: document =>
    encode(document).pipe(
      Effect.flatMap(text => Effect.try({ try: () => options.storage.setItem(options.key, text), catch: cause => describe(cause) })),
      Effect.catch(error => storageFailure(describe(error))),
    ),
})
