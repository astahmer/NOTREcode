import { type Duration, Effect } from 'effect'
import type { KernelHandleShape } from './kernel-service.ts'

/**
 * Repeats a setup's background work until a newer generation replaces the one that forked it, whose own loop takes over.
 * A pass that started always finishes: only the wait between two passes is cut short.
 *
 * `every` is the time between two passes, or an effect that waits for the next one (a poke, the next row due). With
 * `waitFirst` the first pass comes after a wait, so a boot does not pay for it.
 */
export const repeatWhileCurrent =
  <RW = never>(
    handle: Pick<KernelHandleShape, 'retired'>,
    every: Duration.Input | Effect.Effect<unknown, never, RW>,
    options?: { readonly waitFirst?: boolean },
  ) =>
  <A, E, R>(pass: Effect.Effect<A, E, R>): Effect.Effect<void, E, R | RW> => {
    const wait = Effect.isEffect(every) ? every : Effect.sleep(every)
    const replaced = Effect.raceFirst(Effect.as(handle.retired, true), Effect.as(wait, false))
    const rounds = pass.pipe(Effect.andThen(replaced), Effect.repeat({ until: ended => ended }), Effect.asVoid)
    return options?.waitFirst === true ? Effect.flatMap(replaced, ended => (ended ? Effect.void : rounds)) : rounds
  }
