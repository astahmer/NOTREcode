import type { ApprovalPolicy, BuiltinRole, Invitation, Membership, Org, OrgProject, ProjectRule, Right, ThreadGrant, Visibility } from './contracts.ts'
import { builtinRoles, defaultApprovalPolicy, rights } from './contracts.ts'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'
import { subjectOf } from './subject.ts'

/**
 * The access decision as pure data → verdict, so every rule is unit-testable without a kernel. The plugin loads a
 * `Snapshot` from SQLite, hands it here with the caller and the operation, and turns the result into a guard verdict.
 */

export interface CustomRole {
  readonly org: string
  readonly name: string
  readonly operations: ReadonlyArray<string>
}

export interface ThreadSetting {
  readonly visibility: Visibility
  /** Nobody chose the visibility: the thread is only named here for its grants, approvals or rules. */
  readonly unchosen?: true
  readonly grants: ReadonlyArray<ThreadGrant>
  /** Absent: `everyone` (D39). */
  readonly approvals?: ApprovalPolicy
  /** Absent: its project's rules were never applied; `applied` once; `kept-private`: someone opted out, never again (D71). */
  readonly rules?: 'applied' | 'kept-private'
}

export interface Snapshot {
  readonly orgs: ReadonlyArray<Org>
  readonly memberships: ReadonlyArray<Membership>
  readonly roles: ReadonlyArray<CustomRole>
  readonly projects: ReadonlyArray<OrgProject>
  readonly threads: ReadonlyMap<string, ThreadSetting>
  /** Project rules (D70); absent in a snapshot built before any was stored. */
  readonly rules?: ReadonlyArray<ProjectRule>
}

export const emptySnapshot: Snapshot = { orgs: [], memberships: [], roles: [], projects: [], threads: new Map() }

/** What a guard knows about the thread an operation touches. */
export interface ThreadFacts {
  readonly id: string
  readonly project: string | null
  readonly createdBy: string
  /** The threads it was made from (forked, delegated, handed off…), nearest first; absent for a thread made from none. */
  readonly above?: ReadonlyArray<string>
  /** The way up is not known in full: it breaks off, or is longer than one read follows. */
  readonly aboveUnknown?: true
  /** Of a thread an agent made: the thread it works for, and those above it up to the first a person made. Their people keep it. */
  readonly worksFor?: ReadonlyArray<Pick<ThreadFacts, 'id' | 'createdBy'>>
}

/**
 * Which right each guarded operation needs on the thread it names. An operation listed here gets an admit guard; one
 * with no thread in its input (`threads.create`, `runs.start` without a thread) is checked against the caller's role only.
 */
