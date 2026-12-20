import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { SelectField } from '@notrecode/web-plugin/select-field'
import {
  Invitation,
  Membership,
  membersAdd,
  membersInvitations,
  membersInvite,
  membersRemove,
  membersUninvite,
  membersUpdate,
  Org,
  orgsCreate,
  orgsGet,
  orgsList,
  orgsProjectsAdd,
  orgsProjectsRemove,
  orgsRulesList,
  orgsRulesRemove,
  orgsRulesSet,
  ProjectRule,
  Role,
  RuleRole,
} from '../contracts.ts'
import { Effect, Option, Schema } from 'effect'
import { classes, inlineError, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * Settings › Members: who belongs to this installation's organizations, their role and where the member came from, the
 * one-time invitation code, and the empty state that turns membership on by creating the first organization. An empty
 * roster means two different things there, an installation with no organization and a read that was refused, so the
 * model records which one it is (`loaded`) and a refused read offers Check again instead of the create form. An Effect
 * UI island (`effect-ui/island.ts`) reading and writing `orgs.*` / `members.*` on the page's connection, with the app's
 * shared buttons; it replaces the sandboxed frame that rendered raw controls and never left "Loading…" under the served
 * page's CSP. An organization's projects, its roles with what each may call, and the invitations still open are drawn
 * here too (M47): a browser walk of Settings found them reachable only from the CLI.
 */

export const MembersMessage = UiSchema.TaggedEnum({
  Loaded: {
    enforced: Schema.Boolean,
    orgs: Schema.Array(Org),
    org: Schema.String,
    members: Schema.Array(Membership),
    roles: Schema.Array(Role),
    /** The selected organization's projects: what a project rule is offered for. */
    projects: Schema.optionalKey(Schema.Array(Schema.String)),
    /**
     * The selected organization's invitations, newest first, when the caller may read them (owners and admins). Absent
     * means the read was refused: the section then shows no invitations list rather than an empty one that would lie.
     */
    invitations: Schema.optionalKey(Schema.Array(Invitation)),
  },
  /** Project rules (D70): every rule the caller may see, read on its own so the roster never waits on it. */
  RulesLoaded: { rules: Schema.Array(ProjectRule) },
  TypedRuleProject: { value: Schema.String },
  TypedRuleOrg: { value: Schema.String },
  TypedRuleRole: { value: Schema.String },
  ClickedAddRule: {},
  ClickedRemoveRule: { org: Schema.String, project: Schema.String },
  RulesChanged: {},
  SelectedOrg: { org: Schema.String },
  TypedParticipant: { value: Schema.String },
  TypedNewOrg: { value: Schema.String },
  TypedRole: { value: Schema.String },
  TypedInviteRole: { value: Schema.String },
  TypedNewProject: { value: Schema.String },
  ClickedAddProject: {},
  ClickedRemoveProject: { project: Schema.String },
  ClickedRevoke: { id: Schema.String },
  ClickedAdd: {},
  ClickedCreate: {},
  ClickedInvite: {},
  ClickedRemove: { participant: Schema.String },
  UpdateRole: { org: Schema.String, participant: Schema.String, role: Schema.String },
  Invited: { code: Schema.String },
  Changed: {},
  ClickedCheckAgain: {},
  Failed: { message: Schema.String },
})

type MembersMessage = typeof MembersMessage.Type

const loaded = (input: {
  readonly enforced: boolean
  readonly orgs: ReadonlyArray<Org>
  readonly org: string
  readonly members: ReadonlyArray<Membership>
  readonly roles: ReadonlyArray<Role>
  readonly projects?: ReadonlyArray<string>
  readonly invitations?: ReadonlyArray<Invitation>
}) =>
  MembersMessage.Loaded({
    ...input,
    orgs: [...input.orgs],
    members: [...input.members],
    roles: [...input.roles],
    ...(input.projects === undefined ? {} : { projects: [...input.projects] }),
    ...(input.invitations === undefined ? {} : { invitations: [...input.invitations] }),
  })

/**
 * `orgs.list`, then `orgs.get` for the selected organization (the first one when none is named), and its invitations.
 * Only owners and admins may read those, and a team's come from its roster, so a refused or skipped read is just absent:
 * the roster still loads for everyone else.
 */
export class LoadMembers extends Command.Service<LoadMembers>()('members-island/LoadMembers', {
  args: { org: Schema.String },
  success: MembersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org }: { readonly org: string }) =>
        client.invoke(orgsList, {}).pipe(
          Effect.flatMap(listed => {
            const selected = org !== '' ? org : (listed.orgs[0]?.id ?? '')
            if (selected === '') return Effect.succeed(loaded({ enforced: listed.enforced, orgs: listed.orgs, org: '', members: [], roles: [] }))
            const team = listed.orgs.some(found => found.id === selected && found.team !== undefined)
            const invitations = team ? Effect.succeedNone : Effect.option(client.invoke(membersInvitations, { org: selected }))
            return Effect.all([client.invoke(orgsGet, { org: selected }), invitations], { concurrency: 'unbounded' }).pipe(
              Effect.map(([detail, open]) =>
                loaded({
                  enforced: listed.enforced,
                  orgs: listed.orgs,
                  org: selected,
                  members: detail.members,
                  roles: detail.roles,
                  projects: detail.projects,
                  ...(Option.isSome(open) ? { invitations: open.value } : {}),
                }),
              ),
            )
          }),
          Effect.match({ onSuccess: message => message, onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }),
        )
    }),
  )
}

