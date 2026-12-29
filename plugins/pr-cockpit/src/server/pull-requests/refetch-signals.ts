import { Context, Effect, Layer, PubSub, Stream } from 'effect'
import type { RefetchSignal } from '../../contracts/pull-request-refresh-contracts.ts'

export interface RefetchSignalsShape {
  readonly publish: (signal: RefetchSignal) => Effect.Effect<void>
  readonly signals: Stream.Stream<RefetchSignal>
}

export class RefetchSignals extends Context.Service<RefetchSignals, RefetchSignalsShape>()('pr-cockpit/server/pull-requests/RefetchSignals') {}

export const makeRefetchSignals: Effect.Effect<RefetchSignalsShape> = Effect.gen(function* () {
  const pubsub = yield* PubSub.unbounded<RefetchSignal>()

  return RefetchSignals.of({
    publish: signal => Effect.asVoid(PubSub.publish(pubsub, signal)),
    signals: Stream.fromPubSub(pubsub),
  })
})

export const layerRefetchSignals = Layer.effect(RefetchSignals, makeRefetchSignals)
