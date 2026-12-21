import { Effect, FileSystem, Path, Semaphore } from 'effect'

/**
 * Rewrites one file through a temporary file and a rename, so a reader never sees half a document. Writes take turns,
 * so an older snapshot never renames over a newer one, and each stages under its own name, so another process writing
 * the same file cannot rename this one's staging file away.
 */
export const makeStagedFile = Effect.fn('fleet staged file')(function* (options: { readonly file: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const turn = yield* Semaphore.make(1)
  let written = 0

  return (text: string) =>
    turn.withPermit(
      Effect.suspend(() => {
        written += 1
        const temporary = `${options.file}.${process.pid}.${written}.tmp`
        return fs.makeDirectory(path.dirname(options.file), { recursive: true }).pipe(
          Effect.andThen(fs.writeFileString(temporary, text, { mode: 0o600 })),
          Effect.andThen(fs.rename(temporary, options.file)),
          Effect.tapError(() => fs.remove(temporary).pipe(Effect.ignore)),
        )
      }),
    )
})
