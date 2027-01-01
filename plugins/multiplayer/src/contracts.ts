import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Multiplayer is the one place a team reads and changes how this installation is shared: what is reachable by whom right
 * now (public pages, invitations and their guests, people a thread was shared with, project rules, the public URL), one
 * Revoke per row, a Revoke all, and a one-line summary per thread for the header chip. It owns no row and no policy: every
 * row is read from the plugin that owns it and every revoke is that plugin's own operation, which checks its own rights.
 * They call those plugins by id, so each read here names what it reads (`callsOthersById`): a boot narrowed to this plugin
 * alone would list every source as not loaded. The two revokes say `true`: they run other plugins' writes, no contract
 * names what those call in turn, and a write must not stop half-way.
 */
const exposureReads: ReadonlyArray<string> = [
  'config.get',
  'invites.list',
  'members.me',
  'orgs.rules.list',
  'participants.resolve',
  'shareLinks.list',
  'threads.access',
  'threads.get',
  'tunnel.status',
  'web.publicOrigin',
]

const Millis = Schema.Int

/**
 * What a row exposes. `public-page`: a share link (share-links). `invitation`: an invitation link (invites). `guest`: a
 * browser signed in through an invitation. `grant`: a person a thread was shared with by name (members). `rule`: a
 * project rule that shares every new thread of a project with an organization (members' `orgs.rules.*`). `tunnel`: the
 * public URL that makes this server reachable from the internet (tunnel).
 */
export const ExposureKind = Schema.Literals(['public-page', 'invitation', 'guest', 'grant', 'rule', 'tunnel'])
export type ExposureKind = typeof ExposureKind.Type

/** One thing reachable by someone outside the thread's owner, as the Active exposure table draws it. */
export const ExposureRow = Schema.Struct({
  kind: ExposureKind,
  /** What multiplayer.revoke takes with `kind`: a link, invitation, guest participant or grantee id; a rule's project. */
  id: Schema.String,
  thread: Schema.NullOr(Schema.String),
  /** The thread's title, when it has one and the caller may read it. */
  title: Schema.NullOr(Schema.String),
  /** A rule's organization; null for every other kind. */
  org: Schema.NullOr(Schema.String),
  /** Who shared it (a participant id), and their profile name when one is set. */
  sharedBy: Schema.NullOr(Schema.String),
  sharedByName: Schema.NullOr(Schema.String),
  /** Who it reaches, in words: `Anyone with the link`, `Bea`, `Organization acme`, `The internet`. */
  audience: Schema.String,
  /** What they may do: `view`, `viewer`, `commenter`, `member`, `read, queue`, `sign-in or invitation`. */
  role: Schema.String,
  createdAt: Schema.NullOr(Millis),
  expiresAt: Schema.NullOr(Millis),
  /** When it was last opened or signed in through; null when nobody did, or the owner does not record it. */
  lastOpenedAt: Schema.NullOr(Millis),
})
export type ExposureRow = typeof ExposureRow.Type

/** Where a row comes from: an absent source is reported, never shown as nothing exposed. */
const ExposureSource = Schema.Literals(['share-links', 'invites', 'members', 'rules', 'tunnel'])

export const Unavailable = Schema.Struct({ source: ExposureSource, reason: Schema.String })
export type Unavailable = typeof Unavailable.Type

export const ExposureInventory = Schema.Struct({
  /** The caller is the installation owner: the inventory holds everyone's rows, not only the caller's own. */
  admin: Schema.Boolean,
  rows: Schema.Array(ExposureRow),
  /** Sources that could not be read, and why; their rows are unknown, not absent. */
  unavailable: Schema.Array(Unavailable),
  /** The address a link opens on from outside this machine (a running tunnel or `web-auth.publicUrl`); null when none. */
  publicOrigin: Schema.NullOr(Schema.String),
})
export type ExposureInventory = typeof ExposureInventory.Type

