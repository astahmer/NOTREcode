import { KernelClient } from '@notrecode/web-plugin/client'
import { Duration, Effect, Stream } from 'effect'
import { inboxChanges } from '../contracts.ts'

/**
 * Any burst of changes to the reader's inbox, settled to one signal per burst, for the views that read again on it: the
 * bell and the open Notifications panel. The slim `inbox.changes` carries no rows, so no view pays for the `inbox.watch`
 * snapshot (176 kB), and an opening panel reads its list once instead of again on the snapshot.
 */
export const inboxSettled = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(inboxChanges, {})))).pipe(
  Stream.debounce(Duration.millis(150)),
)
