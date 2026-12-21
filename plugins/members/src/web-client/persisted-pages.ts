import type { TransportClient } from '@notrecode/transport/client'
import type { WebClientModule } from '@notrecode/web-plugin/web-client'
import { Deferred, Effect, Option, Stream } from 'effect'
import { threadsAccess } from '../contracts.ts'
import { indexedDbRows } from '../indexed-db-rows.ts'
import { pageStore, persistingPages } from '../persisted-pages.ts'

/** A reloaded tab draws a thread's older pages from the device instead of asking a busy server for them again. */
const persistedPages: WebClientModule = Effect.gen(function* () {
  const rows = yield* indexedDbRows
  if (Option.isNone(rows)) return Option.none()
  const connected = yield* Deferred.make<TransportClient>()
  const store = yield* pageStore({
    rows: rows.value,
    access: thread =>
      Deferred.await(connected).pipe(
        Effect.flatMap(client => client.invoke(threadsAccess, { thread })),
        Effect.map(access => ({ visibility: access.visibility, createdBy: access.createdBy, enforced: access.enforced })),
        Effect.orElseSucceed(() => undefined),
      ),
  })
  const hidden = Stream.merge(
    Stream.fromEventListener(window, 'pagehide'),
    Stream.fromEventListener(document, 'visibilitychange').pipe(Stream.filter(() => document.visibilityState === 'hidden')),
  )
  yield* Effect.forkScoped(Stream.runForEach(hidden, () => store.writeNow))

  return Option.some({
    wrap: client => Effect.andThen(Deferred.succeed(connected, client), persistingPages({ client, store })),
    forget: store.clear,
  })
})

export default persistedPages
