import { Context, DateTime, Effect, Layer, Option, Ref } from 'effect'
import { allowsBackgroundRead } from '../../domain/forge-rate-limit.ts'
import type { ForgeRateLimit } from '../../domain/forge-rate-limit.ts'
import type { ForgeHost } from '../../domain/forge-repository.ts'

export interface ForgeRateLimitsShape {
  readonly record: (rateLimit: Option.Option<ForgeRateLimit>) => Effect.Effect<void>
  readonly latest: (host: ForgeHost) => Effect.Effect<Option.Option<ForgeRateLimit>>
  readonly allowsBackgroundRead: (host: ForgeHost) => Effect.Effect<boolean>
  readonly known: Effect.Effect<ReadonlyArray<ForgeRateLimit>>
}

export class ForgeRateLimits extends Context.Service<ForgeRateLimits, ForgeRateLimitsShape>()('pr-cockpit/server/forge/ForgeRateLimits') {}

export const makeForgeRateLimits: Effect.Effect<ForgeRateLimitsShape> = Effect.gen(function* () {
  const byHost = yield* Ref.make<ReadonlyMap<ForgeHost, ForgeRateLimit>>(new Map())

  const latest = (host: ForgeHost) => Effect.map(Ref.get(byHost), known => Option.fromUndefinedOr(known.get(host)))

  return ForgeRateLimits.of({
    record: rateLimit =>
      Option.match(rateLimit, {
        onNone: () => Effect.void,
        onSome: reported => Ref.update(byHost, known => new Map([...known, [reported.host, reported]])),
      }),
    latest,
    allowsBackgroundRead: host =>
      Effect.gen(function* () {
        const known = yield* latest(host)

        return Option.isNone(known) || allowsBackgroundRead(known.value, yield* DateTime.now)
      }),
    known: Effect.map(Ref.get(byHost), known => [...known.values()]),
  })
})

export const layerForgeRateLimits = Layer.effect(ForgeRateLimits, makeForgeRateLimits)
