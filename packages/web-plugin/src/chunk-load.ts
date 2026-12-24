import { chunkTries } from '@notrecode/transport/chunk-tries'
import { Effect, Schema } from 'effect'

/**
 * The page's own chunks, loaded on first use (`Component.lazy`, a view that draws a diagram or an attachment). A build
 * replaced under a page that is already open makes a chunk's URL answer with the new build's index instead of the module,
 * which is a recoverable failure — the reload repairs it — never a defect that kills the fiber reading it.
 */
export class ChunkLoadFailed extends Schema.TaggedError<ChunkLoadFailed>()('ChunkLoadFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What a rejected import carried, in one line: a chunk that answers 404 rejects with the browser's own words. */
const said = (cause: unknown): string =>
  typeof cause === 'object' && cause !== null && 'message' in cause && typeof cause.message === 'string' ? cause.message : String(cause)

/**
 * A dynamic `import()` as an Effect: `Fail(ChunkLoadFailed)` once its tries are spent (`chunkTries`), so the caller decides — a reload
 * hint beside the control that needed the chunk (`describeError`), or the empty answer a best-effort read deserves.
 */
export const loadChunk = <A>(load: () => Promise<A>): Effect.Effect<A, ChunkLoadFailed> =>
  Effect.mapError(chunkTries(load), cause => new ChunkLoadFailed({ message: `this part of the page did not load (${said(cause)})`, hint: 'reload the page' }))

/**
 * A chunk kept once it loads, for the page's life: two reads that arrive before the first load finishes wait on that one,
 * and a load that failed is dropped, so the read after it asks for the chunk again. `Effect.cached` alone keeps the
 * failure with the answer, which would fail every read of the chunk for the rest of the page's life.
 */
export const loadChunkOnce = <A, E>(load: Effect.Effect<A, E>): Effect.Effect<A, E> => {
  let kept: Effect.Effect<A, E> | undefined = undefined
  return Effect.suspend(() => {
    if (kept !== undefined) return kept
    // The cell fills as the load starts, not when it ends, so a second read still waits on the first load.
    return Effect.flatMap(
      Effect.cached(
        load.pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              kept = undefined
            }),
          ),
        ),
      ),
      cached => {
        kept = cached
        return cached
      },
    )
  })
}
