import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Invitations into one thread: the owner (or a holder of `manage`) picks a person or a link for anyone, gets a browser
 * link a guest opens without an account, and sees who joined. The plugin owns no policy: the grant is `threads.share` of
 * the invitation's guest pattern, the credential is `web.guestLogin` (each use becomes `guest:<inviteId>:<n>` with the
 * `@guest` ceiling), and the members rule refuses a guest every call outside the threads its pattern was granted.
 *
 * Roles are `viewer` (read), `commenter` (read, comment) and `member` (read, queue, steer; `approve` only when the
 * invitation says so): a link never grants owner or admin. Without a role, a named person is a commenter and a link for
 * anyone a viewer (D17, least privilege for links). An invitation is bounded: 24 hours by default and 7 days at most, one use for one person, at
 * most 10 live sign-ins for anyone with the link.
 */

/** What an invitation lets its guest do: read the thread, comment on it, or take part in it too. */
export const InviteRole = Schema.Literals(['viewer', 'commenter', 'member'])
export type InviteRole = typeof InviteRole.Type

/** One person (single use) or anyone holding the link (capped sign-ins). */
export const InviteTarget = Schema.Literals(['person', 'anyone'])
export type InviteTarget = typeof InviteTarget.Type

/** The role an invitation gets when none was picked (D17): a named person may comment, a link only reads. */
export const defaultInviteRole = (target: InviteTarget): InviteRole => (target === 'person' ? 'commenter' : 'viewer')

/**
 * The rights an invitation's grant carries, a subset of the members `Right`: a link never grants `manage`.
 */
export const InviteRight = Schema.Literals(['read', 'comment', 'queue', 'steer', 'approve'])
export type InviteRight = typeof InviteRight.Type

/** Where an invitation stands now, computed at read time: nobody joined, someone joined, revoked, or past its expiry. */
export const InviteStatus = Schema.Literals(['pending', 'joined', 'revoked', 'expired'])
export type InviteStatus = typeof InviteStatus.Type

/** One browser that signed in through an invitation: its numbered guest participant, the name it shows, when it joined. */
const JoinedGuest = Schema.Struct({
  participant: Schema.String,
  name: Schema.NullOr(Schema.String),
  at: Schema.Int,
})
type JoinedGuest = typeof JoinedGuest.Type

export const Invite = Schema.Struct({
  /** `inv_` and 16 base32 characters; the guest pattern is `guest:<id>:*`. */
  id: Schema.String,
  thread: Schema.String,
  role: InviteRole,
  target: InviteTarget,
  /** The name its guest shows, for a one-person invitation; never a code or an address. */
  name: Schema.NullOr(Schema.String),
  rights: Schema.Array(InviteRight),
  createdBy: Schema.String,
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
  maxUses: Schema.Int,
  /** How many browsers signed in so far (revoked sessions still count). */
  uses: Schema.Int,
  revokedAt: Schema.NullOr(Schema.Int),
  status: InviteStatus,
  /** Who signed in: `guest:<inviteId>:<n>` and its profile name, newest first. Never a token, a code or an address. */
  joined: Schema.Array(JoinedGuest),
})
export type Invite = typeof Invite.Type

/** What happened to one thread's invitations: creating, joining, revoking, and a refused attempt. */
export const InviteEventKind = Schema.Literals(['created', 'joined', 'revoked', 'refused'])
export type InviteEventKind = typeof InviteEventKind.Type

export const InviteEvent = Schema.Struct({
  /** The invitation, or `null` for a refusal that minted nothing. */
  invite: Schema.NullOr(Schema.String),
  thread: Schema.String,
  kind: InviteEventKind,
  /** The participant who acted; never an address or a user agent. */
  participant: Schema.NullOr(Schema.String),
  /** Why a `refused` attempt was refused; `null` for the other kinds. */
  reason: Schema.NullOr(Schema.String),
  at: Schema.Int,
})
export type InviteEvent = typeof InviteEvent.Type

export class InviteFailure extends Schema.TaggedError<InviteFailure>()('InviteFailure', {
  reason: Schema.Literals(['members-off', 'forbidden', 'not-found', 'expired', 'no-origin', 'storage', 'invalid']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A string that must be an http(s) URL: a browser will open it, so a hostile value can never become a link. */
const WebUrl = Schema.String.check(
  Schema.makeFilter(value => {
    try {
      const url = new URL(value)
      return url.protocol === 'http:' || url.protocol === 'https:' || 'an http(s) URL, like https://worker-a.tail1234.ts.net:3000'
    } catch {
      return 'an http(s) URL, like https://worker-a.tail1234.ts.net:3000'
    }
  }),
)

const ThreadRef = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({ description: 'The thread to invite people into.' })
const DisplayName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(60))
const InviteId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100))