/** Why a multiplayer call failed, with the next step. */
export class MultiplayerFailure extends Schema.TaggedError<MultiplayerFailure>()('MultiplayerFailure', {
  reason: Schema.Literals(['forbidden', 'not-found', 'unavailable', 'invalid', 'failed']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One sharing option, read through config.get from the plugin that owns it; `available: false` while it is not known. */
export const SharingOption = Schema.Struct({
  key: Schema.String,
  plugin: Schema.String,
  value: Schema.NullOr(Schema.Json),
  available: Schema.Boolean,
})
export type SharingOption = typeof SharingOption.Type

/** The setting keys the Multiplayer page edits, each owned by the plugin its prefix names. */
export const sharingOptionKeys = [
  'share-links.publicPages',
  'share-links.defaultExpiryDays',
  'invites.ttlSeconds',
  'invites.maxUses',
  'members.defaultVisibility',
  'members.defaultApprovals',
] as const

export const ExposureCounts = Schema.Struct({
  publicPages: Schema.Int,
  invitations: Schema.Int,
  guests: Schema.Int,
  grants: Schema.Int,
  rules: Schema.Int,
  tunnel: Schema.Int,
})
export type ExposureCounts = typeof ExposureCounts.Type

export const MultiplayerStatus = Schema.Struct({
  admin: Schema.Boolean,
  /** Which sharing plugins are loaded now. */
  plugins: Schema.Struct({ shareLinks: Schema.Boolean, invites: Schema.Boolean, members: Schema.Boolean, tunnel: Schema.Boolean }),
  options: Schema.Array(SharingOption),
  counts: ExposureCounts,
  unavailable: Schema.Array(Unavailable),
  publicOrigin: Schema.NullOr(Schema.String),
})
export type MultiplayerStatus = typeof MultiplayerStatus.Type

export const RevokeScope = Schema.Literals(['mine', 'everything'])
export type RevokeScope = typeof RevokeScope.Type

export const RevokedRow = Schema.Struct({ kind: ExposureKind, id: Schema.String, thread: Schema.NullOr(Schema.String) })
export type RevokedRow = typeof RevokedRow.Type

export const RevokeAllResult = Schema.Struct({
  scope: RevokeScope,
  /** False: a preview, nothing was revoked; `planned` is what a confirmed call revokes. */
  confirmed: Schema.Boolean,
  planned: Schema.Array(ExposureRow),
  revoked: Schema.Array(RevokedRow),
  failed: Schema.Array(Schema.Struct({ kind: ExposureKind, id: Schema.String, thread: Schema.NullOr(Schema.String), message: Schema.String })),
})
export type RevokeAllResult = typeof RevokeAllResult.Type

/** How far a thread reaches, from the least to the most open. */
const Reach = Schema.Literals(['private', 'organization', 'shared', 'internet'])

export const ThreadSummary = Schema.Struct({
  thread: Schema.String,
  /** The chip's words: `Private`, `Organization`, `2 guests · 1 public page`, `Reachable from the internet`. */
  line: Schema.String,
  /** The parts behind the line, for the chip's tip; empty when the line says everything. */
  detail: Schema.String,
  reach: Reach,
  counts: Schema.Struct({ people: Schema.Int, guests: Schema.Int, invitations: Schema.Int, publicPages: Schema.Int }),
  /**
   * The caller may share the thread (`threads.access`'s `mayShare`), so its header draws Share, whose icon already says `Private` or `Organization`:
   * the chip keeps only what Share does not say. Absent from a server before it, read as false.
   */
  manages: Schema.optionalKey(Schema.Boolean),
})
export type ThreadSummary = typeof ThreadSummary.Type

const threadRef = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

export const multiplayerStatus = defineOperation({
  id: 'multiplayer.status',
  kind: 'query',
  exposure: ['ui'],
  callsOthersById: exposureReads,
  description:
    'How this installation is shared: which sharing plugins are on, the value of each sharing option (public pages, link expiry, invitation lifetime and sign-in cap, new-thread visibility and approvals) and the plugin that owns it, how many public pages, invitations, guests, person shares, project rules and public URLs are active, and the public address. The installation owner counts everyone’s; anyone else counts their own. Read-only.',
  input: Schema.Struct({}),
  output: MultiplayerStatus,
  error: MultiplayerFailure,
})

export const multiplayerExposure = defineOperation({
  id: 'multiplayer.exposure',
  kind: 'query',
  exposure: ['ui'],
  callsOthersById: exposureReads,
  description:
    'Everything shared right now, one row each: public pages, invitations and the guests signed in through them, people a thread was shared with by name, project rules and the public URL, with the thread, who shared it, who it reaches, their role, and when it was created, expires and was last opened. The installation owner sees everyone’s rows; anyone else sees only what they shared. A source that is off is listed as unavailable, never as nothing shared. Never a code, token or address of a guest. Read-only.',
  input: Schema.Struct({
    thread: Schema.optionalKey(threadRef).annotate({ description: 'Only this thread’s rows, and every person it is shared with.' }),
  }),
  output: ExposureInventory,
  error: MultiplayerFailure,
})

export const multiplayerRevoke = defineOperation({
  id: 'multiplayer.revoke',
  kind: 'mutation',
  exposure: ['ui'],
  callsOthersById: true,
  description:
    'Revoke one row of multiplayer.exposure through the plugin that owns it: a public page (shareLinks.revoke), an invitation (invites.revoke), one guest of a link for anyone (invites.removeGuest: that guest alone, the link stays live), one guest of a named invitation (invites.revoke: the whole invitation), a person share (threads.unshare), a project rule (orgs.rules.remove) or the public URL (tunnel.stop, its starter or the installation owner only). Each checks its own rights. Runs only when the person asked.',
  input: Schema.Struct({
    kind: ExposureKind,
    id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).annotate({ description: 'The row id, as multiplayer.exposure lists it.' }),
    thread: Schema.optionalKey(threadRef).annotate({ description: 'The thread, for a person share (`grant`).' }),
    org: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({ description: 'The organization, for a project rule (`rule`).' }),
    confirm: Schema.Literal(true).annotate({ description: 'Required: whoever it reached loses access at once. Re-run with --yes.' }),
  }),
  output: RevokedRow,
  error: MultiplayerFailure,
})

export const multiplayerRevokeAll = defineOperation({
  id: 'multiplayer.revokeAll',
  kind: 'mutation',
  exposure: ['ui'],
  callsOthersById: true,
  description:
    'Revoke every public page, invitation (with its guests), person share and public URL: `mine` (default) what the caller shared, `everything` what anyone shared (the installation owner only). Without `confirm` it only lists what it would revoke; with `confirm: true` it revokes each through its owning plugin and returns what it revoked and what failed. Project rules are team policy and stay; remove one with multiplayer.revoke. Runs only when the person asked.',
  input: Schema.Struct({
    scope: Schema.optionalKey(RevokeScope).annotate({
      description: '`mine` (default): what you shared. `everything`: what anyone shared; installation owner only.',
    }),
    confirm: Schema.optionalKey(Schema.Literal(true)).annotate({
      description: 'True revokes; omitted only lists what would be revoked. On the CLI, --yes after reading the list.',
    }),
  }),
  output: RevokeAllResult,
  error: MultiplayerFailure,
})

export const multiplayerSummary = defineOperation({
  id: 'multiplayer.summary',
  kind: 'query',
  exposure: ['ui'],
  callsOthersById: ['config.get', 'invites.list', 'shareLinks.list', 'threads.access', 'web.publicOrigin'],
  description:
    'One line saying who can reach a thread, for its header chip: `Private`, `Organization`, `2 guests · 1 public page`, or `Reachable from the internet` when a public page or invitation is served on a running public URL (a tunnel; the address set in web-auth.publicUrl only says where links open). Cheap: reads the thread’s access, invitations, public pages, public address and that setting, never probes a tunnel. Read-only.',
  input: Schema.Struct({ thread: threadRef }),
  output: ThreadSummary,
  error: MultiplayerFailure,
})

export const operations = [multiplayerStatus, multiplayerExposure, multiplayerRevoke, multiplayerRevokeAll, multiplayerSummary] as const
