import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Stream } from 'effect'
import { presenceOverview } from '../contracts/views.ts'

/**
 * The one `presence.overview` a page follows: the thread rows' faces and the composer's "is typing" line read it. The
 * transport shares the stream and replays its last answer to a reader drawn late, so a page holds one server stream
 * however many rows and composers read it.
 */
export const overview = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(presenceOverview, {}, { replay: true }))))