/** `orgs.create`: the first one turns membership on and makes the caller its owner. */
export class CreateOrg extends Command.Service<CreateOrg>()('members-island/CreateOrg', {
  args: { id: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client
          .invoke(orgsCreate, { id })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `members.add`: an installation participant joins the selected organization with one role. */
class AddMember extends Command.Service<AddMember>()('members-island/AddMember', {
  args: { org: Schema.String, participant: Schema.String, role: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, participant, role }: { readonly org: string; readonly participant: string; readonly role: string }) =>
        client
          .invoke(membersAdd, { org, participant, role })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `members.update`: the role a member holds in the selected organization. */
class SetMemberRole extends Command.Service<SetMemberRole>()('members-island/SetMemberRole', {
  args: { org: Schema.String, participant: Schema.String, role: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, participant, role }: { readonly org: string; readonly participant: string; readonly role: string }) =>
        client
          .invoke(membersUpdate, { org, participant, role })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `members.remove`: the user confirmed by clicking Remove; the member's live subscriptions end at once. */
class RemoveMember extends Command.Service<RemoveMember>()('members-island/RemoveMember', {
  args: { org: Schema.String, participant: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, participant }: { readonly org: string; readonly participant: string }) =>
        client
          .invoke(membersRemove, { org, participant, confirm: true })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `members.invite`: a single-use code, shown once, stored hashed on the server. */
export class InviteMember extends Command.Service<InviteMember>()('members-island/InviteMember', {
  args: { org: Schema.String, role: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, role }: { readonly org: string; readonly role: string }) =>
        client.invoke(membersInvite, { org, role }).pipe(
          Effect.match({
            onSuccess: invited => MembersMessage.Invited({ code: invited.code }),
            onFailure: error => MembersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `members.uninvite`: the Revoke button is the confirmation; an accepted invitation is refused by the server. */
export class RevokeInvitation extends Command.Service<RevokeInvitation>()('members-island/RevokeInvitation', {
  args: { id: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client
          .invoke(membersUninvite, { id })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `orgs.projects.add`: a project's threads follow this organization's members and roles from then on. */
export class AddProject extends Command.Service<AddProject>()('members-island/AddProject', {
  args: { org: Schema.String, project: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, project }: { readonly org: string; readonly project: string }) =>
        client
          .invoke(orgsProjectsAdd, { org, project })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `orgs.projects.remove`: reversible, its threads fall back to the default organization. */
export class RemoveProject extends Command.Service<RemoveProject>()('members-island/RemoveProject', {
  args: { org: Schema.String, project: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, project }: { readonly org: string; readonly project: string }) =>
        client
          .invoke(orgsProjectsRemove, { org, project })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.Changed(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `orgs.rules.list`: the project rules the caller may see. A refused read leaves the list empty; the roster says why. */
export class LoadRules extends Command.Service<LoadRules>()('members-island/LoadRules', { args: {}, success: MembersMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(orgsRulesList, {}).pipe(
          Effect.match({
            onSuccess: listed => MembersMessage.RulesLoaded({ rules: [...listed.rules] }),
            onFailure: () => MembersMessage.RulesLoaded({ rules: [] }),
          }),
        )
    }),
  )
}

/** `orgs.rules.set`: the Add button is the confirmation, beside the note that it applies to new threads only. */
export class AddRule extends Command.Service<AddRule>()('members-island/AddRule', {
  args: { org: Schema.String, project: Schema.String, role: RuleRole },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, project, role }: { readonly org: string; readonly project: string; readonly role: RuleRole }) =>
        client
          .invoke(orgsRulesSet, { org, project, role, confirm: true })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.RulesChanged(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/** `orgs.rules.remove`: new threads stop being shared; threads it already shared keep their grants. */
export class RemoveRule extends Command.Service<RemoveRule>()('members-island/RemoveRule', {
  args: { org: Schema.String, project: Schema.String },
  success: MembersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ org, project }: { readonly org: string; readonly project: string }) =>
        client
          .invoke(orgsRulesRemove, { org, project })
          .pipe(Effect.match({ onSuccess: () => MembersMessage.RulesChanged(), onFailure: error => MembersMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

const ruleRoles: ReadonlyArray<{ readonly value: RuleRole; readonly label: string }> = [
  { value: 'viewer', label: 'Can view' },
  { value: 'commenter', label: 'Can comment' },
]

const ruleRoleOf = (value: string): RuleRole => (value === 'commenter' ? 'commenter' : 'viewer')

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 2 }),
  field: css.class({
    fontFamily: 'sans',
    fontSize: 'md',
    minHeight: '36px',
    minWidth: 0,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
  }),
  table: css.class({ width: '100%', borderCollapse: 'collapse', fontSize: 'sm' }),
  th: css.class({ color: 'fg-subtle', fontWeight: 'medium', textAlign: 'left', padding: 1 }),
  td: css.class({
    textAlign: 'left',
    padding: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    overflowWrap: 'anywhere',
  }),
  form: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  heading: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold', color: 'fg' }),
  /** A list a phone reads as wrapped words, not a table it would scroll sideways. */
  chips: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflowWrap: 'anywhere',
  }),
  code: css.class({
    fontFamily: 'mono',
    fontSize: 'sm',
    paddingInline: 1,
    paddingBlock: 0.5,
    backgroundColor: 'bg-muted',
    borderRadius: 'sm',
    overflowWrap: 'anywhere',
  }),
} as const

const MembersModel = Schema.Struct({
  enforced: Schema.Boolean,
  orgs: Schema.Array(Org),
  org: Schema.String,
  members: Schema.Array(Membership),
  roles: Schema.Array(Role),
  participant: Schema.String,
  role: Schema.String,
  inviteRole: Schema.String,
  newOrg: Schema.String,
  code: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
  /** Whether a roster read has ever answered: until it has, an empty `orgs` says nothing about membership. */
  loaded: Schema.Boolean,
  projects: Schema.Array(Schema.String),
  rules: Schema.Array(ProjectRule),
  /** `undefined` while the caller may not read them: no list is drawn, so nobody reads "none open" into a refusal. */
  invitations: Schema.optional(Schema.Array(Invitation)),
  newProject: Schema.String,
  ruleProject: Schema.String,
  ruleOrg: Schema.String,
  ruleRole: Schema.String,
})

type MembersModel = typeof MembersModel.Type

const MembersDef = Html.component({ name: 'Members', model: MembersModel, message: MembersMessage, events: IslandEvents })

const roleNames = (roles: ReadonlyArray<Role>): ReadonlyArray<string> => roles.map(role => role.name)

const roleOptions = (roles: ReadonlyArray<Role>) => roles.map(role => ({ value: role.name, label: role.name }))

/** The role a form picks when the model's own choice is no longer offered. */
const chosenRole = (roles: ReadonlyArray<Role>, wanted: string): string =>
  roleNames(roles).includes(wanted) ? wanted : roles.some(role => role.name === 'member') ? 'member' : (roles[0]?.name ?? 'member')

/**
 * What a role may call, in one short phrase: `*` is every operation, a handful of patterns reads as itself, and a long
 * built-in list (a viewer's every read) is counted, since the names would push a phone's table sideways.
 */
export const operationsLabel = (operations: ReadonlyArray<string>): string =>
  operations.includes('*')
    ? 'Every operation'
    : operations.length === 0
      ? 'No operation'
      : operations.length <= 3
        ? operations.join(', ')
        : `${operations.length} operations`

/** An invitation someone could still use: not accepted, not revoked. Expired ones the server refuses on accept. */
const isOpen = (invitation: Invitation) => invitation.acceptedBy === null && invitation.revokedAt === null

const day = (at: number) => new Date(at).toISOString().slice(0, 10)

/** The organization's projects: threads with one of these `project`s follow its members and roles. */
const projectsView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-projects', String(model.projects.length))
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Projects'),
      model.projects.length === 0
        ? h.p.class(settingsNote).children('No project yet: threads of any project fall to the default organization unless one is put here.')
        : h.ul.class(styles.chips).children(
            ...model.projects.map(project =>
              h.li
                .key(project)
                .attr('data-members-project', project)
                .class(styles.chip)
                .children(
                  h.span.children(project),
                  isTeam(model)
                    ? []
                    : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedRemoveProject({ project }) })
                        .attr('data-members-action', 'remove-project')
                        .attr('aria-label', `Take ${project} out of ${model.org}`)
                        .class(buttonClasses.dangerGhost)
                        .children('Remove'),
                ),
            ),
          ),
      isTeam(model)
        ? []
        : h.div.class(styles.form).children(
            h.input
              .attr('type', 'text')
              .attr('aria-label', 'New project')
              .attr('placeholder', 'Project')
              .value(model.newProject)
              .on('input', ({ value }) => MembersMessage.TypedNewProject({ value }))
              .class(styles.field),
            Button(h, { props: { type: 'button', disabled: model.busy || model.newProject.trim() === '' }, onPress: MembersMessage.ClickedAddProject() })
              .attr('data-members-action', 'add-project')
              .class(buttonClasses.secondarySm)
              .children('Add project'),
          ),
    ),
)

/** The roles a member can hold here: built in or this organization's own, and what each may call on shared threads. */
const rolesView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-roles', String(model.roles.length))
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Roles'),
      h.table.class(styles.table).children(
        h.thead.children(
          h.tr.children(h.th.class(styles.th).children('Role'), h.th.class(styles.th).children('Kind'), h.th.class(styles.th).children('May call')),
        ),
        h.tbody.children(
          ...model.roles.map(role =>
            h.tr
              .key(role.name)
              .attr('data-members-role', role.name)
              .children(
                h.td.class(styles.td).children(role.name),
                h.td.class(styles.td).children(role.builtin ? 'Built-in' : 'Custom'),
                h.td.class(styles.td).children(operationsLabel(role.operations)),
              ),
          ),
        ),
      ),
    ),
)

/** Invitations nobody used yet, without their codes (the server keeps only a hash); Revoke closes one. */
const invitationsView = MembersDef.fragment((h, model: MembersModel, invitations: ReadonlyArray<Invitation>) => {
  const open = invitations.filter(isOpen)
  return h.div
    .attr('data-members-invitations', String(open.length))
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Open invitations'),
      open.length === 0
        ? h.p.class(settingsNote).children('No open invitation.')
        : h.table.class(styles.table).children(
            h.thead.children(
              h.tr.children(
                h.th.class(styles.th).children('Role'),
                h.th.class(styles.th).children('Made by'),
                h.th.class(styles.th).children('Expires'),
                h.th.children(),
              ),
            ),
            h.tbody.children(
              ...open.map(invitation =>
                h.tr
                  .key(invitation.id)
                  .attr('data-members-invitation', invitation.id)
                  .children(
                    h.td.class(styles.td).children(invitation.project === null ? invitation.role : `${invitation.role} · ${invitation.project}`),
                    h.td.class(styles.td).children(invitation.createdBy),
                    h.td.class(styles.td).children(day(invitation.expiresAt)),
                    h.td.class(styles.td).children(
                      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedRevoke({ id: invitation.id }) })
                        .attr('data-members-action', 'revoke-invitation')
                        .attr('aria-label', `Revoke the ${invitation.role} invitation made by ${invitation.createdBy}`)
                        .class(buttonClasses.danger)
                        .children('Revoke'),
                    ),
                  ),
              ),
            ),
          ),
    )
})

/** The empty state: membership is off until the first organization exists, so the one action names that. */
const emptyView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-empty', '')
    .class(styles.section)
    .children(
      h.p.class(settingsNote).children('No organization yet: membership is off, so everyone may do everything.'),
      h.p.class(settingsNote).children('Create one to share threads with people, devices and peers, and to give each a role.'),
      createForm(h, model),
    ),
)

/**
 * The first organization's form. A team's organization (M39) never turns membership on, so a home that only joined
 * teams still offers it below them.
 */
const createForm = MembersDef.fragment((h, model: MembersModel) =>
  h.div.class(styles.form).children(
    h.input
      .attr('type', 'text')
      .attr('aria-label', 'New organization id')
      .attr('placeholder', 'New organization id')
      .value(model.newOrg)
      .on('input', ({ value }) => MembersMessage.TypedNewOrg({ value }))
      .class(styles.field),
    Button(h, { props: { type: 'button', disabled: model.busy || model.newOrg.trim() === '' }, onPress: MembersMessage.ClickedCreate() })
      .attr('data-members-action', 'create-organization')
      .class(buttonClasses.primarySm)
      .children('Create organization'),
  ),
)

/** A team's organization (M39, D104): its members follow the signed roster, so the section shows them and edits nothing. */
const isTeam = (model: MembersModel) => model.orgs.some(org => org.id === model.org && org.team !== undefined)

/** How an organization reads in the picker: a team says so, since its members are the roster's, not this section's. */
export const orgLabel = (org: Org) => (org.team === undefined ? org.id : `${org.name === '' ? org.id : org.name} · team`)

/** A read that never answered: nothing here can say whether membership is on, so the one action asks it again. */
const checkAgain = MembersDef.fragment(h =>
  Button(h, { props: { type: 'button' }, onPress: MembersMessage.ClickedCheckAgain() })
    .attr('data-members-action', 'check-again')
    .class(buttonClasses.secondarySm)
    .children('Check again'),
)

/** One member: their name and id, their role as a select, where they came from, and Remove (already confirmed). */
const memberRow = MembersDef.fragment((h, model: MembersModel, member: Membership) =>
  h.tr
    .key(member.participant)
    .attr('data-member', member.participant)
    .children(
      h.td.class(styles.td).children(member.name === null ? member.participant : `${member.name} (${member.participant})`),
      h.td.class(styles.td).children(
        isTeam(model)
          ? member.role
          : SelectField(h, {
              key: `role-${member.participant}`,
              props: { id: `member-role-${member.participant}`, label: `Role of ${member.participant}`, value: member.role, options: roleOptions(model.roles) },
              onEmit: ({ value }) => MembersMessage.UpdateRole({ org: model.org, participant: member.participant, role: value }),
            }),
      ),
      h.td.class(styles.td).children(member.source),
      h.td.class(styles.td).children(
        isTeam(model)
          ? []
          : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedRemove({ participant: member.participant }) })
              .attr('data-members-action', 'remove')
              .attr('aria-label', `Remove ${member.participant}`)
              .class(buttonClasses.danger)
              .children('Remove'),
      ),
    ),
)

/** The team a new rule shares with: the model's pick while it still exists, else the first organization. */
const chosenRuleOrg = (model: MembersModel) => (model.orgs.some(org => org.id === model.ruleOrg) ? model.ruleOrg : (model.orgs[0]?.id ?? ''))

const orgName = (model: MembersModel, id: string) => model.orgs.find(org => org.id === id)?.name ?? id

/**
 * Project rules (multiplayer D70, D71): "share every new thread of this project with that team", as viewer or commenter.
 * Only an owner or admin of the project's organization may add or remove one; the server says so when someone else tries.
 */
const rulesView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-rules', String(model.rules.length))
    .class(styles.section)
    .children(
      h.h3.class(styles.heading).children('Project rules'),
      h.p.class(settingsNote).children('Share every new thread of a project with a team. Applies to new threads only.'),
      model.rules.length === 0
        ? h.p.attr('data-members-rules-empty', '').class(settingsNote).children('No rules: new threads stay with their organization.')
        : h.table.class(styles.table).children(
            h.thead.children(
              h.tr.children(
                h.th.class(styles.th).children('Project'),
                h.th.class(styles.th).children('Shared with'),
                h.th.class(styles.th).children('As'),
                h.th.children(),
              ),
            ),
            h.tbody.children(
              ...model.rules.map(rule =>
                h.tr
                  .key(`${rule.org}:${rule.project}`)
                  .attr('data-members-rule', `${rule.org}:${rule.project}`)
                  .children(
                    h.td.class(styles.td).children(rule.project),
                    h.td.class(styles.td).children(orgName(model, rule.org)),
                    h.td.class(styles.td).children(rule.role === 'commenter' ? 'Can comment' : 'Can view'),
                    h.td.class(styles.td).children(
                      Button(h, {
                        props: { type: 'button', disabled: model.busy },
                        onPress: MembersMessage.ClickedRemoveRule({ org: rule.org, project: rule.project }),
                      })
                        .attr('data-members-action', 'remove-rule')
                        .attr('aria-label', `Stop sharing new threads of ${rule.project} with ${orgName(model, rule.org)}`)
                        .class(buttonClasses.danger)
                        .children('Remove'),
                    ),
                  ),
              ),
            ),
          ),
      h.div.class(styles.form).children(
        h.input
          .attr('type', 'text')
          .attr('aria-label', 'Project')
          .attr('placeholder', 'Project')
          .attr('list', 'members-rule-projects')
          .value(model.ruleProject)
          .on('input', ({ value }) => MembersMessage.TypedRuleProject({ value }))
          .class(styles.field),
        h.datalist.attr('id', 'members-rule-projects').children(...model.projects.map(project => h.option.key(project).attr('value', project))),
        SelectField(h, {
          key: 'rule-org',
          props: {
            id: 'members-rule-org',
            label: 'Team',
            value: chosenRuleOrg(model),
            options: model.orgs.map(org => ({ value: org.id, label: org.name === '' ? org.id : org.name })),
          },
          onEmit: ({ value }) => MembersMessage.TypedRuleOrg({ value }),
        }),
        SelectField(h, {
          key: 'rule-role',
          props: { id: 'members-rule-role', label: 'Rule role', value: ruleRoleOf(model.ruleRole), options: [...ruleRoles] },
          onEmit: ({ value }) => MembersMessage.TypedRuleRole({ value }),
        }),
        Button(h, { props: { type: 'button', disabled: model.busy || model.ruleProject.trim() === '' }, onPress: MembersMessage.ClickedAddRule() })
          .attr('data-members-action', 'add-rule')
          .class(buttonClasses.secondarySm)
          .children('Add rule'),
      ),
    ),
)

