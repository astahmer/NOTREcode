import { Subscription } from '@effect/ui'
import { Effect, Queue, Stream } from 'effect'

const pageVisible = (): boolean => globalThis.document?.visibilityState !== 'hidden'

export const readAgainEvery = <Msg>(name: string, deps: Subscription.Deps, everyMillis: number, message: () => Msg) =>
  Subscription.make(name, deps, () =>
    Stream.callback<Msg>(queue =>
      Effect.acquireRelease(
        Effect.sync(() =>
          setInterval(() => {
            if (pageVisible()) {
              Queue.offerUnsafe(queue, message())
            }
          }, everyMillis),
        ),
        timer => Effect.sync(() => clearInterval(timer)),
      ),
    ),
  )
