import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Stream } from 'effect'
import { inboxWatch } from '../contracts.ts'

/**
 * The reader's unread inbox, live: the `inbox.watch` the open Notifications panel follows. The feed is a snapshot then
 * its changes, each folded in order, so it asks the transport client to replay what a late view missed. The bell and the
 * thread rows follow `inbox.changes` and read counts instead, so a closed panel costs no snapshot.
 */
export const unreadInbox = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(inboxWatch, {}, { replay: true }))))