export const defaultOperationRights = {
  'threads.get': 'read',
  'threads.export': 'read',
  'threads.fork': 'read',
  'threads.tree': 'read',
  'threads.model': 'read',
  'threads.replay': 'read',
  'threads.diff': 'read',
  'threads.access': 'read',
  'messages.list': 'read',
  'messages.watch': 'read',
  'presence.get': 'read',
  'agent.context': 'read',
  'agents.ofThread': 'read',
  'agent.events': 'read',
  'agent.children': 'read',
  'agent.onlyReads': 'read',
  'delegation.childThreads': 'read',
  'runs.get': 'read',
  'runs.list': 'read',
  'runs.watch': 'read',
  'runs.timeline': 'read',
  'runs.children': 'read',
  'runs.inspect': 'read',
  // Shared drafts: decided on the thread the draft belongs to, resolved through `drafts.get` (a draft linked to no
  // thread is a guest's refusal, never an open document).
  'drafts.get': 'read',
  'drafts.watch': 'read',
  'drafts.cursor': 'read',
  'drafts.update': 'queue',
  'drafts.open': 'queue',
  // Claiming a revision is the first half of a send from the shared composer: whoever may send may claim.
  'drafts.claim': 'queue',
  'drafts.snapshot': 'manage',
  'drafts.remove': 'manage',
  // Spaces: decided on the scope the space belongs to, resolved through `spaces.scopeOf` (a thread's rights, a project
  // role or the organization role for a team space). A page body is an owned draft, so `drafts.get`/`drafts.update` above
  // decide on the same project. Creating a team space is a role decision: there is no thread grant to carry `manage`.
  'spaces.create': 'queue',
  'spaces.get': 'read',
  'spaces.remove': 'manage',
  'spaces.page.create': 'queue',
  'spaces.page.read': 'read',
  'spaces.page.write': 'queue',
  'spaces.page.append': 'queue',
  'spaces.page.patch': 'queue',
  'spaces.page.history': 'read',
  'spaces.page.restore': 'queue',
  'spaces.page.remove': 'manage',
  'spaces.page.move': 'queue',
  'spaces.page.rename': 'queue',
  'spaces.media.put': 'queue',
  'spaces.search': 'read',
  'spaces.pin': 'queue',
  'spaces.unpin': 'queue',
  'spaces.pins': 'read',
  'spaces.link': 'queue',
  'spaces.watch': 'read',
  // People's comments (multiplayer M7): a commenter reads and comments without sending to the agent.
  'comments.list': 'read',
  'comments.watch': 'read',
  'comments.add': 'comment',
  'comments.resolve': 'comment',
  'comments.edit': 'comment',
  // Line comments (multiplayer M14, D53): drafts are the caller's own on the thread, so even listing them is commenting;
  // a viewer has none. Sending them is a message to the agent, so `queue`, on the thread `to` moves them to as well.
  // Sending them to people (M15) adds the comments' discussions, so `comment`, like `comments.add` each one makes.
  'annotations.list': 'comment',
  'annotations.watch': 'comment',
  'annotations.add': 'comment',
  'annotations.update': 'comment',
  'annotations.remove': 'comment',
  'annotations.reveal': 'comment',
  'annotations.send': 'queue',
  'annotations.discuss': 'comment',
  'messages.send': 'queue',
  // The thread's message queue (multiplayer M9): a queued message is a send that waits for the turn, and sending one now
  // is a steer or a new turn.
  'agent.queue.list': 'read',
  'agent.queue.find': 'read',
  'agent.queue.add': 'queue',
  'agent.queue.remove': 'queue',
  'agent.queue.move': 'queue',
  'agent.queue.transfer': 'queue',
  'agent.queue.send': 'steer',
  'agent.queue.sendAll': 'steer',
  'agent.queue.pause': 'steer',
  'agent.queue.resume': 'steer',
  'threads.create': 'queue',
  'agent.run': 'steer',
  // Its own start asks for `steer` again: someone who may only post still leaves the message, as two calls did.
  'agent.prompt': 'queue',
  'agent.steer': 'steer',
  'agent.steer.deliver': 'steer',
  'agent.interrupt': 'steer',
  'agent.mode': 'steer',
  'agent.delegate': 'steer',
  'threads.handoff': 'steer',
  'advisor.ask': 'steer',
  'runs.start': 'steer',
  'runs.cancel': 'steer',
  'runs.pause': 'steer',
  'runs.resume': 'steer',
  'runs.retry': 'steer',
  'runs.signal': 'steer',
  'runs.approve': 'approve',
  'runs.reject': 'approve',
  'agent.plan.approve': 'approve',
  'threads.rename': 'manage',
  'threads.archive': 'manage',
  'threads.unarchive': 'manage',
  'threads.link': 'manage',
  'threads.share': 'manage',
  'threads.unshare': 'manage',
  // Who must approve another person's agent changes is part of sharing the thread (D48).
  'threads.approvals.set': 'manage',
  // Handing a federation capability on a thread to another installation is sharing it.
  'capabilities.grant': 'manage',
  // A public page (multiplayer M23) hands the thread to anyone holding the link or the file: wider than any share, so
  // the creator rule applies too. Preview only reads; share-links' own `publicPages` may narrow this further (D60).
  'shareLinks.create': 'manage',
  'shareLinks.summarize': 'manage',
  'shareLinks.download': 'manage',
  // Portals: its own operations decide on the portal's thread through `threads.access`, with these rights. The ones whose
  // input names a portal rather than a thread (close, extend, ticket, link, connect) are also allowed through the
  // members guard's admit check (access.ts `resolvesOwnThread`), so a guest's ticket or a paired device's channel is
  // decided by the portal, one lookup later, instead of being refused for naming no thread.
  'portals.open': 'manage',
  'portals.close': 'manage',
  'portals.extend': 'manage',
  'portals.audit': 'manage',
  'portals.list': 'read',
  'portals.ticket': 'read',
  'portals.link': 'read',
  'portals.connect': 'read',
  // Letting a bridged chat thread's posters in (multiplayer M45, D116) shares the thread with each of them, so it is
  // decided like sharing: `manage`, and the creator rule below. Turning it off is the same switch.
  'chatBridge.guests': 'manage',
  // A links-mode verdict rewrites the link's entry file and a plan writes `plans/inbox/` in the project (M50): work on
  // the thread the link was posted in, so who may queue work there decides, never a viewer or another thread's guest.
  'chatBridge.links.verdict': 'queue',
  'chatBridge.links.plan': 'queue',
} satisfies Readonly<Record<string, Right>>

