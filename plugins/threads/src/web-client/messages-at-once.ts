import type { WebClientModule } from '@notrecode/web-plugin/web-client'
import { Effect, Option } from 'effect'

/**
 * What a person looks at while it is read leaves at once, never behind the page's side reads: a page of messages (grey
 * rows until then) and a picture they opened or point at.
 */
const messagesAtOnce: WebClientModule = Effect.succeed(
  Option.some({
    wrap: client => Effect.succeed(client),
    forget: Effect.void,
    // `messagesList.id` and `fsReadImage.id`, written out: the contracts would come along in the page's first load.
    readsAtOnce: ['messages.list', 'fs.readImage'],
  }),
)

export default messagesAtOnce
