import type { ChatGuestRights } from './contracts.ts'

/** A chat user id a share can name exactly: no separator, no wildcard, no space. */
const userSegment = /^[A-Za-z0-9._-]{1,64}$/
const platformSegment = /^[a-z][a-z0-9-]{1,31}$/

/**
 * Who a Discord guest is and what they are granted (multiplayer M45, D116). The bridge reaches the members and comments
 * plugins by operation id only: either may be off, and a guest is admitted only where members decides rights.
 */
export class ChatGuests {
  /** The members operation that shares a thread; its absence means nothing would confine a guest, so none is admitted. */
  static readonly shareOperation = 'threads.share'
  static readonly commentOperation = 'comments.add'

  /**
   * The subject one chat person speaks as: `bridge:<platform>:<user>`. Exact, never a pattern, so one revoke removes one
   * person; the members policy confines every `bridge:` subject like an invitation's guest. `undefined` when the id
   * cannot be named exactly, and the caller refuses instead of inventing a subject.
   */
  static readonly subject = (platform: string, user: string): string | undefined =>
    platformSegment.test(platform) && userSegment.test(user) ? `bridge:${platform}:${user}` : undefined

  /** The rights one admission grants: reading the thread, and the one right the owner picked. */
  static readonly grantOf = (rights: Exclude<ChatGuestRights, 'off'>): ReadonlyArray<string> => ['read', rights]

  /** Why an admitted guest's post went nowhere: the owner took the share back (or narrowed it). */
  static readonly revoked = 'the owner took this thread’s share back; ask them to share it again'

  /** The one line a refused guest reads in chat. */
  static readonly refusal = (name: string, why: string) => `${name} is not admitted to this thread: ${why}.`
}