/**
 * A viewer reads; a commenter also comments; a member may also send, steer and approve but shares or unshares only the threads it created; owners and admins may do everything. Lists and feeds (`threads.list`,
 * `threads.watch`, …) are filtered per thread instead, and administrative operations check `owner`/`admin` themselves.
 */
const operationsNeeding = (needed: ReadonlyArray<Right>) =>
  Object.entries(defaultOperationRights)
    .filter(([, right]) => needed.includes(right))
    .map(([operation]) => operation)
/** A member shares, unshares, publishes or hands a capability only on threads it created (the creator rule), never by role. */
const sharingOperations = new Set([
  'threads.share',
  'threads.unshare',
  'threads.approvals.set',
  'capabilities.grant',
  'shareLinks.create',
  'shareLinks.summarize',
  'shareLinks.download',
  'chatBridge.guests',
])

const builtinPatterns = {
  owner: ['*'],
  admin: ['*'],
  member: Object.keys(defaultOperationRights).filter(operation => !sharingOperations.has(operation)),
  commenter: operationsNeeding(['read', 'comment']),
  viewer: operationsNeeding(['read']),
} satisfies Readonly<Record<BuiltinRole, ReadonlyArray<string>>>

const isBuiltinRole = (role: string): role is BuiltinRole => builtinRoles.some(name => name === role)

/**
 * An invitation someone may still accept: not used, not revoked, not past its expiry. While one is open it promises its
 * role, so `orgs.roles.remove` keeps that role (M52 review).
 */
const openInvitation = (invitation: Pick<Invitation, 'acceptedAt' | 'revokedAt' | 'expiresAt'>, at: number) =>
  invitation.acceptedAt === null && invitation.revokedAt === null && invitation.expiresAt > at

/** `*`, an exact id, or `prefix.*`. */
const matches = (pattern: string, operation: string) =>
  pattern === '*' || pattern === operation || (pattern.endsWith('.*') && operation.startsWith(pattern.slice(0, -1)))

/**
 * The invite ids no grant pattern may name. `chat` was once meant as the chat-bridge's guest prefix; chat guests are
 * `bridge:<platform>:<user>` now (one scheme, M50), and the id stays reserved so no invitation's `guest:chat:*` could
 * ever read as a share to every chat poster — anyone posting in an open channel, spending the owner's tokens.
 */
const reservedInviteIds: ReadonlySet<string> = new Set(['chat'])

/** The one grant pattern a caller may use: an invitation's guests, never a bare wildcard and never a reserved id. */
const guestGrantPattern = /^guest:([a-z0-9_]+):\*$/

const inviteIdOf = (grant: string) => guestGrantPattern.exec(grant)?.[1]

const isGuestGrantPattern = (grant: string) => {
  const inviteId = inviteIdOf(grant)
  return inviteId !== undefined && !reservedInviteIds.has(inviteId)
}

/** Whether a thread grant names the subject: exactly, or one invitation's guests through `guest:<inviteId>:*`. */
const grantMatches = (grant: string, subject: string) => grant === subject || (isGuestGrantPattern(grant) && subject.startsWith(grant.slice(0, -1)))

