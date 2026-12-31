import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Invitation, Org } from '@notrecode/members/contracts'
import { Schema } from 'effect'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The Members screen (VISION 8, the TUI half): who belongs to this installation's organizations, the role each member
 * holds and the invitations nobody accepted yet. The screen reads, it does not write: a role change and a removal stay
 * typed commands until the teams plan lands, so the roster names them instead of offering keys.
 */

/** `orgs.list`: every organization the caller belongs to, and whether membership is on at all. */
const OrgsListed = Schema.Struct({ enforced: Schema.Boolean, orgs: Schema.Array(Org) })

/** `members.me`: who the caller is to membership, and the role it holds in each organization it belongs to. */
const MembersMe = Schema.Struct({
  participant: Schema.String,
  subject: Schema.String,
  installationOwner: Schema.Boolean,
  enforced: Schema.Boolean,
  memberships: Schema.Array(Schema.Struct({ org: Schema.String, role: Schema.String })),
})

/** `orgs.get`: one organization with its roster, its projects and the roles it defines. */
const OrgsGot = Schema.Struct({
  org: Org,
  members: Schema.Array(
    Schema.Struct({
      participant: Schema.String,
      name: Schema.NullOr(Schema.String),
      source: Schema.String,
      role: Schema.String,
      project: Schema.NullOr(Schema.String),
    }),
  ),
  projects: Schema.Array(Schema.String),
  roles: Schema.Array(Schema.Struct({ name: Schema.String, builtin: Schema.Boolean })),
})

/** What a row's keys read: which organization it names (empty on the row that stands for none). */
const RowKey = Schema.Struct({ org: Schema.String })

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

/** A member's line: who, the role they hold and where their identity came from, then the project it applies in. */
const memberLine = (member: Schema.Schema.Type<typeof OrgsGot>['members'][number]): string =>
  [
    member.participant,
    member.role,
    member.project === null ? null : `in ${member.project}`,
    member.source === 'local' && member.name === null ? null : `${member.source}${member.name === null ? '' : ` (${member.name})`}`,
  ]
    .filter(part => part !== null)
    .join(' · ')

const invitationStatus = (invitation: Schema.Schema.Type<typeof Invitation>): string => {
  if (invitation.revokedAt !== null) return 'revoked'
  if (invitation.uses >= invitation.maxUses) return `accepted by ${invitation.acceptedBy ?? 'someone'}`
  return invitation.uses === 0 ? 'waiting' : `${invitation.uses}/${invitation.maxUses} used`
}

/** An invitation's line: never its one-time code, which the kernel shows once to whoever minted it. */
const invitationLine = (invitation: Schema.Schema.Type<typeof Invitation>): string =>
  [invitation.id, invitation.role, invitation.projects.length === 0 ? null : `in ${invitation.projects.join(', ')}`, invitationStatus(invitation)]
    .filter(part => part !== null)
    .join(' · ')

/**
 * One row per organization, the default one first as `orgs.list` answers it, saying which role the caller holds there:
 * Enter reads the roster and `i` the invitations. With no organization the screen is one row naming the command that
 * turns membership on, because until then every participant may do everything.
 */
const rows = (output: Schema.Json, also?: Schema.Json): ReadonlyArray<ScreenRow> => {
  const listed = ScreenSpecs.decode(OrgsListed, output)
  const me = also === undefined ? null : ScreenSpecs.decode(MembersMe, also)
  if (listed.orgs.length === 0)
    return [
      {
        key: 'no-organization',
        label: '○ no organization · membership is off',
        detail: '`notre orgs create <id>` enables it',
        section: 'organizations',
        data: { org: '' },
      },
    ]
  const roles = new Map((me?.memberships ?? []).map(entry => [entry.org, entry.role]))
  return listed.orgs.map(org => ({
    key: org.id,
    label: `● ${org.name}`,
    // The id rides along only when the name is a different word than it: the commands below take the id.
    detail: [org.name === org.id ? null : org.id, org.isDefault ? 'default' : null, `you are ${roles.get(org.id) ?? 'not a member'}`]
      .filter(part => part !== null)
      .join(' · '),
    section: 'organizations',
    data: { org: org.id },
  }))
}

/** The refusal a key gets on the row that stands for no organization: the numbers the operation needs are not there. */
const orgOfRow = (row: ScreenRow): string => {
  const { org } = keyOf(row)
  if (org === '') throw new Error('no organization yet: `notre orgs create <id>` makes one')
  return org
}

/** `orgs.get`: the roster with each member's role, the roles the organization defines, and the commands that change them. */
const rosterText = (output: Schema.Json): string => {
  const detail = ScreenSpecs.decode(OrgsGot, output)
  return [
    `${detail.org.id} · ${TextKit.plural({ count: detail.members.length, one: 'member' })} · ${TextKit.plural({ count: detail.projects.length, one: 'project' })}`,
    ...(detail.members.length === 0
      ? ['nobody else yet: `notre members add <org> <participant> --role member` adds a participant']
      : detail.members.map(memberLine)),
    `roles: ${detail.roles.map(role => (role.builtin ? role.name : `${role.name} (custom)`)).join(', ')}`,
    'change one with `notre members update <org> <participant> --role <role>`',
    'remove one with `notre members remove <org> <participant> --yes`',
  ].join('\n')
}

/** `members.invitations`: the invitations still waiting, oldest first, and the command that mints another. */
const invitationsText = (output: Schema.Json): string => {
  const listed = ScreenSpecs.decode(Schema.Array(Invitation), output)
  const pending = listed.filter(invitation => invitation.uses < invitation.maxUses && invitation.revokedAt === null)
  return [
    `${TextKit.plural({ count: pending.length, one: 'pending invitation' })} of ${TextKit.plural({ count: listed.length, one: 'invitation' })}`,
    ...(listed.length === 0 ? ['none yet'] : listed.map(invitationLine)),
    '`notre members invite <org> --role member` mints another code',
    ...(pending.length === 0 ? [] : ['a waiting one stops working with `notre members uninvite <id>`']),
  ].join('\n')
}

/** Who belongs to the organizations this installation keeps, with the roles and the invitations still waiting. */
const membersScreen: ScreenSpec = {
  id: 'members',
  title: 'Members',
  slash: 'members',
  load: { operation: 'orgs.list', input: () => ({}) },
  // Who the caller is in each organization: the row says which role they hold there, which `orgs.list` does not answer.
  also: { operation: 'members.me', input: () => ({}) },
  rows,
  actions: [
    {
      key: 'return',
      label: 'Who is in',
      operation: 'orgs.get',
      input: row => ({ org: orgOfRow(row) }),
      confirm: false,
      after: 'result',
      format: rosterText,
    },
    {
      key: 'i',
      label: 'Invitations',
      operation: 'members.invitations',
      input: row => ({ org: orgOfRow(row) }),
      confirm: false,
      after: 'result',
      format: invitationsText,
    },
  ],
}

/** The `./tui/members` module `notrecode.tui` declares: the TUI loads it the first time `/members` opens. */
export default membersScreen
