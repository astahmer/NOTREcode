import { NotificationAudienceUnsupported, type NotificationRecipient } from '@notrecode/runtime-contracts/notifications'
import { runsApprove } from '@notrecode/runs/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import type { Visibility } from './contracts.ts'
import { Policy, type Snapshot, type ThreadFacts } from './policy.ts'

/**
 * Who a notification event reaches when membership decides: the Owner audience and a thread's readers. The routing plugin
 * asks it in-process; a producer never imports this module, and no audience ever falls back to `local`.
 *
 * The Team audience belongs to the team plugin, which owns the signed roster: membership answers it with `Unsupported`
 * instead of guessing people it does not know.
 */

/** How many recipients one event may reach here; a wider audience is refused rather than truncated. */
export const audienceLimit = 200

/** The stored rows are installation-agnostic, so an audience this module names is local to the publisher's installation. */
const recipientOf = (options: { readonly id: string; readonly installation: string | null }): NotificationRecipient => ({
  id: options.id,
  kind: 'human',
  installation: options.installation,
})

/**
 * The audience rules, as pure data → ids, so each one is testable without a kernel. A recipient is the person behind a
 * participant id: membership rows record who joined and with which role, never an agent or a service kind, and a browser
 * guest is never one — a guest has no inbox to read.
 */
export class MembershipAudience {
  /** Whether membership says this subject may read the thread, by the same rule the guard uses. */
  static readonly reads = (options: {
    readonly snapshot: Snapshot
    readonly installationOwners: ReadonlySet<string>
    readonly defaultVisibility: Visibility
    readonly friendAgents?: boolean
    readonly thread: ThreadFacts
    readonly subject: string
  }): boolean =>
    !Policy.isGuest(options.subject) &&
    Policy.decide({
      snapshot: options.snapshot,
      subject: options.subject,
      installationOwners: options.installationOwners,
      operation: threadsGet.id,
      right: 'read',
      thread: options.thread,
      project: options.thread.project,
      defaultVisibility: options.defaultVisibility,
      friendAgents: options.friendAgents === true,
    }).allowed

  /**
   * The people who own this installation: the configured owners, and the owner of each organization (an installation
   * owner hears about every organization it runs). A project-scoped `owner` grant is a role in that project, not an owner
   * of the installation, so it stays out, and so does the owner of a team's organization (M39): that is the installation
   * that signs the roster, not someone who owns this one.
   */
  static readonly owners = (options: { readonly snapshot: Snapshot; readonly installationOwners: ReadonlySet<string> }): ReadonlyArray<string> => {
    const teams = Policy.teamOrgs(options.snapshot)
    return [
      ...new Set([
        ...options.installationOwners,
        ...options.snapshot.memberships.filter(row => row.role === 'owner' && row.project === null && !teams.has(row.org)).map(row => row.participant),
      ]),
    ].sort()
  }

  /**
   * The people who may read one thread now: its creator, every explicit grant of `read`, the members of the organization
   * its project belongs to, and the installation owners. A share revoked before the event leaves its reader out, a private
   * thread keeps only the people the guard would let through, and `except` (typically the author) is left out.
   */
  static readonly thread = (options: {
    readonly snapshot: Snapshot
    readonly installationOwners: ReadonlySet<string>
    readonly defaultVisibility: Visibility
    readonly friendAgents?: boolean
    readonly thread: ThreadFacts
    readonly except: string | undefined
  }): ReadonlyArray<string> => {
    const setting = Policy.settingOf({ snapshot: options.snapshot, thread: options.thread, defaultVisibility: options.defaultVisibility })
    const org = Policy.orgOf(options.snapshot, options.thread.project)
    const named = [
      options.thread.createdBy,
      ...setting.grants
        .filter(grant => grant.rights.includes('read'))
        .flatMap(grant => {
          // A team's grant (`org:<id>`) reaches each of its members, as the guard does.
          const team = Policy.orgOfGrant(grant.participant)
          return team === undefined ? [grant.participant] : options.snapshot.memberships.filter(row => row.org === team).map(row => row.participant)
        }),
      ...(org === undefined ? [] : options.snapshot.memberships.filter(row => row.org === org.id).map(row => row.participant)),
      ...options.installationOwners,
    ]
    return [...new Set(named)]
      .filter(subject => subject !== options.except && Policy.orgOfGrant(subject) === undefined && MembershipAudience.reads({ ...options, subject }))
      .sort()
  }

