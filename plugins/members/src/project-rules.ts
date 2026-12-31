import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { type Thread, threadsCreate, threadsSetProject } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import {
  type AccessEntry,
  MembersFailure,
  type Org,
  orgsRulesList,
  orgsRulesRemove,
  orgsRulesSet,
  type ProjectRule,
  type Right,
  ruleRights,
  type ThreadAccess,
  type ThreadGrant,
  threadsKeepPrivate,
} from './contracts.ts'
import { Policy, type Snapshot, type ThreadFacts } from './policy.ts'
import type { MembersStore } from './store.ts'

/**
 * Project rules (multiplayer D70–D74): an owner or admin of the organization a project belongs to says "share every new
 * thread of this project with that team, as viewer or commenter". A rule is applied once, when a thread is created in
 * (or first attached to) the project, and never to a thread that existed before it was set. Keep private takes the
 * rule's grants away and remembers the choice. Nothing runs in the background: a rule acts only inside the call that
 * creates the thread.
 */

/** The most a team gets on a thread: through a rule or through a share with the team by hand. */
export const teamRights: ReadonlyArray<Right> = ['read', 'comment']

const failure = (reason: MembersFailure['reason'], message: string, hint: string) => new MembersFailure({ reason, message, hint })

/** Where each entry of a thread's access comes from (D72): one list the Share sheet and the header chip read. */
export const accessEntries = (options: {
  readonly snapshot: Snapshot
  readonly facts: ThreadFacts
  readonly grants: ReadonlyArray<ThreadGrant>
  readonly visibility: 'shared' | 'private'
  readonly ownerRights: ReadonlyArray<Right>
}): ReadonlyArray<AccessEntry> => {
  const named = (id: string) => {
    const org = options.snapshot.orgs.find(each => each.id === id)
    return org === undefined ? { org: id } : { org: id, name: org.name }
  }
  const owner: AccessEntry = { subject: options.facts.createdBy, rights: options.ownerRights, source: 'owner' }
  const grants = options.grants.map((grant): AccessEntry => {
    const team = Policy.orgOfGrant(grant.participant)
    if (grant.via === 'project-rule' && team !== undefined) return { subject: grant.participant, rights: grant.rights, source: 'project-rule', ...named(team) }
    if (Policy.isGuestGrantPattern(grant.participant) || Policy.isGuest(grant.participant))
      return { subject: grant.participant, rights: grant.rights, source: 'invitation' }
    return { subject: grant.participant, rights: grant.rights, source: 'grant', ...(team === undefined ? {} : named(team)) }
  })
  const home = Policy.orgOf(options.snapshot, options.facts.project)
  // A shared thread is open to its organization's members, each as their role allows: read at least.
  const organization: ReadonlyArray<AccessEntry> =
    Policy.enforced(options.snapshot) && options.visibility === 'shared' && home !== undefined
      ? [{ subject: `org:${home.id}`, rights: ['read'], source: 'organization', org: home.id, name: home.name }]
      : []
  return [owner, ...grants, ...organization]
}

export interface ProjectRulesOptions {
  readonly store: MembersStore
  readonly access: {
    readonly current: Effect.Effect<Snapshot, MembersFailure>
    readonly learn: (thread: Thread) => Effect.Effect<ThreadFacts, MembersFailure, Kernel>
    readonly factsOf: (thread: string) => Effect.Effect<ThreadFacts | undefined, MembersFailure, Kernel>
  }
  readonly installationOwners: ReadonlySet<string>
  readonly write: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | MembersFailure, R>
  readonly now: Effect.Effect<number>
  readonly fresh: Effect.Effect<Snapshot, MembersFailure>
  readonly orgOf: (snapshot: Snapshot, id: string) => Effect.Effect<Org, MembersFailure>
  readonly requireAdmin: (snapshot: Snapshot, org: string, subject: string) => Effect.Effect<void, MembersFailure>
  readonly isMember: (snapshot: Snapshot, org: string, subject: string) => boolean
  readonly requireHuman: (options: { readonly participant: Participant; readonly action: string; readonly hint: string }) => Effect.Effect<void, MembersFailure>
  readonly decidesShares: (options: { readonly snapshot: Snapshot; readonly subject: string; readonly facts: ThreadFacts }) => boolean
  readonly threadAccess: (options: {
    readonly thread: string
    readonly snapshot: Snapshot
    readonly subject: string
  }) => Effect.Effect<ThreadAccess, MembersFailure, Kernel>
  /** Ends the asks still running on a thread kept private, and signs the remote shares again without them. */
  readonly endAsksOn: (options: { readonly thread: string; readonly facts: ThreadFacts; readonly at: number }) => Effect.Effect<void, MembersFailure, Kernel>
}

