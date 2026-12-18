import { Host } from '@notrecode/host'
import { Duration, Effect, FileSystem, Path } from 'effect'

/**
 * The `dist` a bundled module was loaded from: lazy modules sit in `dist/chunks/`. `undefined` for a source run and for a
 * compiled binary, whose modules live in its own file system and cannot go missing.
 */
const distOf = (options: { readonly moduleUrl: string; readonly path: Path.Path }): string | undefined => {
  if (!options.moduleUrl.startsWith('file:')) return undefined
  const chunks = options.path.dirname(decodeURIComponent(new URL(options.moduleUrl).pathname))
  return options.path.basename(chunks) === 'chunks' ? options.path.dirname(chunks) : undefined
}

/** Where running bundles lease the builds they started on, one `<pid>` file each holding a build id. */
const leasesOf = (dist: string) => `${dist}.live`

/** Writes `<dist>.live/<pid>` = `build` and answers its path (`apps/cli/dist-swap.ts` reads it). */
const writeLease = Effect.fn('cli build lease write')(function* (options: { readonly build: string; readonly dist: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const dir = leasesOf(options.dist)
  const file = path.join(dir, String(host.pid))
  yield* fs.makeDirectory(dir, { recursive: true })
  yield* fs.writeFileString(file, `${options.build}\n`)

  return file
})

/** `<dist>.live/<pid>` holds `build` for as long as the scope lives. */
const leaseBuild = Effect.fn('cli build lease')(function* (options: { readonly build: string; readonly dist: string }) {
  const fs = yield* FileSystem.FileSystem
  yield* Effect.acquireRelease(writeLease(options), file => Effect.ignore(fs.remove(file, { force: true })))
})

/**
 * Leases the build a process started on until the process ends, for an entry with no scope that ends with it
 * (`notre __keeper`, `notre __supervisor`): the file stays behind, and the next rebuild removes it once its pid is dead.
 */
const markBuild = (options: { readonly build: string | undefined; readonly moduleUrl: string }) =>
  Effect.gen(function* () {
    if (options.build === undefined) return
    const dist = distOf({ moduleUrl: options.moduleUrl, path: yield* Path.Path })
    if (dist === undefined) return
    yield* writeLease({ build: options.build, dist })
  }).pipe(Effect.ignore, Effect.withSpan('cli build lease mark'))

/**
 * Leases the build this process started on, so a rebuild keeps that build's chunks while the process may still import
 * them: written only once the process has lived `after`, so a one-shot command never touches the disk (the build a
 * rebuild replaces is always carried). A source run and a compiled binary hold none.
 */
const holdBuildLease = (options: { readonly build: string | undefined; readonly moduleUrl: string; readonly after: Duration.Input }) =>
  Effect.gen(function* () {
    if (options.build === undefined) return
    const dist = distOf({ moduleUrl: options.moduleUrl, path: yield* Path.Path })
    if (dist === undefined) return
    yield* Effect.sleep(options.after)
    yield* leaseBuild({ build: options.build, dist })
    return yield* Effect.never
  }).pipe(Effect.scoped, Effect.ignore, Effect.withSpan('cli build lease'))

/** The lease a running bundle holds on the build it started on, and where a rebuild reads them. */
export class BuildLease {
  static readonly distOf = distOf
  static readonly leasesOf = leasesOf
  static readonly lease = leaseBuild
  static readonly hold = holdBuildLease
  static readonly mark = markBuild
}