  /**
   * Who an approval in one thread asks (multiplayer M10, Needs action): its creator, the person whose turn asks and the
   * people it is shared with, each only while the guard would let them approve there. An organization member with no
   * stake in the thread is not asked, a viewer never, and a guest has no inbox.
   */
  static readonly deciders = (options: {
    readonly snapshot: Snapshot
    readonly installationOwners: ReadonlySet<string>
    readonly defaultVisibility: Visibility
    readonly friendAgents?: boolean
    readonly thread: ThreadFacts
    readonly starter: string | undefined
  }): ReadonlyArray<string> => {
    const setting = Policy.settingOf({ snapshot: options.snapshot, thread: options.thread, defaultVisibility: options.defaultVisibility })
    const named = [
      options.thread.createdBy,
      ...(options.starter === undefined ? [] : [options.starter]),
      ...setting.grants.filter(grant => grant.rights.includes('approve')).map(grant => grant.participant),
    ]
    return [...new Set(named)]
      .filter(
        subject =>
          !Policy.isGuest(subject) &&
          Policy.decide({
            snapshot: options.snapshot,
            subject,
            installationOwners: options.installationOwners,
            operation: runsApprove.id,
            right: 'approve',
            thread: options.thread,
            project: options.thread.project,
            defaultVisibility: options.defaultVisibility,
            friendAgents: options.friendAgents === true,
          }).allowed,
      )
      .sort()
  }

  /**
   * Who may manage one thread's guests now (M63, D152): the readers {@link MembershipAudience.thread} names, kept only
   * while they may share it, decided as `threads.share` is (`threads.access`'s `mayShare`). A phone's request to join a
   * thread is theirs to answer, not only the opener's, so a sharer who stops managing it stops hearing of the next one.
   * Not the `manage` right alone: an org member holds it through renaming and archiving, and the request carries the
   * phone's two words, which only someone who may let it in should read (PR #82 review).
   */
  static readonly managers = (options: {
    readonly snapshot: Snapshot
    readonly installationOwners: ReadonlySet<string>
    readonly defaultVisibility: Visibility
    readonly friendAgents?: boolean
    readonly thread: ThreadFacts
  }): ReadonlyArray<string> =>
    MembershipAudience.thread({ ...options, except: undefined }).filter(
      subject =>
        Policy.decide({
          snapshot: options.snapshot,
          subject,
          installationOwners: options.installationOwners,
          operation: 'threads.share',
          right: 'manage',
          thread: options.thread,
          project: options.thread.project,
          defaultVisibility: options.defaultVisibility,
          friendAgents: options.friendAgents === true,
        }).allowed,
    )

  /** The recipients of one audience, once its ids are known: people of this installation, never truncated. */
  static readonly recipients = (options: { readonly ids: ReadonlyArray<string>; readonly installation: string | null }): ReadonlyArray<NotificationRecipient> =>
    options.ids.map(id => recipientOf({ id, installation: options.installation }))

  /** A wider audience than this installation routes is refused, so nothing silently loses people at the edge. */
  static readonly overflow = (recipients: ReadonlyArray<NotificationRecipient>): boolean => recipients.length > audienceLimit
}

/** An audience this installation refuses to guess, with the recovery path whoever publishes it can act on. */
export const audienceUnsupported = (audience: string, message: string, hint: string) => new NotificationAudienceUnsupported({ audience, message, hint })
