import { Effect, FileSystem, Path } from 'effect'

declare global {
  /** Injected into the Node bundle by `apps/cli/build.ts` (see `apps/cli/src/shared-server/build-id.ts`). */
  var NOTRE_BUILD_ID: string | undefined
}

/** One build's own entry, which `notre.mjs` only imports: `apps/cli/build.ts` emits it, `apps/cli/dist-swap.ts` carries it on. */
const fileName = (build: string) => `notre-${build}.mjs`

/**
 * The script a running bundle re-enters to start a child of its own build. An update replaces `notre.mjs` under a running
 * server, and the next keeper then ran a build that could not read this server's spec (2026-12-23), so every build's
 * entry is named by its build id and kept as long as its chunks are. A source run, a compiled binary and a bundle
 * published without that file answer `script` unchanged.
 */
const of = Effect.fn('host own entry')(function* (script: string | undefined) {
  const build = globalThis.NOTRE_BUILD_ID
  if (build === undefined || script === undefined || !script.endsWith('.mjs')) return script
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const own = path.join(path.dirname(script), fileName(build))

  return (yield* fs.exists(own).pipe(Effect.orElseSucceed(() => false))) ? own : script
})

/**
 * The command line that re-enters this build with `args`, for a child whose source file only a checkout has: a bundle runs
 * its own script again (`script`, as `of` answers it), a compiled binary runs itself. `undefined` in a checkout, which has
 * the source file to spawn instead.
 */
const reenter = (input: {
  readonly execPath: string
  readonly script: string | undefined
  readonly args: ReadonlyArray<string>
}): readonly [string, ...ReadonlyArray<string>] | undefined => {
  // A compiled binary embeds its modules: its argv[1] is a `$bunfs` path, so it is re-entered with the arguments alone.
  if (input.script?.includes('/$bunfs/') === true) return [input.execPath, ...input.args]
  if (input.script?.endsWith('.mjs') === true) return [input.execPath, input.script, ...input.args]

  return undefined
}

/** A bundle's entry under its own build's name: where it is, and how a child of the same build is started from it. */
export class OwnEntry {
  static readonly fileName = fileName
  static readonly of = of
  static readonly reenter = reenter
}