export const projectRulesContributions = (options: ProjectRulesOptions) => {
  const caller = Effect.map(CurrentInvocation, invocation => ({ participant: invocation.participant, subject: Policy.subjectOf(invocation.participant) }))

  /** The organization a project's rules are decided in: the one that claimed it, else the default one. */
  const homeOf = (snapshot: Snapshot, project: string) => {
    const home = Policy.orgOf(snapshot, project)
    return home === undefined
      ? Effect.fail(failure('invalid', 'no organization exists yet, so nothing is shared', 'Create one first: `notre orgs create <id>`.'))
      : Effect.succeed(home)
  }

  /** Who sets or removes a project's rules: a person who owns or administers the organization the project belongs to. */
  const requireRuleAdmin = (snapshot: Snapshot, project: string, participant: Participant, subject: string, action: string) =>
    Effect.gen(function* () {
      yield* options.requireHuman({
        participant,
        action,
        hint: `Ask a person to set it in Settings › Members › Project rules, or to run \`notre orgs rules set <org> ${project} --role viewer\` themselves.`,
      })
      const home = yield* homeOf(snapshot, project)
      yield* options.requireAdmin(snapshot, home.id, subject)
    })

  /**
   * A new thread of a project with rules gets their grants, once. Only rules set before the thread was created apply,
   * and a thread whose rules were applied or kept private is never touched again. A failure here never fails the
   * creation: the thread stays as private as it would be without rules, and the warning says why.
   */
  const applyRules = (thread: Thread) =>
    Effect.gen(function* () {
      const facts = yield* options.access.learn(thread)
      const project = facts.project
      if (project === null) return
      const applicable = (snapshot: Snapshot) =>
        snapshot.threads.get(thread.id)?.rules !== undefined
          ? []
          : (snapshot.rules ?? []).filter(rule => rule.project === project && rule.setAt <= thread.createdAt && snapshot.orgs.some(org => org.id === rule.org))
      // The cached read keeps a project without rules free; the decision itself is taken again inside the write, on a
      // fresh read, so a rule removed (or a Keep private pressed) a moment ago is never applied from a stale cache.
      if (applicable(yield* options.access.current).length === 0) return
      yield* options.write(
        Effect.gen(function* () {
          const rules = applicable(yield* options.fresh)
          if (rules.length === 0) return
          const at = yield* options.now
          yield* options.store.applyRules({
            thread: thread.id,
            project,
            at,
            grants: rules.map((rule): ThreadGrant => ({ participant: `org:${rule.org}`, rights: [...ruleRights[rule.role]], grantedBy: rule.setBy, at })),
          })
        }),
      )
    }).pipe(Effect.catchCause(cause => Effect.logWarning('the project rules of a new thread were not applied; it stays unshared', { cause })))

  const rulesFinalize = <Input>(id: string) => ({
    name: `apply-project-rules-${id}`,
    band: 'policy' as const,
    map: (output: Thread, _input: Input) => Effect.as(applyRules(output), output),
  })

  return [
    contribute(orgsRulesList).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const who = yield* caller
          const snapshot = yield* options.access.current
          const subject = who.subject.id
          const sees = (rule: ProjectRule) => {
            const home = Policy.orgOf(snapshot, rule.project)
            return options.isMember(snapshot, rule.org, subject) || (home !== undefined && options.isMember(snapshot, home.id, subject))
          }

          return { rules: (snapshot.rules ?? []).filter(rule => (input.project === undefined || rule.project === input.project) && sees(rule)) }
        }),
    }),
    contribute(orgsRulesSet).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        options.write(
          Effect.gen(function* () {
            const who = yield* caller
            const snapshot = yield* options.fresh
            yield* requireRuleAdmin(snapshot, input.project, who.participant, who.subject.id, 'set a project rule')
            yield* options.orgOf(snapshot, input.org)
            const rule: ProjectRule = { org: input.org, project: input.project, role: input.role, setBy: who.subject.id, setAt: yield* options.now }
            yield* options.store.putRule(rule)

            return rule
          }),
        ),
    }),
    contribute(orgsRulesRemove).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        options.write(
          Effect.gen(function* () {
            const who = yield* caller
            const snapshot = yield* options.fresh
            yield* requireRuleAdmin(snapshot, input.project, who.participant, who.subject.id, 'remove a project rule')
            const removed = yield* options.store.removeRule({ org: input.org, project: input.project })

            return { org: input.org, project: input.project, removed }
          }),
        ),
    }),
    contribute(threadsKeepPrivate).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        options.write(
          Effect.gen(function* () {
            const who = yield* caller
            yield* options.requireHuman({
              participant: who.participant,
              action: `keep thread ${input.thread} private`,
              hint: `Ask a person to press Keep private, or to run \`notre threads keep-private ${input.thread}\` themselves.`,
            })
            const facts = yield* options.access.factsOf(input.thread)
            if (facts === undefined) return yield* failure('not-found', `no thread ${input.thread}`, 'List threads with `notre threads list`.')
            const snapshot = yield* options.fresh
            if (!Policy.enforced(snapshot))
              return yield* failure(
                'invalid',
                `thread ${facts.id} is shared with nobody: no organization exists`,
                'Nothing to keep private; with no organization only this installation reaches it.',
              )
            if (!options.decidesShares({ snapshot, subject: who.subject.id, facts }))
              return yield* failure(
                'forbidden',
                `${who.subject.id} does not decide who reaches thread ${facts.id}`,
                'Ask its creator, or an owner or admin of its organization, to keep it private.',
              )
            const at = yield* options.now
            yield* options.store.keepPrivate({ thread: facts.id, project: facts.project ?? '', by: who.subject.id, at })
            // Private means private: an ask allowed before it lends nothing after.
            yield* options.endAsksOn({ thread: input.thread, facts, at })
            return yield* options.threadAccess({ thread: facts.id, snapshot: yield* options.fresh, subject: who.subject.id })
          }),
        ),
    }),
    whenLoaded(contribute(threadsCreate).finalize(rulesFinalize('create'))),
    whenLoaded(contribute(threadsSetProject).finalize(rulesFinalize('set-project'))),
  ]
}