/** An organization exists: pick one, add a participant, invite, and manage the roster. */
const orgView = MembersDef.fragment((h, model: MembersModel) =>
  h.div
    .attr('data-members-org', model.org)
    .class(styles.section)
    .children(
      h.label.class(styles.form).children(
        h.span.class(settingsNote).children('Organization'),
        SelectField(h, {
          key: 'org',
          props: { id: 'members-org', label: 'Organization', value: model.org, options: model.orgs.map(org => ({ value: org.id, label: orgLabel(org) })) },
          onEmit: ({ value }) => MembersMessage.SelectedOrg({ org: value }),
        }),
      ),
      h.table
        .class(styles.table)
        .children(
          h.thead.children(
            h.tr.children(
              h.th.class(styles.th).children('Participant'),
              h.th.class(styles.th).children('Role'),
              h.th.class(styles.th).children('Source'),
              h.th.children(),
            ),
          ),
          h.tbody.children(...model.members.map(member => memberRow(h, model, member))),
        ),
      isTeam(model)
        ? h.p
            .attr('data-members-team-note', '')
            .class(settingsNote)
            .children("A team: its members follow the team's signed roster. Invite, promote or remove them in the Team panel or with notre team.")
        : orgForms(h, model),
      model.code === '' ? [] : h.p.attr('data-members-code', model.code).class(styles.code).children(`Shown once: ${model.code}`),
      model.invitations === undefined ? [] : invitationsView(h, model, model.invitations),
      projectsView(h, model),
      rolesView(h, model),
      rulesView(h, model),
      model.enforced ? [] : createForm(h, model),
    ),
)

