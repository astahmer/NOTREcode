import { Effect, Path, Ref } from 'effect'
import type { HotSources } from '@notrecode/runtime-contracts/services'

/**
 * `PluginControl.hotSources` (`HotSources`) and the side `watchHotBuiltins` reads: whether an update holds it now, and
 * the one place it leaves what to do with the held saves on release. Made at boot, before the watcher, so the plugin
 * manager can hold it from its first land.
 */
export interface HotGate extends HotSources {
  readonly held: Effect.Effect<boolean>
  readonly onRelease: (resume: (input: { readonly reload: boolean }) => Effect.Effect<void>) => Effect.Effect<void>
  /** Records directories a hot watcher will serve in place; plugin package sources serve TS sources only. */
  readonly watch: (input: { readonly directories: ReadonlyArray<string>; readonly sourceFiles: boolean }) => Effect.Effect<void>
}

export const makeHotGate = Effect.gen(function* () {
  const path = yield* Path.Path
  const held = yield* Ref.make(false)
  const resume = yield* Ref.make<(input: { readonly reload: boolean }) => Effect.Effect<void>>(() => Effect.void)
  const watched = yield* Ref.make<ReadonlyArray<{ readonly directory: string; readonly sourceFiles: boolean }>>([])
  const sourceFile = (file: string) =>
    /\.(?:ts|tsx|mts)$/u.test(file) && !/\.test\.tsx?$/u.test(file) && !file.split(/[\\/]/u).some(part => part.startsWith('.'))
  const gate: HotGate = {
    held: Ref.get(held),
    hold: Ref.set(held, true),
    release: input =>
      Effect.gen(function* () {
        if (!(yield* Ref.getAndSet(held, false))) return
        yield* Effect.flatMap(Ref.get(resume), next => next(input))
      }),
    onRelease: next => Ref.set(resume, next),
    watch: input =>
      Ref.update(watched, current => [
        ...current,
        ...input.directories.map(directory => ({ directory: path.resolve(directory), sourceFiles: input.sourceFiles })),
      ]),
    covers: input =>
      Effect.map(
        Ref.get(watched),
        watches =>
          input.files.length > 0 &&
          input.files.every(file => {
            const absolute = path.resolve(input.root, file)
            return watches.some(entry => {
              if (!absolute.startsWith(`${entry.directory}${path.sep}`)) return false
              return !entry.sourceFiles || sourceFile(absolute.slice(entry.directory.length + path.sep.length))
            })
          }),
      ),
  }

  return gate
})