/** An organization grant (`org:<id>`, a project rule's or a share with a team) names every member of that organization. */
const orgOfGrant = (grant: string) => (grant.startsWith('org:') ? grant.slice(4) : undefined)

/**
 * Whether a thread grant holds for a person: it names them, or it names an organization they are a member of. A guest is
 * never reached through an organization grant.
 */
const grantHolds = (snapshot: Snapshot, grant: string, subject: string) => {
  if (grantMatches(grant, subject)) return true
  const org = orgOfGrant(grant)
  return org !== undefined && !isGuestSubject(subject) && snapshot.memberships.some(row => row.org === org && row.participant === subject)
}

/**
 * Membership is on once people made an organization. A team's organization (M39, D104) never turns it on: joining a team
 * must not start refusing this installation's threads to the people who used them before.
 */
const enforced = (snapshot: Snapshot) => snapshot.orgs.some(org => org.team === undefined)

/** The organizations that mirror a team: their members follow a signed roster, never an edit here. */
const teamOrgs = (snapshot: Snapshot): ReadonlySet<string> => new Set(snapshot.orgs.flatMap(org => (org.team === undefined ? [] : [org.id])))

/**
 * The organization a project's threads belong to: the one that claimed the project, else the default one. A team's
 * organization holds a project only when someone claimed it there; it is never the fallback.
 */
const orgOf = (snapshot: Snapshot, project: string | null): Org | undefined => {
  const claimed = project === null ? undefined : snapshot.projects.find(entry => entry.project === project)
  return (
    snapshot.orgs.find(org => org.id === claimed?.org) ??
    snapshot.orgs.find(org => org.isDefault && org.team === undefined) ??
    snapshot.orgs.find(org => org.team === undefined)
  )
}

/** A project role overrides the organization role in that project. */
const membershipOf = (snapshot: Snapshot, options: { readonly org: string; readonly subject: string; readonly project: string | null }) => {
  const rows = snapshot.memberships.filter(row => row.org === options.org && row.participant === options.subject)
  return rows.find(row => options.project !== null && row.project === options.project) ?? rows.find(row => row.project === null)
}

const patternsOf = (snapshot: Snapshot, options: { readonly org: string; readonly role: string }): ReadonlyArray<string> =>
  isBuiltinRole(options.role)
    ? builtinPatterns[options.role]
    : (snapshot.roles.find(role => role.org === options.org && role.name === options.role)?.operations ?? [])

const isAdminRole = (role: string | undefined) => role === 'owner' || role === 'admin'

const owners = (snapshot: Snapshot, org: string) => snapshot.memberships.filter(row => row.org === org && row.role === 'owner' && row.project === null)

export type Decision = { readonly allowed: true } | { readonly allowed: false; readonly reason: string }

const allow: Decision = { allowed: true }
const deny = (reason: string): Decision => ({ allowed: false, reason })

/** What a guest is told of any thread its invitation does not open to it: one answer, with what to do next. */
const guestRefused = (options: { readonly subject: string; readonly right: Right | undefined }): Decision & { readonly allowed: false } => ({
  allowed: false,
  reason: `guest ${options.subject} has no ${options.right ?? 'access'} grant on that thread; ask the person who invited you for a new invitation with that right`,
})

export interface DecideOptions {
  readonly snapshot: Snapshot
  readonly subject: string
  /** Participant ids that own the installation (the configured local participant): allowed everything. */
  readonly installationOwners: ReadonlySet<string>
  readonly operation: string
  readonly right: Right | undefined
  readonly thread: ThreadFacts | undefined
  /** The project of a call without a thread (`threads.create { project }`, the invocation's scope). */
  readonly project: string | null
  readonly defaultVisibility: Visibility
}

/** Whether any thread is private: by the default, or because somebody chose it. */
const keepsPrivate = (options: { readonly snapshot: Snapshot; readonly defaultVisibility: Visibility }): boolean =>
  options.defaultVisibility === 'private' || options.snapshot.threads.values().some(setting => setting.visibility === 'private' && setting.unchosen !== true)