/** Add a participant and create an invitation: an organization people made, never a team's. */
const orgForms = MembersDef.fragment((h, model: MembersModel) => [
  h.div.class(styles.form).children(
    h.input
      .attr('type', 'text')
      .attr('aria-label', 'Participant id')
      .attr('placeholder', 'Participant id')
      .value(model.participant)
      .on('input', ({ value }) => MembersMessage.TypedParticipant({ value }))
      .class(styles.field),
    SelectField(h, {
      key: 'role',
      props: { id: 'members-role', label: 'Role', value: chosenRole(model.roles, model.role), options: roleOptions(model.roles) },
      onEmit: ({ value }) => MembersMessage.TypedRole({ value }),
    }),
    Button(h, { props: { type: 'button', disabled: model.busy || model.participant.trim() === '' }, onPress: MembersMessage.ClickedAdd() })
      .attr('data-members-action', 'add')
      .class(buttonClasses.primarySm)
      .children('Add'),
  ),
  h.div.class(styles.form).children(
    SelectField(h, {
      key: 'invite-role',
      props: { id: 'members-invite-role', label: 'Invited role', value: chosenRole(model.roles, model.inviteRole), options: roleOptions(model.roles) },
      onEmit: ({ value }) => MembersMessage.TypedInviteRole({ value }),
    }),
    Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MembersMessage.ClickedInvite() })
      .attr('data-members-action', 'invite')
      .class(buttonClasses.secondarySm)
      .children('Create invitation'),
  ),
])

