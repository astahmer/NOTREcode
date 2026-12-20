import { IslandEvents } from '@notrecode/web-plugin'
import type { InboxAnchor } from '../contracts.ts'

/**
 * What a row with an anchor (a comment's, multiplayer M27) emits once its thread opens: the reveal that brings the
 * message or tool call its discussion hangs on into view and washes it, as the Media viewer's Jump to message does.
 * None for a row without one. The reveal names a row of the focused thread, so only a same-tab open follows it.
 */
export const revealOf = (anchor: InboxAnchor | undefined) =>
  anchor === undefined
    ? []
    : [
        anchor.kind === 'message'
          ? IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { messageId: anchor.id } })
          : IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: anchor.id } }),
      ]
