import type { OperationDef } from '@notrecode/kernel/operation'
import type { ClientError } from '@notrecode/web-plugin/errors'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { Context, Effect } from 'effect'
import type { LayoutDocumentMissing, LayoutPresetMissing, LayoutStorageFailure } from '@notrecode/runtime-contracts/layout-operations'
import type { PresetShape, LayoutDocument, LayoutDocumentInvalid } from '@notrecode/runtime-contracts/layout'

/**
 * What a layout store call can fail with: the `docklayout.*` operation's own typed failure, or the transport's
 * (`Disconnected` when the connection drops). A caller can `catchTag` one and decide for itself; the words for each, and
 * what the layout does next, live in `ui/update.ts` (`storeNotices`), once for every store.
 */
export type LayoutStoreFailure = LayoutStorageFailure | LayoutPresetMissing | LayoutDocumentMissing | LayoutDocumentInvalid | ClientError

/**
 * Where the layout reads and writes its layout. The shell provides `kernelStore` (the `docklayout.*`
 * operations over its kernel connection); `browserStore` keeps it in `localStorage` for a page without a kernel
 * (the package demo, `browser-store.ts`). Both import what they need on first use, so providing one at boot costs the entry chunk
 * nothing.
 */
export interface LayoutStoreShape {
  readonly load: Effect.Effect<LayoutDocument | null, LayoutStoreFailure>
  readonly save: (document: LayoutDocument) => Effect.Effect<void, LayoutStoreFailure>
  /** Named layouts shared by the user's devices; a store without them hides the menu's Layouts section. */
  readonly presets?: PresetStore
}

interface PresetStore {
  readonly list: Effect.Effect<ReadonlyArray<{ readonly name: string; readonly panels: number; readonly shape?: PresetShape | undefined }>, LayoutStoreFailure>
  readonly get: (name: string) => Effect.Effect<LayoutDocument, LayoutStoreFailure>
  readonly save: (name: string, document: LayoutDocument) => Effect.Effect<void, LayoutStoreFailure>
  readonly remove: (name: string) => Effect.Effect<void, LayoutStoreFailure>
}

export class LayoutStore extends Context.Service<LayoutStore, LayoutStoreShape>()('notrecode/layout/LayoutStore') {}

/**
 * A kernel call as the transport client (or the kernel itself) makes it: the operation's own error, or the transport's.
 * `ClientError` comes from `@notrecode/web-plugin/errors`, a dependency this package already has, so the layout bundle
 * never carries the transport runtime.
 */
export type Invoke = <I, O, E>(operation: OperationDef<I, O, E, 'query' | 'mutation'>, input: I) => Effect.Effect<O, E | ClientError>

/** The detail of a failure, for the sentence `ui/update.ts` wraps around it. */
export const describe = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : String(error)

const contracts = pageCode(() => import('@notrecode/runtime-contracts/layout-operations'))
const presetCalls = pageCode(() => import('./preset-calls.ts'))

export const kernelStore = (options: { readonly device: string; readonly invoke: Invoke }): LayoutStoreShape => ({
  load: contracts.pipe(
    Effect.flatMap(module => options.invoke(module.layoutGet, { device: options.device })),
    Effect.map(stored => stored.document),
  ),
  save: document =>
    contracts.pipe(
      Effect.flatMap(module => options.invoke(module.layoutSet, { device: options.device, document })),
      Effect.asVoid,
    ),
  presets: {
    list: presetCalls.pipe(Effect.flatMap(calls => calls.PresetCalls.list(options.invoke))),
    get: name => presetCalls.pipe(Effect.flatMap(calls => calls.PresetCalls.get(options.invoke, name))),
    save: (name, document) => presetCalls.pipe(Effect.flatMap(calls => calls.PresetCalls.save(options.invoke, name, document))),
    remove: name => presetCalls.pipe(Effect.flatMap(calls => calls.PresetCalls.remove(options.invoke, name))),
  },
})
