import type { LayoutStoreShape } from '@notrecode/docklayout'
import { type LayoutDocument, LayoutDocument as LayoutDocumentSchema } from '@notrecode/runtime-contracts/layout'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { Deferred, Effect, Option, Schema } from 'effect'

/**
 * The arrangement this device drew last, per participant and device: a server busy enough that `docklayout.get` takes
 * seconds to answer (owner 2026-12-22: "on a busy machine we get this for some very long seconds", a white page with the
 * word Layout in its status bar) paints it instead of nothing, and the stored layout replaces it.
 *
 * A copy, never a second source of truth. Only what the store answered or saved is kept, so it is never newer than the
 * server; `keep` holds a save until that answer, so a change made while the copy was on screen is written once the
 * server's own arrangement is known, not in its place — and is dropped when that answer is an arrangement another device
 * wrote since, which stands. A guest's and an owner's copy never mix — the participant is in the key, and signing out
 * deletes them (`clear`) — and nothing secret is kept: a document holds panel kinds and their params, no token, no
 * credential and no draft.
 */

/** The key prefix every copy shares: one participant and device per key, and the whole prefix goes on a sign-out. */
const prefix = 'notrecode.layout.drawn'

const Stored = Schema.NullOr(LayoutDocumentSchema)

/** How long a save waits for the store's own answer before it goes anyway: past it, the person's change outranks the wait. */
const saveWaits = '30 seconds'

/** The thread column's width a copy keeps: the skeleton stands where the arrangement will be, so it uses the same edge. */
const dockWidthVar = '--notre-drawn-dock-width'

/**
 * Whether two arrangements are the same one, compared on the decoded document by the schema that typed it: a field the
 * server normalises on the way out, or a key the encoding ordered differently, is the same arrangement, not a new one.
 */
const sameDocument = Schema.toEquivalence(LayoutDocumentSchema)

/** The copy this page may paint before its store answered: one participant's, on this device, under the key it lives at. */
interface DrawnAtBoot {
  key: string
  document: LayoutDocument | null
}

export class DrawnLayout {
  /** `''` and `null` while nothing is known: `layout-store.ts` fills both once it knows who speaks and on which device. */
  static atBoot: DrawnAtBoot = { key: '', document: null }

  /** The key of one participant's copy on one device. */
  static readonly keyOf = (options: { readonly participant: string; readonly device: string }): string => `${prefix}.${options.participant}.${options.device}`

  /** What this participant and device drew last, or `null` when nothing is kept (or the storage holds another shape). */
  static readonly read = (key: string): LayoutDocument | null => deviceStore(key, Stored, null).read()

  /** Keeps the arrangement the store just answered or saved, so the next load paints it before the server answers. */
  static readonly remember = (key: string, document: LayoutDocument): void => deviceStore(key, Stored, null).write(document)

  /** Signing out: nothing of that person's arrangement stays on this device, under any participant or device id. */
  static readonly clear = (): void => {
    try {
      for (const key of Object.keys(globalThis.localStorage)) if (key.startsWith(prefix)) globalThis.localStorage.removeItem(key)
    } catch {
      // No storage: nothing was kept.
    }
    DrawnLayout.atBoot.key = ''
    DrawnLayout.atBoot.document = null
  }

  /**
   * The sidebar width this arrangement was drawn at, for the frame `base.css` draws before it: a page whose last sidebar
   * was 480 px wide shows the skeleton at 480 px, not at a default it would then jump away from. `base.css` holds the
   * default (60 px rail, 320 px column) for a page that knows nothing yet.
   */
  static readonly paintDockWidth = (document: LayoutDocument | null): void => {
    const width = document?.layout.docks?.left?.width
    if (width === undefined) return
    try {
      globalThis.document.documentElement.style.setProperty(dockWidthVar, `${width}px`)
    } catch {
      // No document: nothing to size.
    }
  }

  /**
   * Whether a document is a different arrangement from the one this page painted: another device wrote the layout since
   * this browser kept its copy. `false` when there was nothing to paint, so a first visit keeps today's behaviour.
   */
  static readonly writtenSince = (document: LayoutDocument | null): boolean =>
    DrawnLayout.atBoot.document !== null && document !== null && !sameDocument(DrawnLayout.atBoot.document, document)

  /**
   * `store` with this device's copy kept under `key`: what it answers or saves is kept (`remember`), and a save issued
   * before the first answer (`answered`, settled by `load`, refused or not) waits for it, so a change made while the copy
   * was drawn is written after the server's own arrangement is known — never instead of it, and never lost. That one save
   * is dropped when the answer is a different arrangement, since another device wrote the layout and its own stands;
   * `answered` is the verdict on that, and every save issued once it is in goes to the store untouched (`drawn` is what
   * this frame painted, so the page itself can draw the answer's arrangement in place of the copy).
   */
  static readonly keep = (
    store: LayoutStoreShape,
    options: { readonly key: string; readonly answered: Deferred.Deferred<boolean>; readonly drawn: LayoutDocument | null },
  ): LayoutStoreShape => {
    const keep = (document: LayoutDocument) => Effect.sync(() => DrawnLayout.remember(options.key, document))
    const writtenSince = (document: LayoutDocument | null) => options.drawn !== null && document !== null && !sameDocument(options.drawn, document)
    // A store whose `load` nobody asks (a page that never boots its layout) has no answer to wait for: its saves go out.
    let asked = false

    return {
      ...store,
      load: Effect.suspend(() => {
        asked = true
        return store.load
      }).pipe(
        Effect.tap(document => (document === null ? Effect.void : keep(document))),
        // Answered, refused or dropped: the verdict is final, and it is about the one save issued before it.
        Effect.tap(document => Deferred.succeed(options.answered, writtenSince(document))),
        Effect.onError(() => Deferred.succeed(options.answered, false).pipe(Effect.ignore)),
      ),
      save: document =>
        Effect.gen(function* () {
          // A save the person makes once the answer is in is theirs: it goes to the store, whatever the answer was.
          const early = asked && !(yield* Deferred.isDone(options.answered))
          if (early) {
            const settled = yield* Deferred.await(options.answered).pipe(Effect.timeoutOption(saveWaits))
            // Another device's arrangement answered: this edit belongs to a layout that is no longer the server's.
            if (Option.getOrElse(settled, () => false)) return yield* Effect.void
          }
          yield* store.save(document).pipe(Effect.tap(() => keep(document)))
        }),
    }
  }
}
