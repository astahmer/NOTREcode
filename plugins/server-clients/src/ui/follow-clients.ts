import { KernelClient } from '@notrecode/web-plugin/client'
import { Clock, Effect, Stream } from 'effect'
import { serverActivity, type ClientsView } from '../contracts.ts'

/**
 * `server.activity` as a view's messages: the current answer, then one per session or call that opens or closes, and
 * nothing while nothing changes, so an idle page sends no request. A failure ends the stream with one message.
 */
export const followClients = <M>(options: {
  readonly seen: (input: { readonly view: ClientsView; readonly now: number }) => M
  readonly failed: (error: unknown) => M
  /** false: only the sessions, their names and the running turns, not every call (what a closed chip draws). */
  readonly calls?: boolean
}): Stream.Stream<M, never, KernelClient> =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(serverActivity, options.calls === false ? { calls: false } : {})))).pipe(
    Stream.mapEffect(view => Effect.map(Clock.currentTimeMillis, now => options.seen({ view, now }))),
    Stream.catch(error => Stream.make(options.failed(error))),
  )
