import { Effect, Ref } from 'effect'
import type { HotSources } from '@notrecode/runtime-contracts/services'

/**
 * `PluginControl.hotSources` (`HotSources`) and the side `watchHotBuiltins` reads: whether an update holds it now, and
 * the one place it leaves what to do with the held saves on release. Made at boot, before the watcher, so the plugin
 * manager can hold it from its first land.
 */
export interface HotGate extends HotSources {
  readonly held: Effect.Effect<boolean>
  readonly onRelease: (resume: (input: { readonly reload: boolean }) => Effect.Effect<void>) => Effect.Effect<void>
}

export const makeHotGate = Effect.gen(function* () {
  const held = yield* Ref.make(false)
  const resume = yield* Ref.make<(input: { readonly reload: boolean }) => Effect.Effect<void>>(() => Effect.void)
  const gate: HotGate = {
    held: Ref.get(held),
    hold: Ref.set(held, true),
    release: input =>
      Effect.gen(function* () {
        if (!(yield* Ref.getAndSet(held, false))) return
        yield* Effect.flatMap(Ref.get(resume), next => next(input))
      }),
    onRelease: next => Ref.set(resume, next),
  }

  return gate
})
