import { Option, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import type { ChatGuestRights } from './contracts.ts'

/**
 * The part of `threads.access` the bridge reads: the caller's own rights, whether they may share it (`mayShare`, absent
 * from an older members plugin, read as no), whether an organization is enforced, and who holds a grant (members
 * contract).
 */
const ThreadAccess = Schema.Struct({
  rights: Schema.Array(Schema.String),
  mayShare: Schema.optionalKey(Schema.Boolean),
  enforced: Schema.optionalKey(Schema.Boolean),
  grants: Schema.Array(Schema.Struct({ participant: Schema.String, rights: Schema.Array(Schema.String) })),
})
const decodeAccess = Schema.decodeUnknownOption(ThreadAccess)

/** The part of `members.me` the bridge reads: whether the caller owns this installation. */
const decodeMe = Schema.decodeUnknownOption(Schema.Struct({ installationOwner: Schema.Boolean }))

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
  /** The members operation that answers the caller's rights and the thread's grants. */
  static readonly accessOperation = 'threads.access'

  /** A `threads.access` answer, or undefined when it is not one (another members version): the bridge then fails closed. */
  static readonly accessOf = (encoded: unknown) => Option.getOrUndefined(decodeAccess(encoded))

  /** The members operation that answers who the caller is, and whether they own this installation. */
  static readonly meOperation = 'members.me'

  /** Whether a `members.me` answer says the caller owns this installation; anything unreadable is no. */
  static readonly ownsInstallation = (encoded: unknown) => Option.getOrUndefined(decodeMe(encoded))?.installationOwner === true
  static readonly commentOperation = 'comments.add'

  /**
   * The subject one chat person speaks as: `bridge:<platform>:<user>`. Exact, never a pattern, so one revoke removes one
   * person; the members policy confines every `bridge:` subject like an invitation's guest. `undefined` when the id
   * cannot be named exactly, and the caller refuses instead of inventing a subject.
   */
  static readonly subject = (platform: string, user: string): string | undefined =>
    platformSegment.test(platform) && userSegment.test(user) ? `bridge:${platform}:${user}` : undefined

  /** The participants operation that stores a guest's display name, so no screen shows the raw platform id (M50). */
  static readonly nameOperation = 'participants.setFor'

  /** A stored right read back from SQLite: anything but `queue` is the narrower `comment`. */
  static readonly rightsOf = (stored: string): Exclude<ChatGuestRights, 'off'> => (stored === 'queue' ? 'queue' : 'comment')

  /** The narrower of two rights: `comment` wins, so moving a thread's setting down never leaves a guest above it. */
  static readonly narrower = (a: Exclude<ChatGuestRights, 'off'>, b: Exclude<ChatGuestRights, 'off'>): Exclude<ChatGuestRights, 'off'> =>
    a === 'comment' || b === 'comment' ? 'comment' : 'queue'

  /** A chat display name a profile can hold (trimmed, at most 60 characters), or undefined when nothing is left. */
  static readonly nameOf = (name: string): string | undefined => {
    const trimmed = name.trim().slice(0, 60).trim()
    return trimmed === '' ? undefined : trimmed
  }

  /**
   * A platform picture as `participants.setFor` takes it (M57): PNG, JPEG or WebP sniffed from the bytes, the declared
   * type of which participants checks against the same sniff, and at most 64 KiB, the participants default. Anything
   * else is undefined and the guest keeps their initials.
   */
  static readonly avatarOf = (bytes: Uint8Array): { readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp'; readonly base64: string } | undefined => {
    if (bytes.length === 0 || bytes.length > ChatGuests.maxAvatarBytes) return undefined
    const starts = (prefix: ReadonlyArray<number>, at = 0) => prefix.every((byte, index) => bytes[at + index] === byte)
    if (starts([0x89, 0x50, 0x4e, 0x47])) return { mediaType: 'image/png', base64: Base64.encode(bytes) }
    if (starts([0xff, 0xd8, 0xff])) return { mediaType: 'image/jpeg', base64: Base64.encode(bytes) }
    if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return { mediaType: 'image/webp', base64: Base64.encode(bytes) }
    return undefined
  }

  /** The largest picture the bridge hands participants: its own default limit, so a stock install takes every one. */
  static readonly maxAvatarBytes = 65_536

  /** The rights one admission grants: reading the thread, and the one right the owner picked. */
  static readonly grantOf = (rights: Exclude<ChatGuestRights, 'off'>): ReadonlyArray<string> => ['read', rights]

  /** Why an admitted guest's post went nowhere: the owner took the share back (or narrowed it). */
  static readonly revoked = 'the owner took this thread’s share back; ask them to share it again'

  /** The one line a refused guest reads in chat. */
  static readonly refusal = (name: string, why: string) => `${name} is not admitted to this thread: ${why}.`
}
