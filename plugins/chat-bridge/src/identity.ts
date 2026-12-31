import { Schema } from 'effect'
import { ChatGuests } from './guests.ts'

/**
 * Who a chat message is from, and the one link that turns a chat account into a notrecode participant. A verified platform
 * event proves a platform actor — bot installation, tenant, immutable user id — and nothing else: a nickname, an email,
 * a role or a look-alike id is not identity. An actor is a participant-shaped ref (`chat:<platform>:<user>`) only as the
 * author recorded on a message; it becomes a notrecode identity exactly when its own link was proved by a DM, and stays a
 * pseudonymous `bridge:` subject otherwise.
 */

const BoundedId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** `discord`, `slack`, `telegram`: the adapter that verified the event, never a chat room or a bot's name. */
const ChatPlatform = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{1,31}$/))
type ChatPlatform = typeof ChatPlatform.Type

/**
 * What one adapter proves about the sender of one event. `installation` is the bot installation that received it and
 * `tenant` its guild or workspace, so the same user id in two of them is two different people.
 */
export const ChatActor = Schema.Struct({
  platform: ChatPlatform,
  installation: BoundedId,
  tenant: BoundedId,
  /** The provider's immutable user id. A bot, a system event or an anonymous channel author is no actor. */
  user: BoundedId,
})
export type ChatActor = typeof ChatActor.Type

/** The three names one verified actor carries, and the guest one it does not: none of them is a principal on its own. */
export class ChatIdentity {
  /** The participant-shaped ref recorded as a message's author: `chat:<platform>:<user>`. Never a principal by itself. */
  static readonly ref = (actor: ChatActor): string => `chat:${actor.platform}:${actor.user}`

  /**
   * The exact actor one link belongs to. Two installations, guilds, workspaces or platforms never share a key, which is
   * what refuses a click or a code replayed from somewhere else.
   */
  static readonly key = (actor: ChatActor): string => [actor.platform, actor.installation, actor.tenant, actor.user].join('\u0000')

  /**
   * The pseudonymous subject one unlinked actor speaks as: `bridge:<platform>:<user>`, the same one the bridge admits a
   * Discord guest under (`ChatGuests.subject`, D116). One scheme (M50): an earlier design keyed it per binding as
   * `guest:chat:<binding>:<user>`, which nothing minted. Exact, never a wildcard, and a share names one thread, so
   * revoking it is a single revoke. `undefined` when the id is not a name a share can carry — the caller refuses instead
   * of inventing a subject.
   */
  static readonly guestSubject = (actor: ChatActor): string | undefined => ChatGuests.subject(actor.platform, actor.user)
}

/** Eight characters in two groups, from the alphabet that has no look-alike pair to mistype. */
const LinkCode = Schema.String.check(Schema.isPattern(/^[0-9a-hjkmnp-tv-z]{4}-[0-9a-hjkmnp-tv-z]{4}$/))
type LinkCode = typeof LinkCode.Type

/**
 * One link: a signed participant offers a code in NOTREcode, then sends it to the bot in a DM. The row keeps the actor it
 * was proved by, and stays the association afterwards — a used code links, it is not spent twice.
 */
export const ChatLink = Schema.Struct({
  participant: BoundedId,
  actor: ChatActor,
  code: LinkCode,
  createdAt: Millis,
  expiresAt: Millis,
  usedAt: Schema.NullOr(Millis),
  revokedAt: Schema.NullOr(Millis),
})
export type ChatLink = typeof ChatLink.Type

/** `live`: the code can still be claimed. `used`, `revoked` and `expired` refuse it; only the association survives. */
export type LinkState = 'live' | 'used' | 'expired' | 'revoked'

/** Why a code was refused, in the order the checks run: a stranger's replay never learns a code was expired. */
type LinkRefusalReason = 'unknown-code' | 'other-actor' | 'revoked' | 'used' | 'expired'

export interface LinkRefused {
  readonly _tag: 'LinkRefused'
  readonly reason: LinkRefusalReason
  /** What the chat tells the sender. */
  readonly reply: string
  /** What the person can do next. */
  readonly hint: string
}

export interface LinkRedeemed {
  readonly _tag: 'LinkRedeemed'
  readonly participant: string
  /** The same row, with `usedAt` set: the caller persists it. */
  readonly link: ChatLink
}

const linkRefused = (reason: LinkRefusalReason): LinkRefused => {
  switch (reason) {
    case 'unknown-code':
      return {
        _tag: 'LinkRefused',
        reason,
        reply: 'I do not know that link code.',
        hint: 'Ask for a chat link in NOTREcode, then send the code here in a direct message.',
      }
    case 'other-actor':
      return {
        _tag: 'LinkRefused',
        reason,
        reply: 'That code belongs to another account, so I did not use it.',
        hint: 'Send your own link code from the same account: a code is tied to one installation, one workspace and one person.',
      }
    case 'revoked':
      return { _tag: 'LinkRefused', reason, reply: 'That link was revoked.', hint: 'Ask for a new chat link in notrecode.' }
    case 'used':
      return {
        _tag: 'LinkRefused',
        reason,
        reply: 'That code was already used.',
        hint: 'Ask for a new chat link in NOTREcode if you need to connect another account.',
      }
    case 'expired':
      return { _tag: 'LinkRefused', reason, reply: 'That code has expired.', hint: 'Ask for a new chat link in notrecode: a code lasts ten minutes.' }
  }
}

/** The link rows, as pure decisions: what a code still does, who an actor is, and who a code would link. */
export class ChatLinks {
  /** `live` can still be claimed; only a used, unrevoked row links afterwards. */
  static readonly state = (link: ChatLink, now: number): LinkState => {
    if (link.revokedAt !== null) return 'revoked'
    if (link.usedAt !== null) return 'used'
    return now >= link.expiresAt ? 'expired' : 'live'
  }

  /**
   * Claim a code from the DM it arrived in. The actor must match the link's own actor exactly, so a code pasted into
   * another guild, workspace or installation is refused even when the user id looks the same.
   */
  static readonly redeem = (options: {
    readonly links: ReadonlyArray<ChatLink>
    readonly actor: ChatActor
    readonly code: string
    readonly now: number
  }): LinkRedeemed | LinkRefused => {
    const link = options.links.find(candidate => candidate.code === options.code)
    if (link === undefined) return linkRefused('unknown-code')
    if (ChatIdentity.key(link.actor) !== ChatIdentity.key(options.actor)) return linkRefused('other-actor')
    const state = ChatLinks.state(link, options.now)
    if (state !== 'live') return linkRefused(state)
    return { _tag: 'LinkRedeemed', participant: link.participant, link: { ...link, usedAt: options.now } }
  }

  /** The participant this exact actor already proved, if its link is still unrevoked. An unused code links nobody. */
  static readonly participant = (links: ReadonlyArray<ChatLink>, actor: ChatActor): string | undefined =>
    links.find(link => link.revokedAt === null && link.usedAt !== null && ChatIdentity.key(link.actor) === ChatIdentity.key(actor))?.participant
}
