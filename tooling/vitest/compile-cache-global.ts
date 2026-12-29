import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path } from 'effect'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  interface ProvidedContext {
    /** The V8 compile cache directory the system tests' Node children share (`tooling/vitest/compile-cache.ts`). */
    readonly compileCache: string
  }
}

/**
 * About three times what this checkout's sources and one built bundle need. Node keeps one entry per file path and never
 * deletes one, and each run builds its bundle in a new directory: without a limit one host reached 36,000 entries, 850 MB.
 */
const entryLimit = 10_000

export class CompileCache {
  /** Empties `directory` when it holds more than `limit` entries; a run reading it meanwhile only compiles again. */
  static readonly bound = Effect.fn('compile cache bound')(function* (directory: string, limit: number = entryLimit) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (!(yield* fs.exists(directory))) return false
    // One directory per Node version and architecture, the entries inside it.
    const counts = yield* Effect.forEach(yield* fs.readDirectory(directory), name =>
      Effect.map(fs.readDirectory(path.join(directory, name)), entries => entries.length),
    )
    if (counts.reduce((sum, count) => sum + count, 0) <= limit) return false
    yield* fs.remove(directory, { recursive: true, force: true })

    return true
  })
}

/** Names the run's compile cache for its workers; a caller's own `NODE_COMPILE_CACHE` is used as it is and never emptied. */
export const setup = async (project: TestProject) => {
  const own = globalThis.process.env['NODE_COMPILE_CACHE']
  const directory = own ?? `${project.config.root}/node_modules/.cache/node-compile`
  // Best effort: another run emptying the same directory costs a compile, never a red run.
  if (own === undefined) await Effect.runPromise(CompileCache.bound(directory).pipe(Effect.ignore, Effect.provide(NodeServices.layer)))
  project.provide('compileCache', directory)
}
