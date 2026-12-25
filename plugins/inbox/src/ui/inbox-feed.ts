import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Stream } from 'effect'
import { inboxChanges } from '../contracts.ts'

/**
 * Every change to the reader's inbox, unsettled, for the live reads of the bell and the open Notifications panel
 * (`LiveRead` paces them). The slim `inbox.changes` carries no rows, so no view pays for the `inbox.watch` snapshot
 * (176 kB). A connection that is back after a drop is a change too: `inbox.changes` replays nothing, so what changed
 * meanwhile would stay unseen.
 */
export const inboxChanged = Stream.unwrap(
  KernelClient.use(client => Effect.succeed(Stream.merge(client.stream(inboxChanges, {}, { follow: { late: true } }), Connection.returns(client)))),
)