export const MembersNoDeps = MembersDef.make({
  init: $ =>
    $.set({
      enforced: false,
      orgs: [],
      org: '',
      members: [],
      roles: [],
      participant: '',
      role: '',
      inviteRole: '',
      newOrg: '',
      code: '',
      notice: '',
      error: '',
      busy: true,
      loaded: false,
      projects: [],
      rules: [],
      newProject: '',
      ruleProject: '',
      ruleOrg: '',
      ruleRole: 'viewer',
    }).run(LoadMembers.make({ org: '' })),
  update: {
    Loaded: ($, { enforced, orgs, org, members, roles, projects, invitations }) =>
      $.evolve({
        enforced,
        orgs,
        org,
        members,
        roles,
        projects: projects ?? [],
        invitations,
        role: chosenRole(roles, $.model.role),
        inviteRole: chosenRole(roles, $.model.inviteRole),
        busy: false,
        error: '',
        loaded: true,
      }).run(...(orgs.length === 0 ? [] : [LoadRules.make()])),
    RulesLoaded: ($, { rules }) => $.evolve({ rules }),
    TypedRuleProject: ($, { value }) => $.evolve({ ruleProject: value }),
    TypedRuleOrg: ($, { value }) => $.evolve({ ruleOrg: value }),
    TypedRuleRole: ($, { value }) => $.evolve({ ruleRole: value }),
    ClickedAddRule: $ =>
      $.evolve({ busy: true, notice: '', error: '' }).run(
        AddRule.make({ org: chosenRuleOrg($.model), project: $.model.ruleProject.trim(), role: ruleRoleOf($.model.ruleRole) }),
      ),
    ClickedRemoveRule: ($, { org, project }) => $.evolve({ busy: true, notice: '', error: '' }).run(RemoveRule.make({ org, project })),
    RulesChanged: $ =>
      $.evolve({ busy: false, ruleProject: '', notice: 'Project rules saved: they apply to new threads only.', error: '' }).run(LoadRules.make()),
    SelectedOrg: ($, { org }) => $.evolve({ org, members: [], invitations: undefined, busy: true, code: '', error: '' }).run(LoadMembers.make({ org })),
    TypedParticipant: ($, { value }) => $.evolve({ participant: value }),
    TypedNewOrg: ($, { value }) => $.evolve({ newOrg: value }),
    TypedRole: ($, { value }) => $.evolve({ role: value }),
    TypedInviteRole: ($, { value }) => $.evolve({ inviteRole: value }),
    TypedNewProject: ($, { value }) => $.evolve({ newProject: value }),
    ClickedAddProject: $ => $.evolve({ busy: true, notice: '', error: '' }).run(AddProject.make({ org: $.model.org, project: $.model.newProject.trim() })),
    ClickedRemoveProject: ($, { project }) => $.evolve({ busy: true, notice: '', error: '' }).run(RemoveProject.make({ org: $.model.org, project })),
    ClickedRevoke: ($, { id }) => $.evolve({ busy: true, notice: '', error: '', code: '' }).run(RevokeInvitation.make({ id })),
    ClickedAdd: $ =>
      $.evolve({ busy: true, notice: '', error: '' }).run(
        AddMember.make({ org: $.model.org, participant: $.model.participant, role: chosenRole($.model.roles, $.model.role) }),
      ),
    ClickedCreate: $ => $.evolve({ busy: true, notice: '', error: '' }).run(CreateOrg.make({ id: $.model.newOrg.trim() })),
    ClickedInvite: $ =>
      $.evolve({ busy: true, notice: '', error: '', code: '' }).run(
        InviteMember.make({ org: $.model.org, role: chosenRole($.model.roles, $.model.inviteRole) }),
      ),
    UpdateRole: ($, { org, participant, role }) => $.evolve({ busy: true, notice: '', error: '' }).run(SetMemberRole.make({ org, participant, role })),
    ClickedRemove: ($, { participant }) => $.evolve({ busy: true, notice: '', error: '' }).run(RemoveMember.make({ org: $.model.org, participant })),
    // Read again so the new invitation joins the open list; the code stays on screen, since it is never shown again.
    Invited: ($, { code }) =>
      $.evolve({ busy: true, code, notice: 'Invitation created: share the code once.', error: '' }).run(LoadMembers.make({ org: $.model.org })),
    Changed: $ => $.evolve({ busy: true, notice: '', error: '', code: '', participant: '', newProject: '' }).run(LoadMembers.make({ org: $.model.org })),
    ClickedCheckAgain: $ => $.evolve({ busy: true, error: '' }).run(LoadMembers.make({ org: '' })),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'members-panel')
      .attr('aria-busy', String(model.busy))
      .class(classes(settingsPanel, phoneTargets))
      .children(
        model.error === '' ? h.p.attr('id', 'members-error') : h.p.attr('id', 'members-error').attr('role', 'alert').class(inlineError).children(model.error),
        model.notice === '' ? [] : h.p.attr('id', 'members-notice').attr('role', 'status').class(settingsNote).children(model.notice),
        model.busy && model.orgs.length === 0 ? h.p.class(settingsNote).children('Loading…') : [],
        model.orgs.length === 0 ? (model.busy ? [] : model.loaded ? emptyView(h, model) : checkAgain(h)) : orgView(h, model),
      ),
})

/** The section with the twelve kernel calls it makes: the island's component (`effect-ui/island-loaders.ts`). */
export const Members = MembersNoDeps.pipe(
  Component.provide([
    LoadMembers.layer,
    CreateOrg.layer,
    AddMember.layer,
    SetMemberRole.layer,
    RemoveMember.layer,
    InviteMember.layer,
    LoadRules.layer,
    AddRule.layer,
    RemoveRule.layer,
    RevokeInvitation.layer,
    AddProject.layer,
    RemoveProject.layer,
  ]),
)

/** What the section tells the shell: the one upward event an island has. */
export const MembersEvents = IslandEvents

export default { component: Members, events: MembersEvents } satisfies IslandModule
