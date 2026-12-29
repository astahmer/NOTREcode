import { writeEmbeddedFiles } from '@notrecode/host'
import { Effect, FileSystem, Path } from 'effect'
import { SandboxUnavailable } from './contracts.ts'
import type { EmbeddedRunner } from './embedded-runner.ts'

/** Where a build writes the runner beside its bundle, relative to the bundle's `dist/` directory. */
const shippedRelative = 'codemode/sandbox-runner.mjs'

/** The one file the shipped and embedded copies hold. */
const runnerFile = 'sandbox-runner.mjs'

/** Finds `codemode/sandbox-runner.mjs` beside this program: a bundled module lives in `dist/chunks/`, so the build output is one of three directories up. */
const findShipped = Effect.fn('codemode find runner')(function* (fs: FileSystem.FileSystem, path: Path.Path) {
  const start = yield* path.fromFileUrl(new URL(import.meta.url)).pipe(Effect.orElseSucceed(() => ''))
  if (start === '') return undefined
  let directory = path.dirname(start)
  for (let up = 0; up < 3; up += 1) {
    const candidate = path.join(directory, shippedRelative)
    if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate
    directory = path.dirname(directory)
  }

  return undefined
})

/**
 * The sandbox runner's path, in the order the copies can exist: the runner's own source in a checkout, the shipped
 * `codemode/sandbox-runner.mjs` beside a Node bundle (both found from this module's location), then the copy a compiled
 * binary carries, written under `directory` (the installation's data directory).
 */
export const resolveSandboxRunner = Effect.fn('codemode runner')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** Where a compiled binary writes the runner it carries; absent outside a runtime, where only a checkout or a bundle can be found. */
  readonly directory: string | undefined
  /** Tests stand in for a compiled binary, where nothing is beside the program; the defaults are the real locations. */
  readonly source?: Effect.Effect<string | undefined>
  readonly shipped?: Effect.Effect<string | undefined>
  readonly embedded?: Effect.Effect<EmbeddedRunner | null>
}): Effect.fn.Return<string, SandboxUnavailable> {
  const { fs, path } = options
  const source = yield* (
    options.source ??
    path.fromFileUrl(new URL('./sandbox-runner.ts', import.meta.url)).pipe(
      Effect.orElseSucceed(() => ''),
      Effect.flatMap(file =>
        file === ''
          ? Effect.succeed(undefined)
          : fs.exists(file).pipe(
              Effect.orElseSucceed(() => false),
              Effect.map(exists => (exists ? file : undefined)),
            ),
      ),
    )
  )
  if (source !== undefined) return source
  const shipped = yield* options.shipped ?? findShipped(fs, path)
  if (shipped !== undefined) return shipped
  const embedded = yield* options.embedded ?? Effect.promise(() => import('./embedded-runner.ts')).pipe(Effect.map(module => module.embeddedRunner))
  if (embedded === null || options.directory === undefined)
    return yield* new SandboxUnavailable({
      message:
        'the codemode sandbox runner is missing: no sandbox-runner.ts (a checkout) or codemode/sandbox-runner.mjs (a build) was found beside this program, and it carries none',
      hint: 'Rebuild the CLI (`node apps/cli/build.ts`), which writes the runner beside the bundle and into the binary; or run notrecode from a checkout.',
    })

  return yield* writeEmbeddedFiles({ fs, path, directory: options.directory, embedded }).pipe(
    Effect.map(root => path.join(root, runnerFile)),
    Effect.mapError(
      error =>
        new SandboxUnavailable({
          message: `the codemode sandbox runner this binary carries could not be written to ${options.directory}: ${error.reason}`,
          hint: `Check that ${options.directory} is writable, or reinstall notrecode.`,
        }),
    ),
  )
})
