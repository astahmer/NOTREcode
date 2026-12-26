import { Command } from '@effect/ui'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { Effect, Layer, Schema } from 'effect'
import { KernelClient } from '../kernel-client.ts'
import { ShellMessage } from './shell-model.ts'
import { loadSideThreads } from './side-threads.ts'

/**
 * The shell's two calls about side chats: which one to show beside a thread, and discarding one. The kernel calls load
 * with the first use (`side-threads.ts`); a failure is a toast that names the way to try again.
 */

class OpenSide extends Command.Service<OpenSide>()('shell/OpenSide', {
  args: {
    main: Schema.String,
    /** The side chat asked for; `''` for the latest one. */
    side: Schema.String,
    /** Make a new one, also when the thread has one. */
    fresh: Schema.Boolean,
    /** What its message box starts with; `''` leaves it as the person left it. */
    draft: Schema.String,
    /** Send that text at once (`/btw <question>`). */
    send: Schema.Boolean,
  },
  success: ShellMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ main, side, fresh, draft, send }) =>
        pageCode(loadSideThreads).pipe(
          Effect.flatMap(threads => threads.open({ client, main, side, fresh })),
          Effect.map(chat => (chat === null ? ShellMessage.MovedFocus() : ShellMessage.OpenedSideChat({ chat, draft, send }))),
        )
    }),
  )
}

class DiscardSide extends Command.Service<DiscardSide>()('shell/DiscardSide', {
  args: { main: Schema.String, side: Schema.String },
  success: ShellMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ main, side }) =>
        pageCode(loadSideThreads).pipe(
          Effect.flatMap(threads => threads.discard({ client, main, side })),
          Effect.map(gone => (gone ? ShellMessage.ClosedSideChat({ main, side }) : ShellMessage.MovedFocus())),
        )
    }),
  )
}

export class SideChatPart {
  static readonly open = OpenSide
  static readonly discard = DiscardSide
  static readonly layer = Layer.mergeAll(OpenSide.layer, DiscardSide.layer)
}