export const invitesCreate = defineOperation({
  id: 'invites.create',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Invite someone into one thread: a person (one browser, single use) or anyone with the link (at most 10 sign-ins), as a viewer, a commenter (the default for one person) or a member who may also send and steer; a link for anyone is a viewer unless a role is given. Returns the browser link built on this server’s publicUrl or tailnet URL, plus warnings. Needs manage on the thread, or the installation owner while no organization exists; refused before any grant when members is off. Runs only when the user asked.',
  input: Schema.Struct({
    thread: ThreadRef,
    role: Schema.optionalKey(
      InviteRole.annotate({
        description:
          'viewer reads the thread; commenter also comments; member also sends messages and steers agent turns. Default: commenter for one person, viewer for anyone with the link.',
      }),
    ),
    target: InviteTarget.annotate({
      description: 'person: one browser, single use; anyone: the link signs in at most `maxUses` browsers (10 by default).',
    }),
    name: Schema.optionalKey(DisplayName.annotate({ description: 'The name the invited person shows, for one person (never for anyone).' })),
    ttlSeconds: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 300, maximum: 604_800 })).annotate({
        description: 'How long the link stays redeemable (5 minutes to 7 days). Default: the invites built-in setting, 24 hours.',
      }),
    ),
    maxUses: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })).annotate({
        description: 'How many browsers an anyone link signs in (1 to 10; the lead decision caps it at 10). Ignored for one person.',
      }),
    ),
    approve: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'A member invitation may also approve or reject the thread’s runs; a viewer invitation never can.' }),
    ),
    origin: Schema.optionalKey(
      WebUrl.annotate({
        description: 'The origin the guest’s browser reaches, when `web-auth.publicUrl` is not it. Default: web-auth’s publicUrl, then the bound tailnet URL.',
      }),
    ),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Schema.Struct({
    invite: Invite,
    /** `<origin>/?thread=<id>#login=<code>`: the fragment never reaches a server log or a Referer. */
    link: Schema.String,
    /** What a person must fix before the link works, in their terms (a plain-HTTP origin, a missing plugin). */
    warnings: Schema.Array(Schema.String),
  }),
  error: InviteFailure,
  idempotencyKey: input => input.idempotencyKey,
})

export const invitesList = defineOperation({
  id: 'invites.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The invitations of one thread, newest first, with their status and who signed in through each (its numbered guest and profile name). Never a code, a token or an address. Needs manage on the thread or the installation owner; read-only. Without a thread: the live invitations of every thread, the installation owner’s view holding everyone’s and anyone else’s only their own (Settings › Multiplayer reads this).',
  input: Schema.Struct({
    thread: Schema.optionalKey(ThreadRef).annotate({ description: 'The thread. Omitted: the live invitations of every thread you may see.' }),
  }),
  output: Schema.Struct({ thread: Schema.NullOr(Schema.String), invites: Schema.Array(Invite) }),
  error: InviteFailure,
})

export const invitesRevoke = defineOperation({
  id: 'invites.revoke',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Revoke one invitation: it removes the guest grant from the thread first (so a guest loses the thread even before its session ends), then ends its browser sessions and unused links, then marks it revoked. If removing the grant fails, nothing else changes. Needs manage on the thread or the installation owner. Runs only when the user asked.',
  input: Schema.Struct({
    id: InviteId.annotate({ description: 'The invitation id (`inv_…`, from invites.list).' }),
    confirm: Schema.Literal(true).annotate({ description: 'Required: every guest of the invitation loses access. Re-run with --yes.' }),
  }),
  output: Invite,
  error: InviteFailure,
})

export const invitesAudit = defineOperation({
  id: 'invites.audit',
  kind: 'query',
  exposure: ['admin'],
  description:
    'What happened to one thread’s invitations, newest first: created, joined, revoked, refused (with its reason), bounded to the newest events per thread. Participant ids only, never addresses or user agents. @admin, and the same manage check as the other invitation operations; read-only.',
  input: Schema.Struct({ thread: ThreadRef }),
  output: Schema.Struct({ thread: Schema.String, events: Schema.Array(InviteEvent) }),
  error: InviteFailure,
})

export const invitesLink = defineOperation({
  id: 'invites.link',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The browser link of one live invitation, as it was created (owner decision D43: the server keeps the code, so a person can copy it again after a reload). Null once the invitation is revoked, expired or used up, or when it was made before links were kept. Needs manage on the thread or the installation owner; read-only. The link signs a browser in: hand it only to the person it is for.',
  input: Schema.Struct({ id: InviteId.annotate({ description: 'The invitation id (`inv_…`, from invites.list).' }) }),
  output: Schema.Struct({ id: Schema.String, link: Schema.NullOr(Schema.String) }),
  error: InviteFailure,
})

export const invitesReset = defineOperation({
  id: 'invites.reset',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Reset one invitation’s link: revoke it (its guest grant first, then every browser session opened through it and its unused code) and create a new invitation with the same thread, role, target, name and sign-in cap, whose new link is returned. Needs manage on the thread or the installation owner. Runs only when the user asked.',
  input: Schema.Struct({
    id: InviteId.annotate({ description: 'The invitation id (`inv_…`, from invites.list).' }),
    confirm: Schema.Literal(true).annotate({ description: 'Required: everyone signed in through the old link loses access. Re-run with --yes.' }),
  }),
  output: invitesCreate.output,
  error: InviteFailure,
})

export const operations = [invitesCreate, invitesList, invitesRevoke, invitesAudit, invitesLink, invitesReset] as const
