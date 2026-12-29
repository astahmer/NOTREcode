import { TurnMessages } from '@notrecode/agent-loop/turn-messages'
import type { ExternalTurnInput } from '@notrecode/agent-runtime-contracts/turn'
import type { Message } from '@notrecode/threads/contracts'

/**
 * Six hours: longer than a five-hour plan window, so mail that waited for one is still read after a restart, and shorter
 * than a night, so a thread finished yesterday stays finished.
 */
export const unreadMailMaxAgeDefaultMs = 6 * 60 * 60 * 1000

/** Vibe's CLI does not say whether a turn past its plan is billed, so only a start by name may spend it. */
export const unreadMailSkipsDefault: ReadonlyArray<string> = ['vibe']

/** Extension kinds that carry `wake: false` when their message belongs in the next prompt but must not start one. */
const quietKinds: ReadonlySet<string> = new Set(['agent-mail', 'thread-notify.notice'])

/**
 * Which unread mail of other agents may start a turn by itself. A person's message always may. Mail may not when it is old
 * news (2026-12-26: three threads finished five days before each started a turn on an "Ack, landed" at a server start), nor
 * on a runtime that is started by name only. Mail that starts nothing stays unread, and the thread's next turn reads it.
 */
export class UnreadMail {
  /** Mail continuing a specific turn inherits the route that call named, without changing the picker. */
  static readonly continuation = (turn: ExternalTurnInput) =>
    turn.model === undefined ? {} : { route: { model: turn.model, account: turn.account ?? null, effort: turn.reasoningEffort ?? null } }

  /** A quiet post belongs in the next prompt, but cannot request that prompt itself. */
  static readonly wakes = (message: Message, selfId: string) =>
    TurnMessages.isInput(message, selfId) &&
    !message.parts.some(
      part =>
        part._tag === 'Extension' &&
        quietKinds.has(part.kind) &&
        typeof part.data === 'object' &&
        part.data !== null &&
        'wake' in part.data &&
        part.data.wake === false,
    )

  static readonly isMail = (message: Pick<Message, 'author'>) => message.author.id.startsWith('mail:')

  /**
   * Whether a server start leaves the mail alone: the thread's last turn ended, and the newest mail came in, longer than
   * `maxAgeMs` ago. The turn's end counts too, because mail that arrived early in a long turn waits for that turn: a
   * restart that cuts it off settles it now, and its mail is still wanted.
   */
  static readonly isOld = (
    unread: ReadonlyArray<Pick<Message, 'author' | 'at'>>,
    input: { readonly turnEndedAt: number; readonly now: number; readonly maxAgeMs: number },
  ) => {
    const newest = Math.max(input.turnEndedAt, ...unread.filter(UnreadMail.isMail).map(mail => mail.at))

    return input.now - newest > input.maxAgeMs
  }

  /** Whether the runtime a model id names (`vibe/…`), or a runtime by its own id, takes no turn from unread mail alone. */
  static readonly startsByName = (modelOrRuntime: string, skips: ReadonlyArray<string>) => skips.includes(modelOrRuntime.split('/', 1)[0] ?? '')
}