const settingOf = (options: { readonly snapshot: Snapshot; readonly thread: ThreadFacts; readonly defaultVisibility: Visibility }): ThreadSetting => {
  const chosen = (thread: string) => {
    const setting = options.snapshot.threads.get(thread)
    return setting === undefined || setting.unchosen === true ? undefined : setting
  }
  const own = chosen(options.thread.id)
  if (own !== undefined) return own
  const named: ThreadSetting = { grants: [], ...options.snapshot.threads.get(options.thread.id), visibility: options.defaultVisibility, unchosen: true }
  // It holds what the thread above it says: while nobody chose for it, it is as private as the nearest one chosen.
  const source = options.thread.above?.map(chosen).find(setting => setting !== undefined)
  // What is not known above it counts as private.
  const kept = source === undefined ? options.thread.aboveUnknown === true : source.visibility === 'private'
  if (!kept) return named

  // A project rule shares new threads of the project, not what a thread kept private leads to.
  return { ...named, visibility: 'private', grants: named.grants.filter(grant => grant.via !== 'project-rule') }
}

/**
 * The rule, in order: a guest is decided by its invitation's grant on the thread it names — with or without an
 * organization, and only there — so a browser joiner never inherits the open single-user behavior; no organization →
 * allowed (today's single-user behavior); installation owner → allowed;
 * owner or admin of the thread's organization → allowed; a member who created the thread → allowed; an explicit grant
 * of the needed right → allowed (also for a non-member guest); a private thread → refused; not a member → refused;
 * otherwise the member's role decides by operation pattern.
 */
const decide = (options: DecideOptions): Decision => {
  if (isGuestSubject(options.subject)) {
    if (options.thread === undefined)
      return deny(`a guest acts only on the thread it was invited to, and ${options.operation} names none; ask for a new invitation to that thread`)
    const right = options.right
    const setting = settingOf({ snapshot: options.snapshot, thread: options.thread, defaultVisibility: options.defaultVisibility })
    if (right !== undefined && setting.grants.some(grant => grantMatches(grant.participant, options.subject) && grant.rights.includes(right))) return allow
    return guestRefused({ subject: options.subject, right })
  }
  if (!enforced(options.snapshot) || options.installationOwners.has(options.subject)) return allow
  const project = options.thread === undefined ? options.project : options.thread.project
  const org = orgOf(options.snapshot, project)
  if (org === undefined) return allow
  const membership = membershipOf(options.snapshot, { org: org.id, subject: options.subject, project })
  if (isAdminRole(membership?.role)) return allow
  if (options.thread !== undefined) {
    if (membership !== undefined && options.thread.createdBy === options.subject) return allow
    const setting = settingOf({ snapshot: options.snapshot, thread: options.thread, defaultVisibility: options.defaultVisibility })
    const right = options.right
    const granted = (grants: ReadonlyArray<ThreadGrant>) =>
      right !== undefined && grants.some(grant => grantHolds(options.snapshot, grant.participant, options.subject) && grant.rights.includes(right))
    if (granted(setting.grants)) return allow
    // The people of the thread an agent made it for are not shut out of it while nobody chose for it; their role still decides, below.
    const theirs = (options.thread.worksFor ?? []).some(
      thread => thread.createdBy === options.subject || granted(options.snapshot.threads.get(thread.id)?.grants ?? []),
    )
    if (setting.visibility === 'private' && !(setting.unchosen === true && theirs))
      return deny(
        `thread ${options.thread.id} is private and ${options.subject} has no ${right ?? 'access'} grant on it; ask its creator or an admin of ${org.id} to run \`notre threads share ${options.thread.id} --with ${options.subject}\``,
      )
  }
  if (membership === undefined)
    return deny(
      `${options.subject} is not a member of organization ${org.id}${project === null ? '' : ` (project ${project})`}; ask an owner or admin to run \`notre members add ${org.id} ${options.subject} --role member\` or to send an invitation (\`notre members invite ${org.id}\`)`,
    )
  if (patternsOf(options.snapshot, { org: org.id, role: membership.role }).some(pattern => matches(pattern, options.operation))) return allow
  return deny(
    `role ${membership.role} in ${org.id} does not allow ${options.operation}; ask an owner or admin to change the role (\`notre members update ${org.id} ${options.subject} --role member\`) or to grant ${options.right ?? 'it'} on the thread`,
  )
}

