import { Config, Effect, FileSystem, Option, Path } from 'effect'
import { ReportWriteFailed } from './contracts.ts'
import { expandHome } from './read-source.ts'

/** Writes a rendered report where it was asked for, `~` included, and says where that is. */
export const makeReportWriter = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const userHome = Option.getOrElse(yield* Config.option(Config.String('HOME')), () => '/')

  return (writeTo: string, markdown: string) => {
    const target = path.resolve(expandHome(writeTo, userHome, path))
    return fs.writeFileString(target, markdown).pipe(
      Effect.as(target),
      Effect.mapError(
        error =>
          new ReportWriteFailed({
            path: writeTo,
            message: error.message,
            hint: 'check that the folder exists and is writable, or call watchtower.report without writeTo and save the returned markdown',
          }),
      ),
    )
  }
})