/** Every right the subject holds on one thread, for `threads.access`. */
const threadRights = (options: Omit<DecideOptions, 'operation' | 'right' | 'project'> & { readonly thread: ThreadFacts }): ReadonlyArray<Right> =>
  rights.filter(right =>
    Object.entries(defaultOperationRights).some(
      ([operation, needed]) => needed === right && decide({ ...options, operation, right, project: options.thread.project }).allowed,
    ),
  )

/** The thread's approval policy (D48): what `threads.approvals.set` stored, else the installation's default (D39). */
const approvalPolicyOf = (options: {
  readonly snapshot: Snapshot
  readonly thread: ThreadFacts
  readonly defaultVisibility: Visibility
  readonly defaultApprovals?: ApprovalPolicy
}): ApprovalPolicy => settingOf(options).approvals ?? options.defaultApprovals ?? defaultApprovalPolicy

/**
 * Whether an agent's workspace change in a turn `subject` started must be approved first (D48). The sharer — the
 * installation owner or the thread's creator — never is: they keep the access they have locally. Everyone else follows
 * the thread's policy; under `by-role` a person who may approve on the thread is not asked to approve their own turn.
 */
const asksApproval = (
  options: Omit<DecideOptions, 'operation' | 'right' | 'project'> & { readonly thread: ThreadFacts; readonly defaultApprovals?: ApprovalPolicy },
): boolean => {
  if (options.installationOwners.has(options.subject) || options.thread.createdBy === options.subject) return false
  const policy = approvalPolicyOf(options)
  if (policy === 'nobody') return false
  if (policy === 'everyone') return true
  return !decide({ ...options, operation: 'runs.approve', right: 'approve', project: options.thread.project }).allowed
}

/**
 * The role an administrative call acts with in an organization. A team's organization (M39, D104) answers none (M43): its
 * roles come from a roster another installation signs, so being a team's owner or admin there must never pass for owning
 * or administering anything here (candidates, hiring, join requests); the roster's own commands manage the team.
 */
const roleIn = (options: { readonly snapshot: Snapshot; readonly org: string; readonly subject: string }) =>
  teamOrgs(options.snapshot).has(options.org) ? undefined : membershipOf(options.snapshot, { org: options.org, subject: options.subject, project: null })?.role

/** Who `from` reports to, then who that one reports to, up the organization-wide lines; stops at a repeat so a bad row cannot loop. */
const reportingChain = (options: {
  readonly snapshot: Snapshot
  readonly org: string
  readonly from: string
  readonly seen?: ReadonlyArray<string>
}): ReadonlyArray<string> => {
  const seen = [...(options.seen ?? []), options.from]
  const next = options.snapshot.memberships.find(row => row.org === options.org && row.participant === options.from && row.project === null)?.reportsTo ?? null
  return next === null || seen.includes(next) ? seen : reportingChain({ snapshot: options.snapshot, org: options.org, from: next, seen })
}

export const Policy = {
  subjectOf,
  enforced,
  teamOrgs,
  orgOf,
  membershipOf,
  reportingChain,
  patternsOf,
  isAdminRole,
  isBuiltinRole,
  openInvitation,
  builtinPatterns,
  owners,
  matches,
  /**
   * A browser joiner of one invitation (`guest:<inviteId>:<n>`, numbered per use, minted only by `web.guestLogin`), or a
   * person posting in a chat thread bridged to a notrecode thread (`bridge:<platform>:<user>`, multiplayer M45, D116).
   * Both hold only their exact grant on the thread they were admitted to, even where no organization is enforced: a
   * bridged person reached the thread through an open channel, not through an account the owner trusts.
   */
  isGuest: isGuestSubject,
  guestRefused,
  isGuestGrantPattern,
  grantMatches,
  grantHolds,
  orgOfGrant,
  decide,
  threadRights,
  roleIn,
  settingOf,
  keepsPrivate,
  approvalPolicyOf,
  asksApproval,
}
